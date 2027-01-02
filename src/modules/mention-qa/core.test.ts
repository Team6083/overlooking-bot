import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import type { MentionQaConfig } from '../../config';
import {
    detectImageMagic,
    isSlackLoginHtml,
    SlackAttachmentProcessor,
} from './attachments';
import { matchesExplicitEscalate, matchesIgnorePattern } from './engine';
import {
    extractFocusedExcerpt,
    htmlFragmentToMarkdown,
    isDisallowedIp,
    isSafePublicUrl,
    safeFetchPublicUrl,
    type SafeFetchRequestFn,
} from './html';
import { dayBoundsInTimeZone, formatUptime, msUntilNextDailySync } from './schedule';
import type { MentionQaStore } from './store';
import { MentionQaTools, parseSphinxIndex } from './tools';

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

    it('blocks private/loopback/metadata/IPv4-mapped IPv6 addresses via isSafePublicUrl', async () => {
        assert.equal(isDisallowedIp('127.0.0.1'), true);
        assert.equal(isDisallowedIp('10.0.0.5'), true);
        assert.equal(isDisallowedIp('192.168.1.10'), true);
        assert.equal(isDisallowedIp('169.254.169.254'), true);
        assert.equal(isDisallowedIp('::1'), true);
        assert.equal(isDisallowedIp('::ffff:127.0.0.1'), true);
        assert.equal(isDisallowedIp('::ffff:7f00:1'), true);
        assert.equal(isDisallowedIp('8.8.8.8'), false);

        assert.equal((await isSafePublicUrl('http://localhost:8080/a')).ok, false);
        assert.equal((await isSafePublicUrl('http://[::ffff:127.0.0.1]/')).ok, false);
        assert.equal((await isSafePublicUrl('http://[::ffff:169.254.169.254]/')).ok, false);
        assert.equal((await isSafePublicUrl('http://[::ffff:10.0.0.1]/')).ok, false);
        assert.equal((await isSafePublicUrl('http://[::ffff:7f00:1]/')).ok, false);
        assert.equal((await isSafePublicUrl('http://[64:ff9b::127.0.0.1]/')).ok, false);
        assert.equal((await isSafePublicUrl('http://2130706433/')).ok, false);
        assert.equal((await isSafePublicUrl('file:///etc/passwd')).ok, false);
        assert.equal((await isSafePublicUrl('https://internal.test', async () => [{ address: '10.1.2.3' }])).ok, false);
        assert.equal(
            (await isSafePublicUrl('https://mixed.test', async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }])).ok,
            false,
        );
        assert.equal((await isSafePublicUrl('https://public.test', async () => [{ address: '93.184.216.34' }])).ok, true);
    });

    it('blocks connect-time private DNS targets before touching the server', async () => {
        let hits = 0;
        const server = http.createServer((_req, res) => {
            hits++;
            res.end('secret');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const addr = server.address();
            assert.ok(addr && typeof addr === 'object');
            const target = `http://evil.example:${addr.port}/secret`;

            const v4 = await safeFetchPublicUrl(target, {
                lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
            });
            assert.equal(v4.ok, false);
            assert.equal(v4.blocked, true);

            const v6 = await safeFetchPublicUrl(target, {
                lookupFn: async () => [{ address: '::ffff:7f00:1', family: 6 }],
            });
            assert.equal(v6.ok, false);
            assert.equal(v6.blocked, true);
            assert.equal(hits, 0);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('validates every redirect hop manually and caps streamed response bytes', async () => {
        let hopCalls = 0;
        const makeMockReq = (
            handler: (url: URL, cb: (res: http.IncomingMessage) => void) => void,
        ): SafeFetchRequestFn => (url, _options, cb) => {
            const req = new EventEmitter() as http.ClientRequest;
            req.destroyed = false;
            req.destroy = (err?: Error) => {
                req.destroyed = true;
                if (err) req.emit('error', err);
                return req;
            };
            req.end = () => {
                handler(url, cb);
                return req;
            };
            return req;
        };

        const redirectRes = await safeFetchPublicUrl('https://public.test/start', {
            lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            requestFn: makeMockReq((_url, cb) => {
                hopCalls++;
                const res = new PassThrough() as unknown as http.IncomingMessage;
                res.statusCode = 302;
                res.headers = { location: 'http://127.0.0.1/internal' };
                cb(res);
            }),
        });
        assert.equal(redirectRes.ok, false);
        assert.equal(redirectRes.blocked, true);
        assert.equal(hopCalls, 1);

        const loopRes = await safeFetchPublicUrl('https://public.test/loop', {
            maxRedirects: 2,
            lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            requestFn: makeMockReq((_url, cb) => {
                const res = new PassThrough() as unknown as http.IncomingMessage;
                res.statusCode = 302;
                res.headers = { location: 'https://public.test/loop' };
                cb(res);
            }),
        });
        assert.equal(loopRes.ok, false);
        assert.match(loopRes.reason, /重導向/);

        const streamedRes = await safeFetchPublicUrl('https://public.test/big', {
            maxBytes: 80,
            lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            requestFn: makeMockReq((_url, cb) => {
                const stream = new PassThrough();
                const res = stream as unknown as http.IncomingMessage;
                res.statusCode = 200;
                res.headers = { 'content-type': 'text/html' };
                cb(res);
                stream.write(Buffer.alloc(50, 0x61));
                stream.write(Buffer.alloc(50, 0x62));
                stream.write(Buffer.alloc(50, 0x63));
                stream.end();
            }),
        });
        assert.equal(streamedRes.ok, true);
        assert.equal(streamedRes.truncated, true);
        assert.equal(streamedRes.body.length, 80);
    });
});

describe('mention-qa Sphinx index parsing', () => {
    it('strips both Search.setIndex prefix and trailing paren/semicolon and serves WPILib results', async () => {
        const sample = 'Search.setIndex({"docnames":["docs/pid"],"titles":["PID Controller"],"terms":{"pid":[0]},"titleterms":{"pid":[0]}});';
        const parsed = parseSphinxIndex(sample);
        assert.deepEqual(parsed.docnames, ['docs/pid']);

        const cache = new Map<string, { content: string }>();
        const fakeStore = {
            getCachedDoc: async (s: string, k: string) => cache.get(`${s}:${k}`) ?? null,
            setCachedDoc: async (doc: { source: string; docKey: string; content: string }) => {
                cache.set(`${doc.source}:${doc.docKey}`, { content: doc.content });
            },
        } as unknown as MentionQaStore;
        const cfg = {
            wikiUrl: 'https://wiki.cmsrobotics.org',
            wikiSiteId: 'site-1',
            bambuWikiUrl: 'https://wiki.bambulab.com',
            toolTimeoutMs: 5000,
        } as MentionQaConfig;

        const tools = new MentionQaTools(
            cfg,
            fakeStore,
            (async () => new Response(sample, { status: 200 })) as typeof fetch,
        );
        const res = await tools.searchFrcDocs({ query: 'pid', source: 'wpilib' });
        assert.match(res.content, /PID Controller/);
        assert.equal(res.citations?.[0]?.url, 'https://docs.wpilib.org/en/stable/docs/pid.html');

        const badTools = new MentionQaTools(
            cfg,
            { getCachedDoc: async () => null, setCachedDoc: async () => {} } as unknown as MentionQaStore,
            (async () => new Response('Search.setIndex({broken', { status: 200 })) as typeof fetch,
        );
        const badRes = await badTools.searchFrcDocs({ query: 'pid', source: 'wpilib' });
        assert.match(badRes.content, /找不到/);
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
    it('detects explicit escalation requests without hijacking technical or informational questions', () => {
        assert.equal(matchesExplicitEscalate('你可以叫本人來回答嗎'), true);
        assert.equal(matchesExplicitEscalate('<@U12345> 請真人來看一下'), true);
        assert.equal(matchesExplicitEscalate('請學長來處理'), true);
        assert.equal(matchesExplicitEscalate('通知負責人'), true);
        assert.equal(matchesExplicitEscalate('轉交給本人'), true);
        assert.equal(matchesExplicitEscalate('請負責人來看一下'), true);
        assert.equal(matchesExplicitEscalate('再幫我叫一次本人'), true);

        assert.equal(matchesExplicitEscalate('學長上次教的流量比例是多少？'), false);
        assert.equal(matchesExplicitEscalate('請問學長 PETG 溫度怎麼設？'), false);
        assert.equal(matchesExplicitEscalate('請問雷切負責人是誰？'), false);
        assert.equal(matchesExplicitEscalate('請問 3D 列印負責人是哪位？'), false);
        assert.equal(matchesExplicitEscalate('請問要去哪裡找負責人？'), false);
        assert.equal(matchesExplicitEscalate('請問本人不在可以借用嗎？'), false);
        assert.equal(matchesExplicitEscalate('找不到負責人聯絡方式'), false);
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

    it('sends bot token only to Slack hosts and enforces pre-download and streaming size caps', async () => {
        const seenAuth = new Map<string, string | null>();
        let fetchCalls = 0;

        const processor = new SlackAttachmentProcessor({
            slackBotToken: 'xoxb-secret',
            llmBaseUrl: 'https://llm.example/v1',
            llmApiKey: 'key-test',
            llmOcrModel: 'mineru-standard',
            ocrTimeoutMs: 5000,
            isSafeUrlFn: async () => ({ ok: true, reason: '' }),
            fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
                fetchCalls++;
                const u = String(url);
                const hdrs = new Headers(init?.headers);
                seenAuth.set(u, hdrs.get('authorization'));
                if (u.endsWith('/stream-big.png')) {
                    const stream = new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(new Uint8Array(4 * 1024 * 1024));
                            controller.enqueue(new Uint8Array(4 * 1024 * 1024));
                            controller.close();
                        },
                    });
                    return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } });
                }
                if (u.endsWith('/stream-big.txt')) {
                    const stream = new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(new Uint8Array(400 * 1024).fill(0x61));
                            controller.enqueue(new Uint8Array(400 * 1024).fill(0x62));
                            controller.close();
                        },
                    });
                    return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
                }
                return new Response(pngHeader, { status: 200, headers: { 'content-type': 'image/png' } });
            }) as typeof fetch,
        });

        await processor.processSlackFiles([
            { id: 'F1', name: 'slack.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/slack.png' },
            { id: 'F2', name: 'ext.png', mimetype: 'image/png', url_private_download: 'https://external.example.com/ext.png' },
        ]);
        assert.equal(seenAuth.get('https://files.slack.com/slack.png'), 'Bearer xoxb-secret');
        assert.equal(seenAuth.get('https://external.example.com/ext.png'), null);

        const callsBeforeOversized = fetchCalls;
        const pdfBatch = await processor.processSlackFiles([
            { id: 'F3', name: 'huge.pdf', mimetype: 'application/pdf', size: 13 * 1024 * 1024, url_private_download: 'https://files.slack.com/huge.pdf' },
        ]);
        assert.equal(fetchCalls, callsBeforeOversized);
        assert.equal(pdfBatch.items[0].kind, 'unsupported');
        assert.match(pdfBatch.items[0].note ?? '', /過大/);

        const streamBatch = await processor.processSlackFiles([
            { id: 'F4', name: 'stream-big.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/stream-big.png' },
            { id: 'F5', name: 'stream-big.txt', mimetype: 'text/plain', url_private_download: 'https://files.slack.com/stream-big.txt' },
        ]);
        assert.equal(streamBatch.items[0].kind, 'unsupported');
        assert.match(streamBatch.items[0].note ?? '', /過大/);
        assert.equal(streamBatch.items[1].kind, 'text');
        assert.match(streamBatch.items[1].note ?? '', /512 KB/);
    });
});
