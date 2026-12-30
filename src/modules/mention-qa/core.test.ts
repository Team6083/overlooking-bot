import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    detectImageMagic,
    isSlackLoginHtml,
    SlackAttachmentProcessor,
} from './attachments';
import { matchesExplicitEscalate, matchesIgnorePattern } from './engine';
import { extractFocusedExcerpt, htmlFragmentToMarkdown, isDisallowedIp, isSafePublicUrl } from './html';
import { dayBoundsInTimeZone, formatUptime, msUntilNextDailySync } from './schedule';
import type { MentionQaStore } from './store';

describe('mention-qa html & SSRF helpers', () => {
    it('converts HTML fragments with tables, headings, lists, and code into Markdown', () => {
        const html = `
            <!-- comment -->
            <script>alert(1)</script>
            <h2>流量設定<a class="toc-anchor" href="#x">#</a></h2>
            <table><tr><th>材料</th><th>比例</th></tr><tr><td>PETG</td><td>0.95</td></tr></table>
            <ul><li>烘乾 65&deg;C</li><li>保持乾燥</li></ul>
            <pre><code>M104 S240</code></pre>
        `;
        const md = htmlFragmentToMarkdown(html);
        assert.match(md, /## 流量設定/);
        assert.match(md, /\| 材料 \| 比例 \|/);
        assert.match(md, /\| PETG \| 0\.95 \|/);
        assert.match(md, /- 烘乾/);
        assert.match(md, /```\nM104 S240\n```/);
        assert.ok(!md.includes('alert(1)'));
    });

    it('extracts keyword-focused excerpts for long documents', () => {
        const text = `${'一般背景資料。'.repeat(120)}\n重要區段：PETG 流量比例預設值為 0.95。\n${'結尾文字。'.repeat(120)}`;
        const excerpt = extractFocusedExcerpt(text, 'PETG 流量比例', 250);
        assert.match(excerpt, /PETG 流量比例預設值為 0\.95/);
    });

    it('blocks private/loopback/metadata IPs and allows public URLs via DNS check', async () => {
        assert.equal(isDisallowedIp('127.0.0.1'), true);
        assert.equal(isDisallowedIp('10.0.0.5'), true);
        assert.equal(isDisallowedIp('192.168.1.10'), true);
        assert.equal(isDisallowedIp('169.254.169.254'), true);
        assert.equal(isDisallowedIp('::1'), true);
        assert.equal(isDisallowedIp('::ffff:127.0.0.1'), true);
        assert.equal(isDisallowedIp('8.8.8.8'), false);

        assert.equal((await isSafePublicUrl('http://localhost:8080/a')).ok, false);
        assert.equal((await isSafePublicUrl('file:///etc/passwd')).ok, false);
        assert.equal((await isSafePublicUrl('https://internal.test', async () => [{ address: '10.1.2.3' }])).ok, false);
        assert.equal((await isSafePublicUrl('https://public.test', async () => [{ address: '93.184.216.34' }])).ok, true);
    });
});

describe('mention-qa schedule helpers', () => {
    it('computes wait time before and after 04:00 Asia/Taipei', () => {
        // 2026-12-30 03:00 Asia/Taipei == 2026-12-29 19:00 UTC
        const before = msUntilNextDailySync(4, 0, 'Asia/Taipei', new Date('2026-12-29T19:00:00Z'));
        assert.equal(before.waitMs, 3_600_000);
        assert.equal(before.nextTimestampSec, Math.floor(Date.parse('2026-12-29T20:00:00Z') / 1000));

        // 2026-12-30 05:00 Asia/Taipei == 2026-12-29 21:00 UTC -> next day 04:00
        const after = msUntilNextDailySync(4, 0, 'Asia/Taipei', new Date('2026-12-29T21:00:00Z'));
        assert.equal(after.waitMs, 23 * 3_600_000);
    });

    it('computes day bounds in Asia/Taipei and formats uptime', () => {
        // 2026-12-30 01:00 Asia/Taipei == 2026-12-29 17:00 UTC
        const { todayStart, sevenDaysAgo } = dayBoundsInTimeZone('Asia/Taipei', new Date('2026-12-29T17:00:00Z'));
        assert.equal(todayStart.toISOString(), '2026-12-29T16:00:00.000Z');
        assert.equal(todayStart.getTime() - sevenDaysAgo.getTime(), 6 * 86_400_000);
        assert.equal(formatUptime(45), '45 秒');
        assert.equal(formatUptime(90061), '1 天 1 小時 1 分');
    });
});

describe('mention-qa routing patterns', () => {
    it('detects explicit escalation requests without hijacking technical questions', () => {
        assert.equal(matchesExplicitEscalate('你可以叫本人來回答嗎'), true);
        assert.equal(matchesExplicitEscalate('<@U12345> 請真人來看一下'), true);
        assert.equal(matchesExplicitEscalate('請學長來處理'), true);
        assert.equal(matchesExplicitEscalate('學長上次教的流量比例是多少？'), false);
        assert.equal(matchesExplicitEscalate('請問學長 PETG 溫度怎麼設？'), false);
    });

    it('matches greeting/ack ignore patterns only', () => {
        assert.equal(matchesIgnorePattern('收到'), true);
        assert.equal(matchesIgnorePattern('<@U123> ok'), true);
        assert.equal(matchesIgnorePattern('<@U123> 謝謝學長！'), true);
        assert.equal(matchesIgnorePattern('PETG 流量比例預設多少？'), false);
    });
});

describe('mention-qa attachments & OCR', () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

    it('validates image magic bytes and detects Slack login HTML', () => {
        assert.equal(detectImageMagic(pngHeader), 'image/png');
        assert.equal(detectImageMagic(Buffer.from('not an image')), null);
        assert.equal(isSlackLoginHtml(Buffer.from('<html>Slack Sign in to your workspace</html>'), 'text/html', false), true);
        assert.equal(isSlackLoginHtml(pngHeader, 'image/png', false), false);
    });

    it('flags missing files:read scope on HTML login or HTTP 403 and processes valid PNG/text/unsupported files', async () => {
        const loggedUsage: Array<Record<string, unknown>> = [];
        const savedSnapshots: Array<Record<string, unknown>> = [];
        const fakeStore = {
            logLlmUsage: async (entry: Record<string, unknown>) => { loggedUsage.push(entry); },
            saveBudgetSnapshot: async (snap: Record<string, unknown>) => { savedSnapshots.push(snap); },
        } as unknown as MentionQaStore;

        const processor = new SlackAttachmentProcessor({
            slackBotToken: 'xoxb-test',
            llmBaseUrl: 'https://llm.example/v1',
            llmApiKey: 'key-test',
            llmOcrModel: 'mineru-standard',
            ocrTimeoutMs: 5000,
            store: fakeStore,
            fetchImpl: (async (url: string | URL | Request) => {
                const u = String(url);
                if (u.endsWith('/login.png')) {
                    return new Response('<html>Slack sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } });
                }
                if (u.endsWith('/ok.png')) {
                    return new Response(pngHeader, { status: 200, headers: { 'content-type': 'image/png' } });
                }
                if (u.endsWith('/note.txt')) {
                    return new Response('flow=0.95', { status: 200, headers: { 'content-type': 'text/plain' } });
                }
                if (u.endsWith('/ocr')) {
                    return new Response(
                        JSON.stringify({ pages: [{ index: 0, markdown: 'PDF 內容' }], usage_info: { pages_processed: 2 } }),
                        {
                            status: 200,
                            headers: {
                                'content-type': 'application/json',
                                'x-litellm-response-cost': '0.01',
                                'x-litellm-key-spend': '0.25',
                                'x-litellm-key-max-budget': '30',
                            },
                        },
                    );
                }
                return new Response('forbidden', { status: 403 });
            }) as typeof fetch,
        });

        const scopeBatch = await processor.processSlackFiles([
            { id: 'F1', name: 'shot.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/login.png' },
        ]);
        assert.equal(scopeBatch.missingFilesScope, true);
        assert.equal(scopeBatch.items.length, 0);

        const mixedBatch = await processor.processSlackFiles([
            { id: 'F2', name: 'ok.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/ok.png' },
            { id: 'F3', name: 'note.txt', mimetype: 'text/plain', url_private_download: 'https://files.slack.com/note.txt' },
            { id: 'F4', name: 'part.step', mimetype: 'application/octet-stream', url_private_download: 'https://files.slack.com/part.step' },
        ]);
        assert.equal(mixedBatch.missingFilesScope, false);
        assert.equal(mixedBatch.items[0].kind, 'image');
        assert.ok(mixedBatch.items[0].imageDataUrl?.startsWith('data:image/png;base64,'));
        assert.equal(mixedBatch.items[1].kind, 'text');
        assert.equal(mixedBatch.items[1].extractedText, 'flow=0.95');
        assert.equal(mixedBatch.items[2].kind, 'unsupported');

        const ocrMd = await processor.ocrBytes(Buffer.from('%PDF-1.4 dummy'), 'application/pdf', true);
        assert.equal(ocrMd, 'PDF 內容');
        assert.equal(loggedUsage.length, 1);
        assert.equal(loggedUsage[0].ocrPages, 2);
        assert.equal(savedSnapshots.length, 1);
        assert.equal(savedSnapshots[0].spend, 0.25);
    });
});
