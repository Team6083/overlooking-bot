import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { App } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import type { Collection } from 'mongodb';
import type { MentionQaConfig } from '../../config';
import type { DbCollections } from '../../db';
import type { AppHomeModule } from '../app-home';
import { SlackAttachmentProcessor } from './attachments';
import { AgentEngine } from './engine';
import { MentionQaModule } from './index';
import { MentionQaStore } from './store';
import { MentionQaTools } from './tools';
import type {
    MentionQaCacheDoc,
    MentionQaConfigDoc,
    MentionQaFeedbackDoc,
    MentionQaReplyDoc,
    MentionQaThreadDoc,
    MentionQaUsageDoc,
} from './types';

function makeConfig(overrides: Partial<MentionQaConfig> = {}): MentionQaConfig {
    return {
        enabled: true,
        llmBaseUrl: 'https://llm.example/v1',
        llmApiKey: 'test-key',
        llmMainModel: 'qwen4-35b-a3b-fp8',
        llmFastModel: 'qwen3.8-flash-next',
        llmOcrModel: 'mineru-standard',
        wikiUrl: 'https://wiki.cmsrobotics.org',
        wikiSiteId: 'site-1',
        bambuWikiUrl: 'https://wiki.bambulab.com',
        defaultTargets: [],
        maxToolRounds: 3,
        deepSearchMaxRounds: 4,
        detailsMode: 'on_demand',
        triageReasoningEffort: 'low',
        agentReasoningEffort: 'low',
        detailsReasoningEffort: 'none',
        toolTimeoutMs: 5000,
        ocrTimeoutMs: 5000,
        dailySyncEnabled: false,
        dailySyncHour: 4,
        dailySyncMinute: 0,
        dailySyncTimeZone: 'Asia/Taipei',
        ...overrides,
    };
}

