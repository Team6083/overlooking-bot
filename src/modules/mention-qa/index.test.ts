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
import type { MentionQaTools } from './tools';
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
    const messages = makeInMemoryCollection<{ _id?: string; text?: string }>();
    const store = new MentionQaStore(threads, replies, configs, feedback, usage, cache, messages as unknown as Collection);
    return { store, threads, replies, configs, feedback, usage, cache, messages };
}

function makeFakeTools(): MentionQaTools {
    return {
        syncCatalog: async () => ({ pageCount: 12, truncated: false, glossaryCount: 5, syncedAt: 1700000000 }),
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
        const app = { event: () => {}, action: () => {}, view: () => {} } as unknown as App;
        const appHome = { addSection: () => {}, publish: async () => {} } as unknown as AppHomeModule;
        return new MentionQaModule(
            app,
            appHome,
            {} as DbCollections,
            cfg,
            { botToken: 'xoxb' },
            { store: opts.store, tools: makeFakeTools(), engine },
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
});