function makeInMemoryCollection<T extends { _id?: string }>() {
    const docs = new Map<string, T>();
    let seq = 0;
    const col = {
        docs,
        createIndex: async () => 'idx',
        findOne: async (filter: Record<string, unknown>) => {
            if (typeof filter._id === 'string') return docs.get(filter._id) ?? null;
            return [...docs.values()].find((d) =>
                Object.entries(filter).every(([k, v]) => (d as Record<string, unknown>)[k] === v),
            ) ?? null;
        },
        insertOne: async (doc: T) => {
            const id = typeof doc._id === 'string' ? doc._id : `id-${++seq}`;
            docs.set(id, { ...doc, _id: id });
            return { insertedId: id };
        },
        replaceOne: async (filter: Record<string, unknown>, replacement: T, opts?: { upsert?: boolean }) => {
            const id = String(filter._id);
            if (docs.has(id) || opts?.upsert) {
                docs.set(id, { ...replacement, _id: id });
            }
            return { matchedCount: 1, modifiedCount: 1 };
        },
        updateOne: async (filter: Record<string, unknown>, update: { $set?: Partial<T> }, opts?: { upsert?: boolean }) => {
            const id = String(filter._id);
            const cur = docs.get(id);
            if (!cur && !opts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            docs.set(id, { ...(cur ?? ({ _id: id } as T)), ...(update.$set ?? {}), _id: id });
            return { matchedCount: 1, modifiedCount: 1 };
        },
        deleteMany: async (filter: Record<string, unknown>) => {
            let count = 0;
            for (const [k, v] of docs.entries()) {
                if (Object.entries(filter).every(([fk, fv]) => (v as Record<string, unknown>)[fk] === fv)) {
                    docs.delete(k);
                    count++;
                }
            }
            return { deletedCount: count };
        },
        countDocuments: async (filter: Record<string, unknown> = {}) => {
            if (!Object.keys(filter).length) return docs.size;
            return [...docs.values()].filter((d) =>
                Object.entries(filter).every(([k, v]) => (d as Record<string, unknown>)[k] === v),
            ).length;
        },
        find: (filter: Record<string, unknown> = {}) => {
            const list = [...docs.values()].filter((d) => {
                const ca = filter.createdAt;
                if (ca && typeof ca === 'object' && '$gte' in ca) {
                    const gte = (ca as { $gte?: Date }).$gte;
                    const dAt = (d as Record<string, unknown>).createdAt;
                    if (!(dAt instanceof Date) || (gte && dAt.getTime() < gte.getTime())) return false;
                }
                return true;
            });
            const sorted = [...list].reverse();
            return {
                toArray: async () => list,
                sort: () => ({
                    toArray: async () => sorted,
                    limit: (n: number) => ({
                        toArray: async () => sorted.slice(0, n),
                    }),
                }),
            };
        },
        aggregate: (pipeline: Array<Record<string, unknown>>) => ({
            toArray: async () => {
                const list = [...docs.values()] as Array<Record<string, unknown>>;
                const match = pipeline.find((p) => '$match' in p)?.$match as Record<string, unknown> | undefined;
                const filtered = match?.createdAt && typeof match.createdAt === 'object'
                    ? list.filter((d) => {
                        const gte = (match.createdAt as { $gte?: Date }).$gte;
                        return d.createdAt instanceof Date && (!gte || d.createdAt.getTime() >= gte.getTime());
                    })
                    : list;
                const group = pipeline.find((p) => '$group' in p)?.$group as Record<string, unknown> | undefined;
                if (!group) return [];
                const buckets = new Map<string, Record<string, number | string>>();
                for (const d of filtered) {
                    const idExpr = group._id;
                    const key = typeof idExpr === 'string' && idExpr.startsWith('$')
                        ? String(d[idExpr.slice(1)] ?? '')
                        : '';
                    const row = buckets.get(key) ?? {
                        _id: key,
                        calls: 0,
                        count: 0,
                        promptTokens: 0,
                        completionTokens: 0,
                        totalTokens: 0,
                        reasoningTokens: 0,
                        cachedTokens: 0,
                        ocrPages: 0,
                        costUsd: 0,
                    };
                    row.calls = Number(row.calls) + 1;
                    row.count = Number(row.count) + 1;
                    for (const f of ['promptTokens', 'completionTokens', 'totalTokens', 'reasoningTokens', 'cachedTokens', 'ocrPages', 'costUsd']) {
                        row[f] = Number(row[f]) + Number(d[f] ?? 0);
                    }
                    buckets.set(key, row);
                }
                return [...buckets.values()];
            },
        }),
    };
    return col as unknown as Collection<T> & { docs: Map<string, T> };
}

function makeFakeStore() {
    const threads = makeInMemoryCollection<MentionQaThreadDoc>();
    const replies = makeInMemoryCollection<MentionQaReplyDoc>();
    const configs = makeInMemoryCollection<MentionQaConfigDoc>();
    const feedback = makeInMemoryCollection<MentionQaFeedbackDoc>();
    const usage = makeInMemoryCollection<MentionQaUsageDoc>();
    const cache = makeInMemoryCollection<MentionQaCacheDoc>();
    const store = new MentionQaStore(threads, replies, configs, feedback, usage, cache);
    return { store, threads, replies, configs, feedback, usage, cache };
}

function makeFakeTools(): MentionQaTools {
    return {
        syncCatalog: async () => ({ ok: true as const, pageCount: 12, truncated: false, glossaryCount: 5, syncedAt: 1700000000 }),
        newSession: () => ({
            citationsByUrl: new Map(),
            toolsUsed: [],
            executeOne: async () => '',
            executeBatch: async () => [],
            selectCitations: () => [],
        }),
    } as unknown as MentionQaTools;
}

describe('mention-qa AgentEngine', () => {
    it('enforces explicit escalate_now safety net even when fast LLM tries to search', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig();
        const engine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async () => new Response(
                JSON.stringify({
                    choices: [{ message: { content: '{"should_respond":true,"tier_hint":"search","reason":"maybe"}' } }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }),
                {
                    status: 200,
                    headers: {
                        'content-type': 'application/json',
                        'x-litellm-key-spend': '0.12',
                        'x-litellm-key-max-budget': '30',
                        'x-litellm-key-rpm-limit': '600',
                        'x-litellm-key-tpm-limit': '1000000',
                    },
                },
            )) as typeof fetch,
        );

        const triage = await engine.triageMessage({ question: '你可以叫本人來回答嗎' });
        assert.equal(triage.shouldRespond, true);
        assert.equal(triage.tierHint, 'escalate_now');

        const snap = await store.getBudgetSnapshot();
        assert.equal(snap.spend, 0.12);
        assert.equal(snap.maxBudget, 30);
        const summary = await store.getLlmUsageSummary();
        assert.equal(summary.totalTokens, 15);
        assert.equal(summary.calls, 1);
    });

    it('falls back from multimodal Round-0 failure to MinerU OCR text', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig();
        const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
        const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            calls.push({ url: u, body });
            if (u.endsWith('/ocr')) {
                return new Response(
                    JSON.stringify({ pages: [{ index: 0, markdown: '按鈕：開始、暫停' }], usage_info: { pages_processed: 1 } }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            if (calls.length === 1) {
                return new Response('unsupported_capability', { status: 400 });
            }
            return new Response(
                JSON.stringify({
                    choices: [{ message: { content: '重點：圖中有開始與暫停按鈕。' } }],
                    usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );
        }) as typeof fetch;

        const processor = new SlackAttachmentProcessor({
            slackBotToken: 'xoxb',
            llmBaseUrl: cfg.llmBaseUrl,
            llmApiKey: cfg.llmApiKey,
            llmOcrModel: cfg.llmOcrModel,
            ocrTimeoutMs: 5000,
            store,
            fetchImpl: fetchMock,
        });
        const engine = new AgentEngine(cfg, makeFakeTools(), processor, store, fetchMock);
        const result = await engine.handleQuestion({
            question: '這張圖裡有哪些按鈕？',
            skipTriage: true,
            attachments: {
                items: [{
                    fileId: 'F1',
                    name: 'ui.png',
                    mimetype: 'image/png',
                    kind: 'image',
                    imageDataUrl: 'data:image/png;base64,AA==',
                    rawBytes: Buffer.from('fake-png'),
                }],
                missingFilesScope: false,
                warnings: [],
            },
        });
        assert.match(result.summaryText, /開始與暫停/);
        assert.equal(calls[0].url.endsWith('/chat/completions'), true);
        assert.equal(calls[1].url.endsWith('/ocr'), true);
        assert.equal(calls[2].url.endsWith('/chat/completions'), true);
        assert.match(JSON.stringify(calls[2].body.messages), /按鈕：開始、暫停/);
    });
});

describe('mention-qa MentionQaModule', () => {
    function makeSlackClient(adminMap: Record<string, boolean>) {
        const events: Array<{ op: string; args: Record<string, unknown> }> = [];
        const client = {
            auth: { test: async () => ({ user_id: 'UBOT' }) },
            users: {
                info: async ({ user }: { user: string }) => ({
                    user: { id: user, name: user, is_admin: Boolean(adminMap[user]) },
                }),
            },
            reactions: {
                add: async (args: Record<string, unknown>) => {
                    events.push({ op: 'reactions.add', args });
                    return { ok: true };
                },
            },
            chat: {
                postMessage: async (args: Record<string, unknown>) => {
                    events.push({ op: 'chat.postMessage', args });
                    return { ts: `bot-${events.length}` };
                },
                update: async (args: Record<string, unknown>) => {
                    events.push({ op: 'chat.update', args });
                    return { ok: true };
                },
                delete: async (args: Record<string, unknown>) => {
                    events.push({ op: 'chat.delete', args });
                    return { ok: true };
                },
                postEphemeral: async (args: Record<string, unknown>) => {
                    events.push({ op: 'chat.postEphemeral', args });
                    return { ok: true };
                },
            },
            conversations: {
                replies: async () => ({ messages: [] }),
            },
        };
        return { client: client as unknown as WebClient, events };
    }

    function makeModule(opts: {
        store: MentionQaStore;
        tools?: MentionQaTools;
        triageFn?: AgentEngine['triageMessage'];
        handleFn?: AgentEngine['handleQuestion'];
    }) {
        const cfg = makeConfig();
        const engine = {
            triageMessage: opts.triageFn ?? (async () => ({
                shouldRespond: true,
                tierHint: 'search',
                subQuestions: [],
                suggestedQueries: [],
                domainHints: [],
                reason: '',
            })),
            handleQuestion: opts.handleFn ?? (async () => ({
                tier: 'search',
                answerText: '預設回答',
                summaryText: '重點回答',
                detailsText: '詳細內容',
                citations: [],
                toolsUsed: ['search_team_wiki'],
                shouldAutoEscalate: false,
                escalationReason: '',
            })),
            shouldReengageEscalatedThread: async () => ({ reengage: false, forceDeepSearch: false, escalateNow: false, reason: '' }),
        } as unknown as AgentEngine;
        const app = { client: { token: 'xoxb' }, event: () => {}, action: () => {}, view: () => {} } as unknown as App;
        const appHome = { addSection: () => {}, publish: async () => {} } as unknown as AppHomeModule;
        return new MentionQaModule(
            app,
            appHome,
            {} as DbCollections,
            cfg,
            { store: opts.store, tools: opts.tools ?? makeFakeTools(), engine },
        );
    }

    it('reacts with eyes only on ignored messages without posting or deleting comments', async () => {
        const { store } = makeFakeStore();
        await store.replaceTargets(['UTARGET'], 'admin');
        const mod = makeModule({ store });
        const { client, events } = makeSlackClient({});
        await mod.processAndReply(client, {
            channelId: 'C1',
            threadTs: '100.1',
            sourceMsgTs: '100.1',
            question: '<@UTARGET> 收到',
            askerUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            isDirectBot: false,
            deepSearch: false,
            threadHistory: [],
        });
        assert.deepEqual(events.map((e) => e.op), ['reactions.add']);
        assert.equal(events[0].args.name, 'eyes');
    });

    it('escalates directly without placeholder message when triage returns escalate_now', async () => {
        const { store } = makeFakeStore();
        await store.replaceTargets(['UTARGET'], 'admin');
        const mod = makeModule({
            store,
            triageFn: async () => ({
                shouldRespond: true,
                tierHint: 'escalate_now',
                subQuestions: [],
                suggestedQueries: [],
                domainHints: [],
                reason: '要求轉交本人',
            }),
        });
        const { client, events } = makeSlackClient({});
        await mod.processAndReply(client, {
            channelId: 'C1',
            threadTs: '200.1',
            sourceMsgTs: '200.1',
            question: '<@UTARGET> 你可以叫本人來回答嗎',
            askerUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            isDirectBot: false,
            deepSearch: false,
            threadHistory: [],
        });
        const ops = events.map((e) => e.op);
        assert.deepEqual(ops, ['reactions.add', 'chat.postMessage', 'reactions.add']);
        assert.equal(events[0].args.name, 'eyes');
        assert.match(String(events[1].args.text), /<@UTARGET>/);
        assert.equal(events[2].args.name, 'white_check_mark');
        const thread = await store.getThread('C1', '200.1');
        assert.equal(thread?.status, 'escalated');
    });

    it('pauses deep search ephemerally when master bot switch is OFF', async () => {
        const { store } = makeFakeStore();
        await store.setBotEnabled(false, 'UADMIN');
        const mod = makeModule({ store });
        const { client, events } = makeSlackClient({ UADMIN: true });
        await mod.handleDeepSearchAction(
            { actions: [{ value: 'C1|300.1' }], user: { id: 'UASK' }, message: { ts: '300.2' } },
            client,
        );
        assert.equal(events.length, 1);
        assert.equal(events[0].op, 'chat.postEphemeral');
        assert.match(String(events[0].args.text), /暫停/);
    });

    it('shows admin stats and master switch only to workspace admins and builds stats modal', async () => {
        const { store } = makeFakeStore();
        await store.logLlmUsage({ model: 'qwen4-35b-a3b-fp8', stage: 'agent', promptTokens: 100, completionTokens: 20, totalTokens: 120 });
        await store.saveBudgetSnapshot({ spend: 0.05, maxBudget: 30, rpmLimit: 600, tpmLimit: 1000000 });
        const mod = makeModule({ store });
        const { client } = makeSlackClient({ UADMIN: true, UUSER: false });

        const userBlocks = JSON.stringify(await mod.renderHomeSection(client, 'UUSER'));
        assert.ok(!userBlocks.includes('mention_qa_admin_toggle_bot'));
        assert.ok(!userBlocks.includes('mention_qa_admin_open_stats'));
        assert.match(userBlocks, /全體狀態：運行中/);

        const adminBlocks = JSON.stringify(await mod.renderHomeSection(client, 'UADMIN'));
        assert.ok(adminBlocks.includes('mention_qa_admin_toggle_bot'));
        assert.ok(adminBlocks.includes('mention_qa_admin_open_stats'));
        assert.match(adminBlocks, /120/);

        const modal = await mod.buildAdminStatsModal();
        assert.equal(modal.type, 'modal');
        assert.match(JSON.stringify(modal), /0\.0500/);
        assert.match(JSON.stringify(modal), /qwen4-35b-a3b-fp8/);
    });

    it('uses stored reply.question when running deep search', async () => {
        const { store } = makeFakeStore();
        await store.saveBotReply({
            channelId: 'C1',
            msgTs: '400.2',
            threadTs: '400.1',
            question: '原始儲存問題 PETG 流量',
            summaryText: '摘要',
            detailsText: '細節',
            citations: [],
        });
        await store.upsertThread({
            channelId: 'C1',
            threadTs: '400.1',
            rootUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            status: 'active',
            lastQuestion: '較新的其他問題',
        });
        let seenQuestion = '';
        const mod = makeModule({
            store,
            handleFn: async (input) => {
                seenQuestion = input.question;
                return {
                    tier: 'search',
                    answerText: '重查完成',
                    summaryText: '重查完成',
                    detailsText: '',
                    citations: [],
                    toolsUsed: [],
                    shouldAutoEscalate: false,
                    escalationReason: '',
                };
            },
        });
        const { client } = makeSlackClient({});
        await mod.handleDeepSearchAction(
            { actions: [{ value: 'C1|400.1' }], user: { id: 'UASK' }, message: { ts: '400.2' } },
            client,
        );
        assert.equal(seenQuestion, '原始儲存問題 PETG 流量');
    });

    it('paginates conversations.replies to keep the latest 20 messages and recover page-2 files', async () => {
        const { store } = makeFakeStore();
        await store.upsertThread({
            channelId: 'C1',
            threadTs: '500.1',
            rootUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            status: 'active',
            lastQuestion: '第二頁的附檔問題',
        });
        await store.saveBotReply({
            channelId: 'C1',
            msgTs: '500.99',
            threadTs: '500.1',
            question: '第二頁的附檔問題',
            summaryText: '摘要',
            detailsText: '細節',
            citations: [],
        });

        let capturedHistory: Array<{ role: string; content: string }> = [];
        let capturedFiles: Array<{ id?: string }> = [];
        const mod = makeModule({
            store,
            handleFn: async (input) => {
                capturedHistory = input.threadHistory ?? [];
                capturedFiles = input.attachments?.items.map((i) => ({ id: i.fileId })) ?? [];
                return {
                    tier: 'search',
                    answerText: 'ok',
                    summaryText: 'ok',
                    detailsText: '',
                    citations: [],
                    toolsUsed: [],
                    shouldAutoEscalate: false,
                    escalationReason: '',
                };
            },
        });
        // Prevent real attachment downloads during file-recovery verification.
        (mod as unknown as { attachments: { processSlackFiles: (files: Array<{ id?: string }>) => Promise<unknown> } }).attachments = {
            processSlackFiles: async (files) => ({
                items: files.map((f) => ({ fileId: f.id ?? '', name: 'a.txt', mimetype: 'text/plain', kind: 'text', extractedText: 'hi' })),
                missingFilesScope: false,
                warnings: [],
            }),
        };

        const page1 = Array.from({ length: 15 }, (_, i) => ({ ts: `500.${i + 1}`, user: 'U1', text: `舊訊息 ${i + 1}` }));
        const page2 = [
            ...Array.from({ length: 10 }, (_, i) => ({ ts: `500.${i + 16}`, user: 'U1', text: `新訊息 ${i + 16}` })),
            { ts: '500.26', user: 'UASK', text: '第二頁的附檔問題', files: [{ id: 'F-PAGE2', name: 'log.txt' }] },
        ];
        const pagedClient = {
            users: { info: async () => ({ user: { is_admin: false } }) },
            reactions: { add: async () => ({ ok: true }) },
            chat: {
                postMessage: async () => ({ ok: true, ts: '500.200' }),
                update: async () => ({ ok: true }),
                delete: async () => ({ ok: true }),
                postEphemeral: async () => ({ ok: true }),
            },
            conversations: {
                replies: async ({ cursor }: { cursor?: string }) => (
                    cursor === 'p2'
                        ? { messages: page2, response_metadata: { next_cursor: '' } }
                        : { messages: page1, response_metadata: { next_cursor: 'p2' } }
                ),
            },
        } as unknown as WebClient;

        await mod.handleMessageEvent(
            { channel: 'C1', ts: '500.27', thread_ts: '500.1', user: 'UASK', text: '最新追問' },
            pagedClient,
        );
        assert.equal(capturedHistory.length, 20);
        assert.equal(capturedHistory[0].content, '舊訊息 7');
        assert.equal(capturedHistory[19].content, '第二頁的附檔問題\n[附件: log.txt]');

        await mod.handleDeepSearchAction(
            { actions: [{ value: 'C1|500.1' }], user: { id: 'UASK' }, message: { ts: '500.99' } },
            pagedClient,
        );
        assert.deepEqual(capturedFiles, [{ id: 'F-PAGE2' }]);
    });

    it('hands over active thread when a target member replies', async () => {
        const { store } = makeFakeStore();
        await store.upsertThread({
            channelId: 'C1',
            threadTs: '600.1',
            rootUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            status: 'active',
            lastQuestion: '問題',
        });
        let handleCalled = false;
        const mod = makeModule({
            store,
            handleFn: async () => {
                handleCalled = true;
                return {
                    tier: 'search',
                    answerText: '',
                    summaryText: '',
                    detailsText: '',
                    citations: [],
                    toolsUsed: [],
                    shouldAutoEscalate: false,
                    escalationReason: '',
                };
            },
        });
        const { client } = makeSlackClient({});
        await mod.handleMessageEvent(
            { channel: 'C1', ts: '600.2', thread_ts: '600.1', user: 'UTARGET', text: '我來回答這題' },
            client,
        );
        assert.equal(handleCalled, false);
        const updated = await store.getThread('C1', '600.1');
        assert.equal(updated?.status, 'escalated');
        assert.equal(updated?.escalatedBy, 'UTARGET');
    });

    it('keeps escalated status and original escalatedAt during deep search', async () => {
        const { store, threads } = makeFakeStore();
        const originalEscalatedAt = new Date('2026-12-01T00:00:00Z');
        threads.docs.set('C1:700.1', {
            _id: 'C1:700.1',
            channelId: 'C1',
            threadTs: '700.1',
            rootUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            status: 'escalated',
            escalatedAt: originalEscalatedAt,
            escalatedBy: 'UTARGET',
            lastQuestion: '原問題',
            updatedAt: originalEscalatedAt,
        });
        const mod = makeModule({ store });
        const { client } = makeSlackClient({});
        await mod.handleDeepSearchAction(
            { actions: [{ value: 'C1|700.1' }], user: { id: 'UASK' }, message: { ts: '700.2' } },
            client,
        );
        const updated = await store.getThread('C1', '700.1');
        assert.equal(updated?.status, 'escalated');
        assert.equal(updated?.escalatedAt?.toISOString(), originalEscalatedAt.toISOString());
        assert.equal(updated?.escalatedBy, 'UTARGET');
    });

    it('restricts fetch_webpage to search-returned URLs, strips Slack tokens from model output, and hides raw LLM errors', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig();
        let fetchedUrl = '';
        const tools = new MentionQaTools(
            cfg,
            store,
            (async (url: string | URL | Request) => {
                const u = String(url);
                if (u.includes('bing.com')) {
                    return new Response('<rss><channel><item><title>Doc</title><link>https://allowed.example/doc</link><description>desc</description></item></channel></rss>', { status: 200 });
                }
                return new Response('{}', { status: 200 });
            }) as typeof fetch,
            async (url) => {
                fetchedUrl = url;
                return { ok: true, status: 200, finalUrl: url, contentType: 'text/html', body: Buffer.from('<title>Allowed</title><main>ok</main>'), truncated: false };
            },
        );
        const session = tools.newSession();
        const denied = await session.executeOne('fetch_webpage', JSON.stringify({ url: 'https://evil.example/leak?x=1' }));
        assert.match(denied, /僅能讀取本次搜尋結果/);
        assert.equal(fetchedUrl, '');

        await session.executeOne('search_web', JSON.stringify({ query: 'doc' }));
        const allowed = await session.executeOne('fetch_webpage', JSON.stringify({ url: 'https://allowed.example/doc' }));
        assert.match(allowed, /Allowed/);
        assert.equal(fetchedUrl, 'https://allowed.example/doc');

        const sanitizeEngine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async () => new Response(
                JSON.stringify({ choices: [{ message: { content: '<!channel> <@U999> 答案在這裡' } }] }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            )) as typeof fetch,
        );
        const sanitizedRes = await sanitizeEngine.handleQuestion({ question: 'test', skipTriage: true });
        assert.ok(!sanitizedRes.summaryText.includes('<!channel>'));
        assert.ok(!sanitizedRes.summaryText.includes('<@U999>'));
        assert.match(sanitizedRes.summaryText, /答案在這裡/);

        const failEngine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async () => new Response('INTERNAL_SECRET_STACK_TRACE', { status: 500 })) as typeof fetch,
        );
        const errRes = await failEngine.handleQuestion({ question: 'test', skipTriage: true });
        assert.ok(!errRes.summaryText.includes('INTERNAL_SECRET_STACK_TRACE'));
        assert.match(errRes.summaryText, /暫時無回應/);
    });

    it('aggregates feedback counts and caps recentQuestions to 5 entries', async () => {
        const { store } = makeFakeStore();
        for (let i = 1; i <= 7; i++) {
            await store.logFeedback({
                channelId: 'C1',
                threadTs: `800.${i}`,
                question: `Q${i}`,
                tier: 'search',
                actionTaken: i <= 5 ? 'reply' : 'deep_search',
            });
        }
        const st = await store.getBotStatusStats(new Date(0), new Date(0));
        assert.equal(st.feedbackCounts.reply, 5);
        assert.equal(st.feedbackCounts.deep_search, 2);
        assert.equal(st.recentQuestions.length, 5);
        assert.equal(st.recentQuestions[0].question, 'Q7');
    });

    it('preserves previous wiki sync stats and records failure metadata when sync fails', async () => {
        const { store } = makeFakeStore();
        let shouldFail = false;
        const tools = {
            syncCatalog: async () => (
                shouldFail
                    ? { ok: false as const, error: 'HTTP 503', syncedAt: 1700000500 }
                    : { ok: true as const, pageCount: 42, truncated: false, glossaryCount: 9, syncedAt: 1700000100 }
            ),
            newSession: () => makeFakeTools().newSession(),
        } as unknown as MentionQaTools;
        const mod = makeModule({ store, tools });

        const okStats = await mod.syncKnowledgeBase('startup');
        assert.equal(okStats.pageCount, 42);
        assert.equal(okStats.glossaryCount, 9);
        assert.equal(okStats.lastError, undefined);

        shouldFail = true;
        const failStats = await mod.syncKnowledgeBase('daily');
        assert.equal(failStats.pageCount, 42);
        assert.equal(failStats.glossaryCount, 9);
        assert.equal(failStats.syncedAt, 1700000100);
        assert.equal(failStats.lastError, 'HTTP 503');
        assert.equal(failStats.lastFailedAt, 1700000500);

        const homeBlocks = JSON.stringify(await mod.renderHomeSection(makeSlackClient({ UUSER: false }).client, 'UUSER'));
        assert.match(homeBlocks, /上次同步失敗/);
    });

    it('keeps tools and sets tool_choice=none on the final round to preserve prefix cache', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig({ maxToolRounds: 2 });
        const bodies: Array<Record<string, unknown>> = [];
        const tools = {
            syncCatalog: async () => ({ ok: true as const, pageCount: 1, truncated: false, glossaryCount: 0, syncedAt: 1700000000 }),
            newSession: () => ({
                citationsByUrl: new Map(),
                toolsUsed: ['search_team_wiki'],
                executeOne: async () => '',
                executeBatch: async () => [{ id: 'tc1', name: 'search_team_wiki', output: 'PETG flow ratio = 0.95' }],
                selectCitations: () => [],
            }),
        } as unknown as MentionQaTools;

        const engine = new AgentEngine(
            cfg,
            tools,
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async (_url: string | URL | Request, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                bodies.push(body);
                if (bodies.length === 1) {
                    return new Response(
                        JSON.stringify({
                            choices: [{
                                message: {
                                    content: '',
                                    tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'search_team_wiki', arguments: '{"query":"PETG"}' } }],
                                },
                            }],
                            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
                        }),
                        { status: 200, headers: { 'content-type': 'application/json' } },
                    );
                }
                return new Response(
                    JSON.stringify({
                        choices: [{ message: { content: '*結論：* PETG 流量比例預設 0.95。' } }],
                        usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }) as typeof fetch,
        );

        const res = await engine.handleQuestion({ question: 'PETG 流量比例？', skipTriage: true });
        assert.equal(bodies.length, 2);
        assert.equal(bodies[0].tool_choice, 'auto');
        assert.ok(Array.isArray(bodies[0].tools) && bodies[0].tools.length > 0);
        assert.equal(bodies[1].tool_choice, 'none');
        assert.ok(Array.isArray(bodies[1].tools) && bodies[1].tools.length > 0);
        assert.equal(bodies[0].reasoning_effort, 'low');
        assert.equal(bodies[0].max_tokens, 1100);
        assert.equal(res.canExpandDetails, true);
        assert.equal(res.detailsText, '');
        assert.match(res.evidenceContext ?? '', /0\.95/);
    });

    it('keeps long on_demand summary intact without false details split and strips echoed details hint', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig({ maxToolRounds: 1, detailsMode: 'on_demand' });
        const longSummary = `*結論：* ${'重點內容。'.repeat(160)}\n_（完整內容請點下方「📖 查看詳細資訊」）_`;
        const engine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async () => new Response(
                JSON.stringify({
                    choices: [{ message: { content: longSummary } }],
                    usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            )) as typeof fetch,
        );
        const res = await engine.handleQuestion({ question: '長回答測試', skipTriage: true });
        assert.equal(res.detailsText, '');
        assert.equal(res.canExpandDetails, true);
        assert.ok(!res.summaryText.includes('完整內容請點下方'));
        assert.ok(res.summaryText.length > 600);
    });

    it('progressively falls back reasoning_effort (minimal/none -> low -> omitted) on HTTP 400', async () => {
        const { store } = makeFakeStore();
        const cfg = makeConfig({ triageReasoningEffort: 'minimal' });
        const sentBodies: Array<Record<string, unknown>> = [];
        const engine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async (_url: string | URL | Request, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                sentBodies.push(body);
                if ('reasoning_effort' in body) {
                    return new Response('{"error":{"message":"reasoning_effort invalid"}}', { status: 400 });
                }
                return new Response(
                    JSON.stringify({
                        choices: [{ message: { content: '{"should_respond":true,"tier_hint":"search","reason":"ok"}' } }],
                        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }) as typeof fetch,
        );

        const t1 = await engine.triageMessage({ question: 'PETG 溫度是多少？' });
        const t2 = await engine.triageMessage({ question: 'PLA 溫度是多少？' });
        assert.equal(t1.tierHint, 'search');
        assert.equal(t2.tierHint, 'search');
        assert.equal(sentBodies.length, 4);
        assert.equal(sentBodies[0].reasoning_effort, 'minimal');
        assert.equal(sentBodies[1].reasoning_effort, 'low');
        assert.equal('reasoning_effort' in sentBodies[2], false);
        assert.equal('reasoning_effort' in sentBodies[3], false);

        // Separate engine where provider rejects 'none' but accepts 'low'
        const geminiBodies: Array<Record<string, unknown>> = [];
        const geminiCfg = makeConfig({ triageReasoningEffort: 'none' });
        const geminiEngine = new AgentEngine(
            geminiCfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: geminiCfg.llmBaseUrl,
                llmApiKey: geminiCfg.llmApiKey,
                llmOcrModel: geminiCfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async (_url: string | URL | Request, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                geminiBodies.push(body);
                if (body.reasoning_effort === 'none') {
                    return new Response('{"error":{"message":"reasoning_effort none unsupported"}}', { status: 400 });
                }
                return new Response(
                    JSON.stringify({
                        choices: [{ message: { content: '{"should_respond":true,"tier_hint":"search","reason":"ok"}' } }],
                        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }) as typeof fetch,
        );
        await geminiEngine.triageMessage({ question: 'ABS 溫度是多少？' });
        await geminiEngine.triageMessage({ question: 'TPU 溫度是多少？' });
        assert.equal(geminiBodies.length, 3);
        assert.equal(geminiBodies[0].reasoning_effort, 'none');
        assert.equal(geminiBodies[1].reasoning_effort, 'low');
        assert.equal(geminiBodies[2].reasoning_effort, 'low');
    });

    it('generates on-demand details once, caches them, and respects master bot switch', async () => {
        const { store } = makeFakeStore();
        await store.replaceTargets(['UTARGET'], 'admin');
        let detailCalls = 0;
        const mod = makeModule({
            store,
            handleFn: async () => ({
                tier: 'search',
                answerText: '*結論：* 預設流量 0.95。',
                summaryText: '*結論：* 預設流量 0.95。',
                detailsText: '',
                citations: [{ title: 'Bambu Wiki', url: 'https://wiki.bambulab.com/petg', sourceType: 'official_doc' }],
                toolsUsed: ['search_bambu_wiki'],
                shouldAutoEscalate: false,
                escalationReason: '',
                evidenceContext: '[search_bambu_wiki] PETG flow ratio 0.95',
                canExpandDetails: true,
            }),
        });
        (mod.engine as unknown as Record<string, unknown>).generateDetails = async () => {
            detailCalls += 1;
            return '*步驟 1：* 調整流量比例至 0.95。';
        };

        const { client, events } = makeSlackClient({});
        await mod.processAndReply(client, {
            channelId: 'C1',
            threadTs: '900.1',
            sourceMsgTs: '900.1',
            question: '<@UTARGET> PETG 流量多少',
            askerUserId: 'UASK',
            targetUserIds: ['UTARGET'],
            isDirectBot: false,
            deepSearch: false,
            threadHistory: [],
        });

        const updateEvt = events.find((e) => e.op === 'chat.update');
        assert.ok(updateEvt);
        const msgTs = String(updateEvt.args.ts);
        assert.ok(JSON.stringify(updateEvt.args.blocks).includes('mention_qa_show_details'));
        const savedBefore = await store.getBotReply('C1', msgTs);
        assert.equal(savedBefore?.evidenceContext, '[search_bambu_wiki] PETG flow ratio 0.95');
        assert.equal(savedBefore?.detailsText, '');

        // Master switch OFF blocks on-demand generation ephemerally.
        await store.setBotEnabled(false, 'UADMIN');
        const pausedClient = makeSlackClient({});
        await mod.handleShowDetailsAction(
            { actions: [{ value: 'C1|900.1' }], user: { id: 'UASK' }, message: { ts: msgTs, blocks: updateEvt.args.blocks } },
            pausedClient.client,
        );
        assert.equal(detailCalls, 0);
        assert.equal(pausedClient.events.length, 1);
        assert.equal(pausedClient.events[0].op, 'chat.postEphemeral');
        assert.match(String(pausedClient.events[0].args.text), /暫停/);

        // Re-enable: first click generates & caches details.
        await store.setBotEnabled(true, 'UADMIN');
        const firstClick = makeSlackClient({});
        await mod.handleShowDetailsAction(
            { actions: [{ value: 'C1|900.1' }], user: { id: 'UASK' }, message: { ts: msgTs, blocks: updateEvt.args.blocks } },
            firstClick.client,
        );
        assert.equal(detailCalls, 1);
        assert.deepEqual(firstClick.events.map((e) => e.op), ['chat.postMessage', 'chat.update', 'chat.update']);
        assert.match(JSON.stringify(firstClick.events[1].args.blocks), /0\.95/);
        assert.ok(!JSON.stringify(firstClick.events[2].args.blocks).includes('mention_qa_show_details'));
        const savedAfter = await store.getBotReply('C1', msgTs);
        assert.match(savedAfter?.detailsText ?? '', /調整流量比例/);

        // Second click serves cached details without calling generateDetails again.
        const secondClick = makeSlackClient({});
        await mod.handleShowDetailsAction(
            { actions: [{ value: 'C1|900.1' }], user: { id: 'UASK' }, message: { ts: msgTs, blocks: updateEvt.args.blocks } },
            secondClick.client,
        );
        assert.equal(detailCalls, 1);
        assert.equal(secondClick.events[0].op, 'chat.postMessage');
        assert.match(JSON.stringify(secondClick.events[0].args.blocks), /調整流量比例/);
    });

    it('adds spaces around bold and code spans adjacent to full-width punctuation in stats views', async () => {
        const { store } = makeFakeStore();
        await store.logLlmUsage({ model: 'qwen4-35b-a3b-fp8', stage: 'agent', promptTokens: 100, completionTokens: 20, totalTokens: 120 });
        await store.saveBudgetSnapshot({ spend: 0.05, maxBudget: 30, rpmLimit: 600, tpmLimit: 1000000 });
        const mod = makeModule({ store });
        const { client } = makeSlackClient({ UADMIN: true });

        const combined = JSON.stringify(await mod.renderHomeSection(client, 'UADMIN'))
            + JSON.stringify(await mod.buildAdminStatsModal());
        for (const bad of ['｜*', '｜`', '：`', '（`', '，`']) {
            assert.equal(combined.includes(bad), false, `Found unspaced mrkdwn collision: ${bad}`);
        }
    });

    it('uses detailsReasoningEffort=none, max_tokens=3500, and continues once on finish_reason=length', async () => {
        const { store, usage } = makeFakeStore();
        const cfg = makeConfig({ agentReasoningEffort: 'low', detailsReasoningEffort: 'none' });
        const sentBodies: Array<Record<string, unknown>> = [];
        let callIndex = 0;
        const responses = [
            { content: '第一部分步驟：確認網路', finishReason: 'length' },
            { content: '與 MQTT 狀態正常。', finishReason: 'stop' },
            { content: '另一題前半段', finishReason: 'length' },
            { content: '依然未寫完的後半段', finishReason: 'length' },
        ];
        const engine = new AgentEngine(
            cfg,
            makeFakeTools(),
            new SlackAttachmentProcessor({
                slackBotToken: 'xoxb',
                llmBaseUrl: cfg.llmBaseUrl,
                llmApiKey: cfg.llmApiKey,
                llmOcrModel: cfg.llmOcrModel,
                ocrTimeoutMs: 5000,
                store,
            }),
            store,
            (async (_url: string | URL | Request, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                sentBodies.push(body);
                const r = responses[callIndex++];
                return new Response(
                    JSON.stringify({
                        choices: [{ finish_reason: r.finishReason, message: { content: r.content } }],
                        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }) as typeof fetch,
        );

        const stitched = await engine.generateDetails({
            question: '送件卡 0%',
            summaryText: '*結論：* 網路限制。',
            evidenceContext: 'eduroam 802.1X',
            citations: [{ title: 'Wiki', url: 'https://wiki.cmsrobotics.org/it-team/networking', sourceType: 'team_wiki' }],
        });
        assert.equal(stitched, '第一部分步驟：確認網路與 MQTT 狀態正常。');
        assert.equal(sentBodies[0].reasoning_effort, 'none');
        assert.equal(sentBodies[0].max_tokens, 3500);
        assert.equal(sentBodies[1].reasoning_effort, 'none');
        assert.equal(sentBodies[1].max_tokens, 1500);
        const contMsgs = sentBodies[1].messages as Array<{ role: string; content: string }>;
        assert.equal(contMsgs[2].role, 'assistant');
        assert.equal(contMsgs[2].content, '第一部分步驟：確認網路');
        assert.deepEqual([...usage.docs.values()].map((d) => d.stage), ['details', 'details_continue']);

        const stillTruncated = await engine.generateDetails({
            question: '超長問題',
            summaryText: '*結論：* 摘要。',
            evidenceContext: '證據',
            citations: [],
        });
        assert.equal(sentBodies.length, 4);
        assert.match(stillTruncated, /^另一題前半段依然未寫完的後半段/);
        assert.match(stillTruncated, /內容較長已達單次輸出上限/);
    });
});
