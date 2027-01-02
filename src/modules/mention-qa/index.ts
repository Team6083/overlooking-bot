import type { App, types } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import type { MentionQaConfig } from '../../config';
import type { DbCollections } from '../../db';
import type { AppHomeModule } from '../app-home';
import { attachmentTriageSummary, SlackAttachmentProcessor } from './attachments';
import { AgentEngine, matchesExplicitEscalate, matchesIgnorePattern } from './engine';
import {
    buildDetailsBlocks,
    buildReplyBlocks,
    markBlocksDetailsExpanded,
    markBlocksEscalated,
    normalizeForSlack,
    stripDuplicateDetailsHint,
} from './formatter';
import { dayBoundsInTimeZone, formatUptime, msUntilNextDailySync } from './schedule';
import { MentionQaStore } from './store';
import { MentionQaTools } from './tools';
import type { AttachmentBatch, ChatThreadMessage, SlackFileInput, TriageDecision, WikiSyncStats } from './types';

type KnownBlock = types.KnownBlock;
type View = types.View;

const ADMIN_CACHE_TTL_MS = 5 * 60 * 1000;
const DEDUP_MAX = 600;
const MAX_SLEEP_MS = 30 * 60 * 1000;
const THREAD_PAGE_LIMIT = 200;
const MAX_THREAD_PAGES = 10;
const MAX_THREAD_CONTEXT = 20;
const MENTION_RE = /<@([A-Z0-9]+)>/g;
const IGNORED_SUBTYPES = new Set([
    'bot_message',
    'message_changed',
    'message_deleted',
    'channel_join',
    'channel_leave',
    'channel_topic',
    'channel_purpose',
    'channel_name',
    'channel_archive',
    'channel_unarchive',
    'pinned_item',
    'unpinned_item',
]);

const MISSING_FILES_SCOPE_NOTICE =
    ':warning: 目前無法讀取附件：Slack App 尚未開啟 `files:read` 權限。請管理員到 Slack App 後台（OAuth & Permissions → Bot Token Scopes）新增 `files:read` 並重新安裝 App。';
const FILE_ONLY_FALLBACK_Q = '（使用者上傳了附件，請結合討論串脈絡分析內容並回答）';

function slackErrorCode(err: unknown): string {
    const e = err as { data?: { error?: string }; code?: string; message?: string };
    return String(e?.data?.error ?? e?.code ?? e?.message ?? '');
}

function slackDate(unixSec: number): string {
    return `<!date^${Math.floor(unixSec)}^{date_short_pretty} {time}|稍早>`;
}

export interface MentionQaDeps {
    store?: MentionQaStore;
    tools?: MentionQaTools;
    attachments?: SlackAttachmentProcessor;
    engine?: AgentEngine;
}

export class MentionQaModule {
    readonly store: MentionQaStore;
    readonly tools: MentionQaTools;
    readonly attachments: SlackAttachmentProcessor;
    readonly engine: AgentEngine;

    private botUserId = '';
    private seenQueue: string[] = [];
    private seenSet = new Set<string>();
    private adminCache = new Map<string, { admin: boolean; at: number }>();
    private userNameCache = new Map<string, string>();
    private reactionsMissingScope = false;
    private syncInFlight: Promise<WikiSyncStats> | null = null;
    private syncTimer: NodeJS.Timeout | undefined;
    private expandingDetails = new Set<string>();
    private stopped = false;
    private startedAtMs = Date.now();

    constructor(
        private app: App,
        private appHome: AppHomeModule,
        collections: DbCollections,
        private config: MentionQaConfig,
        deps: MentionQaDeps = {},
    ) {
        this.store = deps.store ?? new MentionQaStore(
            collections.mentionQaThreads,
            collections.mentionQaReplies,
            collections.mentionQaConfig,
            collections.mentionQaFeedback,
            collections.mentionQaUsage,
            collections.mentionQaCache,
        );
        this.tools = deps.tools ?? new MentionQaTools(config, this.store);
        this.attachments = deps.attachments ?? new SlackAttachmentProcessor({
            slackBotToken: app.client.token,
            llmBaseUrl: config.llmBaseUrl,
            llmApiKey: config.llmApiKey,
            llmOcrModel: config.llmOcrModel,
            ocrTimeoutMs: config.ocrTimeoutMs,
            store: this.store,
        });
        this.engine = deps.engine ?? new AgentEngine(config, this.tools, this.attachments, this.store);
    }

    async init(): Promise<void> {
        await this.store.seedDefaultTargets(this.config.defaultTargets);
        await this.store.ensureIndexes();
        try {
            const auth = await this.app.client.auth.test();
            this.botUserId = String(auth.user_id ?? '');
        } catch (err) {
            console.warn('mention-qa auth.test failed:', slackErrorCode(err));
        }

        this.appHome.addSection((client, userId) => this.renderHomeSection(client, userId));
        this.registerHandlers();

        // Fire startup sync without blocking Bolt startup.
        void this.syncKnowledgeBase('startup').catch((err) => console.warn('mention-qa startup sync failed:', err));
        if (this.config.dailySyncEnabled) {
            this.scheduleDailySync();
        }
    }

    stop(): void {
        this.stopped = true;
        if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = undefined;
        }
    }

    private dedup(channelId: string, ts: string): boolean {
        const key = `${channelId}:${ts}`;
        if (this.seenSet.has(key)) return false;
        if (this.seenQueue.length >= DEDUP_MAX) {
            const oldest = this.seenQueue.shift();
            if (oldest) this.seenSet.delete(oldest);
        }
        this.seenQueue.push(key);
        this.seenSet.add(key);
        return true;
    }

    async isAdmin(client: WebClient, userId: string, { fresh = false } = {}): Promise<boolean> {
        if (!userId) return false;
        const cached = this.adminCache.get(userId);
        if (!fresh && cached && cached.at + ADMIN_CACHE_TTL_MS > Date.now()) return cached.admin;
        try {
            const res = await client.users.info({ user: userId });
            const u = res.user;
            const admin = Boolean(u?.is_admin || u?.is_owner || u?.is_primary_owner);
            const display = u?.profile?.display_name || u?.real_name || u?.name;
            if (display) this.userNameCache.set(userId, display);
            this.adminCache.set(userId, { admin, at: Date.now() });
            return admin;
        } catch (err) {
            console.warn('mention-qa users.info failed:', slackErrorCode(err));
            return false;
        }
    }

    private displayName(uid: string): string {
        return this.userNameCache.get(uid) ?? uid;
    }

    async syncKnowledgeBase(trigger: string): Promise<WikiSyncStats> {
        if (this.syncInFlight) return this.syncInFlight;
        const task = (async () => {
            const [prev, res] = await Promise.all([
                this.store.getWikiSyncStats(),
                this.tools.syncCatalog(),
            ]);
            const nextAutoSyncAt = this.config.dailySyncEnabled
                ? msUntilNextDailySync(this.config.dailySyncHour, this.config.dailySyncMinute, this.config.dailySyncTimeZone).nextTimestampSec
                : undefined;

            const stats: WikiSyncStats = res.ok
                ? {
                    pageCount: res.pageCount,
                    truncated: res.truncated,
                    glossaryCount: res.glossaryCount,
                    syncedAt: res.syncedAt,
                    trigger,
                    ...(nextAutoSyncAt !== undefined ? { nextAutoSyncAt } : {}),
                }
                : {
                    pageCount: prev?.pageCount ?? 0,
                    truncated: prev?.truncated ?? false,
                    glossaryCount: prev?.glossaryCount ?? 0,
                    syncedAt: prev?.syncedAt ?? 0,
                    trigger,
                    ...(nextAutoSyncAt !== undefined ? { nextAutoSyncAt } : {}),
                    lastError: res.error,
                    lastFailedAt: res.syncedAt,
                };
            if (!res.ok) {
                console.warn(`mention-qa wiki sync (${trigger}) failed:`, res.error);
            }
            await this.store.saveWikiSyncStats(stats);
            return stats;
        })();
        this.syncInFlight = task;
        try {
            return await task;
        } finally {
            this.syncInFlight = null;
        }
    }

    private scheduleDailySync(): void {
        if (this.stopped || !this.config.dailySyncEnabled) return;
        const { waitMs, nextTimestampSec } = msUntilNextDailySync(
            this.config.dailySyncHour,
            this.config.dailySyncMinute,
            this.config.dailySyncTimeZone,
        );
        const targetMs = nextTimestampSec * 1000;
        console.log(
            `mention-qa: next daily KB sync scheduled in ${(waitMs / 3_600_000).toFixed(1)}h (${this.config.dailySyncTimeZone} ${String(this.config.dailySyncHour).padStart(2, '0')}:${String(this.config.dailySyncMinute).padStart(2, '0')})`,
        );

        const armNext = () => {
            if (this.stopped) return;
            const remaining = targetMs - Date.now();
            if (remaining <= 1000) {
                void this.syncKnowledgeBase('daily')
                    .catch((err) => console.error('mention-qa daily sync failed:', err))
                    .finally(() => this.scheduleDailySync());
                return;
            }
            this.syncTimer = setTimeout(armNext, Math.min(remaining, MAX_SLEEP_MS));
            this.syncTimer.unref?.();
        };
        this.syncTimer = setTimeout(armNext, Math.min(waitMs, MAX_SLEEP_MS));
        this.syncTimer.unref?.();
    }

    // ---------- Reactions ----------

    private async addReaction(client: WebClient, channel: string, timestamp: string, name: string): Promise<boolean> {
        if (!channel || !timestamp || this.reactionsMissingScope) return false;
        try {
            await client.reactions.add({ channel, timestamp, name });
            return true;
        } catch (err) {
            const code = slackErrorCode(err);
            if (code === 'already_reacted') return true;
            if (code === 'missing_scope') {
                this.reactionsMissingScope = true;
                console.warn(`mention-qa: missing reactions:write scope; skipping :${name}: reactions.`);
                return false;
            }
            console.warn(`mention-qa: reactions.add(:${name}:) failed:`, code);
            return false;
        }
    }

    // ---------- App Home Section & Admin Stats Modal ----------

    async renderHomeSection(client: WebClient, userId: string): Promise<KnownBlock[]> {
        const [enabledTargets, syncStats, botEnabled, switchMeta, admin] = await Promise.all([
            this.store.getEnabledTargets(),
            this.store.getWikiSyncStats(),
            this.store.isBotEnabled(),
            this.store.getBotSwitchMeta(),
            this.isAdmin(client, userId),
        ]);

        const targetsStr = enabledTargets.length ? enabledTargets.map((u) => `<@${u}>`).join(' ') : '目前無人啟用';
        const wikiLabel = syncStats
            ? `CMS Robotics Wiki（頁面 ${syncStats.pageCount}${syncStats.truncated ? '＋' : ''}、詞彙 ${syncStats.glossaryCount}）`
            : 'CMS Robotics Wiki（尚未完成首次目錄同步）';
        const syncTime = syncStats?.syncedAt ? slackDate(syncStats.syncedAt) : '尚未同步';
        const syncFailLabel = syncStats?.lastError
            ? `｜:warning: 上次同步失敗${syncStats.lastFailedAt ? `（${slackDate(syncStats.lastFailedAt)}）` : ''}`
            : '';
        const autoLabel = this.config.dailySyncEnabled
            ? `｜每日 ${String(this.config.dailySyncHour).padStart(2, '0')}:${String(this.config.dailySyncMinute).padStart(2, '0')} 自動同步`
            : '';

        let globalStatus = '🟢 *全體狀態：運行中*';
        if (!botEnabled) {
            const parts: string[] = [];
            if (switchMeta?.updatedBy) parts.push(`由 <@${switchMeta.updatedBy}>`);
            if (switchMeta?.updatedAt) parts.push(`於 ${slackDate(switchMeta.updatedAt)}`);
            globalStatus = `🔴 *全體狀態：已由管理員暫停*${parts.length ? `（${parts.join(' ')}）` : ''}`;
        }

        const selfEnabled = enabledTargets.includes(userId);
        const blocks: KnownBlock[] = [
            { type: 'divider' },
            {
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: (
                        `:robot_face: *提及代答與知識庫*\n${globalStatus}\n`
                        + `*代答名單：* 啟用：${targetsStr}\n`
                        + `*知識庫：* ${wikiLabel} ＋ Bambu Lab 官方 Wiki ＋ FRC 官方文件｜上次同步 ${syncTime}${syncFailLabel}${autoLabel}`
                    ),
                },
            },
            {
                type: 'actions',
                elements: [
                    {
                        type: 'button',
                        action_id: 'mention_qa_toggle_self',
                        text: { type: 'plain_text', text: selfEnabled ? '⏸ 暫停我的代答' : '▶️ 啟用我的代答', emoji: true },
                    },
                    {
                        type: 'button',
                        action_id: 'mention_qa_open_targets_modal',
                        text: { type: 'plain_text', text: '👥 管理代答名單', emoji: true },
                    },
                    {
                        type: 'button',
                        action_id: 'mention_qa_sync_wiki',
                        text: { type: 'plain_text', text: '🔄 立即同步 Wiki', emoji: true },
                    },
                ],
            },
            {
                type: 'context',
                elements: [
                    {
                        type: 'mrkdwn',
                        text: `你的狀態：${selfEnabled ? '啟用中' : '已暫停'}・管理權限：${admin ? 'Workspace Owner / Admin' : '一般成員'}`,
                    },
                ],
            },
        ];

        if (admin) {
            const { todayStart, sevenDaysAgo } = dayBoundsInTimeZone(this.config.dailySyncTimeZone);
            const st = await this.store.getBotStatusStats(todayStart, sevenDaysAgo);
            const budget = st.budgetSnapshot;
            const budgetLine = (budget.spend !== undefined || budget.maxBudget !== undefined)
                ? `已花費 *$${(budget.spend ?? 0).toFixed(4)}*${budget.maxBudget !== undefined ? ` / 上限 *$${budget.maxBudget.toFixed(2)}*` : ''}`
                : '尚未取得快照（下次呼叫 AI 後自動更新）';
            const fb = st.feedbackCounts;
            const escalations = (fb.escalate_button ?? 0) + (fb.nl_escalate ?? 0) + (fb.nl_escalate_repeat ?? 0);
            const uptimeStr = formatUptime((Date.now() - this.startedAtMs) / 1000);

            const toggleBtn: types.Button = {
                type: 'button',
                action_id: 'mention_qa_admin_toggle_bot',
                style: botEnabled ? 'danger' : 'primary',
                text: { type: 'plain_text', text: botEnabled ? '⏸ 停用全體 Bot' : '▶️ 啟用全體 Bot', emoji: true },
                ...(botEnabled
                    ? {
                        confirm: {
                            title: { type: 'plain_text', text: '確認停用全體 Bot' },
                            text: { type: 'mrkdwn', text: '停用後 Bot 將停止在所有頻道自動回覆與呼叫 AI（管理員仍可隨時於首頁重新啟用）。' },
                            confirm: { type: 'plain_text', text: '確認停用' },
                            deny: { type: 'plain_text', text: '取消' },
                        },
                    }
                    : {}),
            };

            blocks.push(
                { type: 'divider' },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: (
                            ':bar_chart: *管理員狀態統計與總開關*\n'
                            + `• *本機累計 Token：* \`${st.usageAll.totalTokens.toLocaleString()}\` （ \`${st.usageAll.calls}\` 次呼叫） ｜ `
                            + `*今日：* \`${st.usageToday.totalTokens.toLocaleString()}\` （ \`${st.usageToday.calls}\` 次）\n`
                            + `• *Winlab API 額度：* ${budgetLine}\n`
                            + `• *服務概況：* 討論串 \`${st.threadsTotal}\` （進行中 \`${st.threadsActive}\` ／ 已轉交 \`${st.threadsEscalated}\` ）`
                            + ` ｜ 回覆 \`${st.botRepliesCount}\` ｜ 轉交 \`${escalations}\` ｜ 運行 \`${uptimeStr}\``
                        ),
                    },
                },
                {
                    type: 'actions',
                    elements: [
                        {
                            type: 'button',
                            action_id: 'mention_qa_admin_open_stats',
                            text: { type: 'plain_text', text: '📊 詳細統計與 Token 明細', emoji: true },
                        },
                        toggleBtn,
                    ],
                },
            );
        }

        return blocks;
    }

    async buildAdminStatsModal(): Promise<View> {
        const { todayStart, sevenDaysAgo } = dayBoundsInTimeZone(this.config.dailySyncTimeZone);
        const [st, botEnabled, switchMeta, syncStats] = await Promise.all([
            this.store.getBotStatusStats(todayStart, sevenDaysAgo),
            this.store.isBotEnabled(),
            this.store.getBotSwitchMeta(),
            this.store.getWikiSyncStats(),
        ]);

        const uptimeStr = formatUptime((Date.now() - this.startedAtMs) / 1000);
        let switchDesc = botEnabled ? '🟢 運行中' : '🔴 已暫停';
        if (switchMeta?.updatedBy && switchMeta.updatedAt) {
            switchDesc += `（<@${switchMeta.updatedBy}> 於 ${slackDate(switchMeta.updatedAt)} 切換）`;
        }

        const budget = st.budgetSnapshot;
        let budgetText = '• 尚未取得 Winlab API 額度快照（下次呼叫 LLM 後自動記錄）';
        if (budget.spend !== undefined || budget.maxBudget !== undefined || budget.rpmLimit !== undefined) {
            budgetText = `• *花費／上限：* \`$${(budget.spend ?? 0).toFixed(4)}\`${budget.maxBudget !== undefined ? ` / \`$${budget.maxBudget.toFixed(2)}\`` : ''}`;
            if (budget.rpmLimit || budget.tpmLimit) {
                budgetText += `\n• *速率限額：* RPM \`${budget.rpmLimit ?? '-'}\` ｜ TPM \`${budget.tpmLimit ?? '-'}\``;
            }
            if (budget.updatedAt) budgetText += `\n• *快照時間：* ${slackDate(budget.updatedAt)}`;
        }

        const fmtUsage = (label: string, u: typeof st.usageAll) =>
            `• *${label}：* \`${u.totalTokens.toLocaleString()}\` tokens（輸入 \`${u.promptTokens.toLocaleString()}\` / 輸出 \`${u.completionTokens.toLocaleString()}\` / 思考 \`${u.reasoningTokens.toLocaleString()}\` ） ｜ \`${u.calls}\` 次${u.ocrPages ? ` ｜ OCR \`${u.ocrPages}\` 頁` : ''}`;

        const modelLines = st.usageAll.byModel.map((m) => (
            m.ocrPages && !m.totalTokens
                ? `• \`${m.model}\` ：OCR \`${m.ocrPages}\` 頁（ \`${m.calls}\` 次）`
                : `• \`${m.model}\` ： \`${m.totalTokens.toLocaleString()}\` tokens（ \`${m.promptTokens.toLocaleString()}\` in / \`${m.completionTokens.toLocaleString()}\` out， \`${m.calls}\` 次）`
        ));
        const fb = st.feedbackCounts;
        const recentLines = st.recentQuestions.map((r) => `• \`[${r.actionTaken || r.tier}]\` ${(r.question || '（無文字）').replace(/\n/g, ' ').slice(0, 48)}`);

        return {
            type: 'modal',
            callback_id: 'mention_qa_admin_stats_modal',
            title: { type: 'plain_text', text: '管理員狀態與 Token 統計' },
            close: { type: 'plain_text', text: '關閉' },
            blocks: [
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: (
                            ':robot_face: *系統與總開關狀態*\n'
                            + `• *總開關：* ${switchDesc}\n`
                            + `• *運行時長：* \`${uptimeStr}\` ｜ *代答啟用人數：* \`${st.enabledTargetsCount}\`\n`
                            + `• *知識庫：* Wiki \`${syncStats?.pageCount ?? 0}\` 頁 / 詞彙 \`${syncStats?.glossaryCount ?? 0}\` 筆 / 快取 \`${st.docCacheCount}\` 筆\n`
                            + `• *上次同步：* ${syncStats?.syncedAt ? slackDate(syncStats.syncedAt) : '尚未同步'}${syncStats?.lastError ? `（:warning: 最近一次失敗${syncStats.lastFailedAt ? `：${slackDate(syncStats.lastFailedAt)}` : ''}）` : ''} ｜ *下次自動同步：* ${syncStats?.nextAutoSyncAt ? slackDate(syncStats.nextAutoSyncAt) : '未啟用'}`
                        ),
                    },
                },
                { type: 'divider' },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: (
                            ':coin: *Token 與 Winlab API 額度統計*\n'
                            + `${budgetText}\n`
                            + `${fmtUsage('今日', st.usageToday)}\n`
                            + `${fmtUsage('近 7 日', st.usage7d)}\n`
                            + `${fmtUsage('本機累計', st.usageAll)}`
                        ),
                    },
                },
                {
                    type: 'section',
                    text: { type: 'mrkdwn', text: `*各模型明細（累計）*\n${modelLines.join('\n') || '_尚無 Token 紀錄_'}` },
                },
                { type: 'divider' },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: (
                            ':speech_balloon: *問答與轉交統計*\n'
                            + `• *討論串：* 總數 \`${st.threadsTotal}\` （進行中 \`${st.threadsActive}\` ／ 已轉交 \`${st.threadsEscalated}\` ）\n`
                            + `• *動作統計：* 一般回覆 \`${fb.reply ?? 0}\` ｜ 擴大搜尋 \`${fb.deep_search ?? 0}\` ｜ 展開詳細 \`${fb.show_details ?? 0}\` ｜ 按鈕轉交 \`${fb.escalate_button ?? 0}\` ｜ 自然語言轉交 \`${(fb.nl_escalate ?? 0) + (fb.nl_escalate_repeat ?? 0)}\`\n`
                            + `*最近 5 筆紀錄*\n${recentLines.join('\n') || '_尚無紀錄_'}`
                        ),
                    },
                },
                {
                    type: 'actions',
                    elements: [
                        {
                            type: 'button',
                            action_id: 'mention_qa_admin_refresh_stats',
                            text: { type: 'plain_text', text: '🔄 重新整理統計', emoji: true },
                        },
                    ],
                },
            ],
        };
    }

    private accessDeniedModal(text: string): View {
        return {
            type: 'modal',
            title: { type: 'plain_text', text: '權限不足' },
            close: { type: 'plain_text', text: '關閉' },
            blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
        };
    }

    // ---------- Handler Registration ----------

    private registerHandlers(): void {
        this.app.event('message', async ({ event, client, context }) => {
            if (!this.botUserId && context.botUserId) this.botUserId = context.botUserId;
            await this.handleMessageEvent(event as unknown as Record<string, unknown>, client);
        });

        this.app.action('mention_qa_escalate', async ({ ack, body, client }) => {
            await ack();
            await this.handleEscalateAction(body as unknown as Record<string, unknown>, client);
        });

        this.app.action('mention_qa_show_details', async ({ ack, body, client }) => {
            await ack();
            await this.handleShowDetailsAction(body as unknown as Record<string, unknown>, client);
        });

        this.app.action('mention_qa_deep_search', async ({ ack, body, client }) => {
            await ack();
            await this.handleDeepSearchAction(body as unknown as Record<string, unknown>, client);
        });

        this.app.action('mention_qa_toggle_self', async ({ ack, body, client }) => {
            await ack();
            const uid = String((body as { user?: { id?: string } }).user?.id ?? '');
            if (!uid) return;
            const on = await this.store.isTargetEnabled(uid);
            await this.store.setTargetEnabled(uid, !on, uid);
            await this.appHome.publish(client, uid);
        });

        this.app.action('mention_qa_open_targets_modal', async ({ ack, body, client }) => {
            await ack();
            const b = body as { user?: { id?: string }; trigger_id?: string };
            const uid = String(b.user?.id ?? '');
            const triggerId = String(b.trigger_id ?? '');
            if (!triggerId) return;
            if (!(await this.isAdmin(client, uid, { fresh: true }))) {
                await client.views.open({
                    trigger_id: triggerId,
                    view: this.accessDeniedModal('僅 *Workspace Owner / Admin* 可修改全體成員的代答名單；你仍可在首頁使用「暫停／啟用我的代答」。'),
                });
                return;
            }
            const current = await this.store.getEnabledTargets();
            await client.views.open({
                trigger_id: triggerId,
                view: {
                    type: 'modal',
                    callback_id: 'mention_qa_targets_modal_submit',
                    title: { type: 'plain_text', text: '管理代答名單' },
                    submit: { type: 'plain_text', text: '儲存' },
                    close: { type: 'plain_text', text: '取消' },
                    blocks: [
                        { type: 'section', text: { type: 'mrkdwn', text: '選擇在頻道被 `@` 時，要由 Overlooking Bot 先行查詢並回覆的成員：' } },
                        {
                            type: 'input',
                            block_id: 'targets_block',
                            optional: true,
                            label: { type: 'plain_text', text: '啟用代答的成員' },
                            element: {
                                type: 'multi_users_select',
                                action_id: 'targets_select',
                                placeholder: { type: 'plain_text', text: '選擇成員…' },
                                ...(current.length ? { initial_users: current } : {}),
                            },
                        },
                    ],
                },
            });
        });

        this.app.view('mention_qa_targets_modal_submit', async ({ ack, body, view, client }) => {
            await ack();
            const uid = String(body.user?.id ?? '');
            if (!(await this.isAdmin(client, uid, { fresh: true }))) return;
            const selected = (view.state?.values?.targets_block?.targets_select?.selected_users ?? []) as string[];
            await this.store.replaceTargets(selected, uid);
            await this.appHome.publish(client, uid);
        });

        this.app.action('mention_qa_sync_wiki', async ({ ack, body, client }) => {
            await ack();
            const uid = String((body as { user?: { id?: string } }).user?.id ?? '');
            await this.syncKnowledgeBase('manual');
            if (uid) await this.appHome.publish(client, uid);
        });

        this.app.action('mention_qa_admin_toggle_bot', async ({ ack, body, client }) => {
            await ack();
            const b = body as { user?: { id?: string }; trigger_id?: string };
            const uid = String(b.user?.id ?? '');
            if (!(await this.isAdmin(client, uid, { fresh: true }))) {
                if (b.trigger_id) {
                    await client.views.open({
                        trigger_id: b.trigger_id,
                        view: this.accessDeniedModal('僅 *Workspace Owner / Admin* 可切換全體 Bot 開關。'),
                    });
                }
                return;
            }
            const on = await this.store.isBotEnabled();
            await this.store.setBotEnabled(!on, uid);
            await this.appHome.publish(client, uid);
        });

        this.app.action('mention_qa_admin_open_stats', async ({ ack, body, client }) => {
            await ack();
            const b = body as { user?: { id?: string }; trigger_id?: string };
            const uid = String(b.user?.id ?? '');
            if (!b.trigger_id) return;
            if (!(await this.isAdmin(client, uid, { fresh: true }))) {
                await client.views.open({
                    trigger_id: b.trigger_id,
                    view: this.accessDeniedModal('僅 *Workspace Owner / Admin* 可查看狀態與 Token 統計。'),
                });
                return;
            }
            await client.views.open({ trigger_id: b.trigger_id, view: await this.buildAdminStatsModal() });
        });

        this.app.action('mention_qa_admin_refresh_stats', async ({ ack, body, client }) => {
            await ack();
            const b = body as { user?: { id?: string }; view?: { id?: string } };
            const uid = String(b.user?.id ?? '');
            const viewId = String(b.view?.id ?? '');
            if (!uid || !viewId || !(await this.isAdmin(client, uid, { fresh: true }))) return;
            await client.views.update({ view_id: viewId, view: await this.buildAdminStatsModal() });
        });
    }

    // ---------- Message Pipeline ----------

    private async paginateThreadReplies(
        client: WebClient,
        channel: string,
        threadTs: string,
        onPage: (messages: Array<Record<string, unknown>>) => void,
    ): Promise<void> {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_THREAD_PAGES; page++) {
            const resp = await client.conversations.replies({
                channel,
                ts: threadTs,
                limit: THREAD_PAGE_LIMIT,
                ...(cursor ? { cursor } : {}),
            });
            onPage((resp.messages ?? []) as Array<Record<string, unknown>>);
            const next = resp.response_metadata?.next_cursor?.trim();
            if (!next) break;
            cursor = next;
        }
    }

    private async fetchThreadContext(client: WebClient, channel: string, threadTs: string, excludeTs?: string): Promise<ChatThreadMessage[]> {
        const history: ChatThreadMessage[] = [];
        try {
            await this.paginateThreadReplies(client, channel, threadTs, (messages) => {
                for (const m of messages) {
                    const mts = String(m.ts ?? '');
                    if (excludeTs && mts === excludeTs) continue;
                    let txt = String(m.text ?? '').trim();
                    const files = (m.files ?? []) as SlackFileInput[];
                    if (files.length) {
                        const tag = `[附件: ${files.slice(0, 5).map((f) => f.name || f.title || 'attachment').join(', ')}]`;
                        txt = txt ? `${txt}\n${tag}` : tag;
                    }
                    if (!txt) continue;
                    const isBot = Boolean(m.bot_id) || (Boolean(this.botUserId) && m.user === this.botUserId);
                    if (isBot) {
                        txt = stripDuplicateDetailsHint(txt);
                        if (!txt) continue;
                    }
                    history.push({ role: isBot ? 'assistant' : 'user', content: txt });
                }
                if (history.length > MAX_THREAD_CONTEXT) {
                    history.splice(0, history.length - MAX_THREAD_CONTEXT);
                }
            });
        } catch (err) {
            console.warn('mention-qa conversations.replies failed:', slackErrorCode(err));
        }
        return history;
    }

    async handleMessageEvent(event: Record<string, unknown>, client: WebClient): Promise<void> {
        if (event.bot_id || (typeof event.subtype === 'string' && IGNORED_SUBTYPES.has(event.subtype))) return;
        const userId = String(event.user ?? '');
        if (!userId || (this.botUserId && userId === this.botUserId)) return;

        const channelId = String(event.channel ?? '');
        const ts = String(event.ts ?? '');
        const threadTs = String(event.thread_ts ?? ts);
        const text = String(event.text ?? '').trim();
        const files = (event.files ?? []) as SlackFileInput[];
        if (!channelId || !ts || (!text && !files.length)) return;
        if (!this.dedup(channelId, ts)) return;

        // Master switch: SlackStorageModule still archives passively; mention-qa stays silent.
        if (!(await this.store.isBotEnabled())) return;

        const effectiveText = text || FILE_ONLY_FALLBACK_Q;
        const mentions = [...new Set([...text.matchAll(MENTION_RE)].map((m) => m[1]))];
        const isDirectBot = Boolean(this.botUserId && mentions.includes(this.botUserId));
        const otherTargets = mentions.filter((m) => m !== this.botUserId);
        const isThreadReply = threadTs !== ts;

        if (!isThreadReply) {
            if (isDirectBot) {
                await this.processAndReply(client, {
                    channelId, threadTs: ts, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                    targetUserIds: otherTargets, isDirectBot: !otherTargets.length, deepSearch: false, threadHistory: [], files,
                });
                return;
            }
            if (!otherTargets.length) return;
            const enabledTargets: string[] = [];
            for (const u of otherTargets) {
                if (await this.store.isTargetEnabled(u)) enabledTargets.push(u);
            }
            if (!enabledTargets.length) return;
            await this.processAndReply(client, {
                channelId, threadTs: ts, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                targetUserIds: enabledTargets, isDirectBot: false, deepSearch: false, threadHistory: [], files,
            });
            return;
        }

        const state = await this.store.getThread(channelId, threadTs);
        if (!state) {
            if (!isDirectBot) return;
            const hist = await this.fetchThreadContext(client, channelId, threadTs, ts);
            await this.processAndReply(client, {
                channelId, threadTs, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                targetUserIds: otherTargets, isDirectBot: true, deepSearch: false, threadHistory: hist, files,
            });
            return;
        }

        if (isDirectBot) {
            const cleanDirect = this.botUserId ? text.split(`<@${this.botUserId}>`).join('').trim() : text;
            if (state.status === 'escalated' && matchesExplicitEscalate(cleanDirect)) {
                await this.addReaction(client, channelId, ts, 'eyes');
                await this.escalateThread(client, {
                    channelId, threadTs, actorUserId: userId, targetUserIds: state.targetUserIds,
                    sourceMsgTs: ts, reason: '再次提醒', actionTaken: 'nl_escalate_repeat',
                });
                return;
            }
            const hist = await this.fetchThreadContext(client, channelId, threadTs, ts);
            await this.processAndReply(client, {
                channelId, threadTs, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                targetUserIds: state.targetUserIds, isDirectBot: true, deepSearch: state.status === 'escalated', threadHistory: hist, files,
            });
            return;
        }

        if (state.targetUserIds.includes(userId)) {
            if (state.status === 'active') {
                await this.store.markEscalated(channelId, threadTs, userId);
            }
            return;
        }

        const hist = await this.fetchThreadContext(client, channelId, threadTs, ts);
        if (state.status === 'active') {
            await this.processAndReply(client, {
                channelId, threadTs, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                targetUserIds: state.targetUserIds, isDirectBot: false, deepSearch: false, threadHistory: hist, files,
            });
        } else {
            const decision = await this.engine.shouldReengageEscalatedThread(effectiveText, hist, channelId, threadTs);
            if (decision.escalateNow) {
                await this.addReaction(client, channelId, ts, 'eyes');
                await this.escalateThread(client, {
                    channelId, threadTs, actorUserId: userId, targetUserIds: state.targetUserIds,
                    sourceMsgTs: ts, reason: '再次提醒', actionTaken: 'nl_escalate_repeat',
                });
                return;
            }
            if (decision.reengage) {
                await this.processAndReply(client, {
                    channelId, threadTs, sourceMsgTs: ts, question: effectiveText, askerUserId: userId,
                    targetUserIds: state.targetUserIds, isDirectBot: false, deepSearch: decision.forceDeepSearch,
                    threadHistory: hist, skipTriage: true, files,
                });
            }
        }
    }

    async processAndReply(client: WebClient, input: {
        channelId: string;
        threadTs: string;
        sourceMsgTs?: string;
        question: string;
        askerUserId: string;
        targetUserIds: string[];
        isDirectBot: boolean;
        deepSearch: boolean;
        threadHistory: ChatThreadMessage[];
        skipTriage?: boolean;
        files?: SlackFileInput[];
    }): Promise<void> {
        const cleanQ = this.botUserId
            ? input.question.split(`<@${this.botUserId}>`).join('').trim()
            : input.question.trim();
        const reactionTs = input.sourceMsgTs || input.threadTs;
        await this.addReaction(client, input.channelId, reactionTs, 'eyes');

        const hasFiles = Boolean(input.files?.length);
        const explicitEscalate = matchesExplicitEscalate(cleanQ);
        if (!input.isDirectBot && !input.deepSearch && !input.skipTriage && !hasFiles && !explicitEscalate && matchesIgnorePattern(cleanQ)) {
            return; // eyes-only: zero comments, zero deletes
        }

        let batch: AttachmentBatch | undefined;
        let missingScopeNotice = '';
        if (hasFiles && input.files) {
            batch = await this.attachments.processSlackFiles(input.files);
            if (batch.missingFilesScope) {
                missingScopeNotice = MISSING_FILES_SCOPE_NOTICE;
                if (!cleanQ || cleanQ === FILE_ONLY_FALLBACK_Q) {
                    await client.chat.postMessage({ channel: input.channelId, thread_ts: input.threadTs, text: MISSING_FILES_SCOPE_NOTICE });
                    await this.addReaction(client, input.channelId, reactionTs, 'white_check_mark');
                    return;
                }
            }
        }

        let prefetchedTriage: TriageDecision | undefined;
        if (!input.skipTriage && !input.deepSearch) {
            prefetchedTriage = await this.engine.triageMessage({
                question: cleanQ,
                targetLabels: input.targetUserIds.map((u) => this.displayName(u)),
                threadHistory: input.threadHistory,
                isDirectBotMention: input.isDirectBot,
                attachmentSummary: batch ? attachmentTriageSummary(batch) : '',
                channelId: input.channelId,
                threadTs: input.threadTs,
            });
            if (!prefetchedTriage.shouldRespond) return; // eyes-only
            if (prefetchedTriage.tierHint === 'escalate_now') {
                await this.escalateThread(client, {
                    channelId: input.channelId,
                    threadTs: input.threadTs,
                    actorUserId: input.askerUserId,
                    targetUserIds: input.targetUserIds,
                    sourceMsgTs: reactionTs,
                    reason: '要求轉交',
                    actionTaken: 'nl_escalate',
                });
                return;
            }
        }

        const statusText = input.deepSearch
            ? ':mag: 正在擴大搜尋團隊 Wiki、Bambu 官方文件、FRC 文件與網路資料…'
            : hasFiles
                ? ':mag: 正在檢視附件並查詢團隊 Wiki 與官方文件…'
                : ':mag: 正在查詢團隊 Wiki、官方文件與知識庫…';

        const placeholder = await client.chat.postMessage({ channel: input.channelId, thread_ts: input.threadTs, text: statusText });
        const placeholderTs = String(placeholder.ts ?? '');

        let result;
        try {
            result = await this.engine.handleQuestion({
                question: cleanQ,
                threadHistory: input.threadHistory,
                targetUsers: input.targetUserIds.map((u) => this.displayName(u)),
                isDirectBotMention: input.isDirectBot,
                deepSearch: input.deepSearch,
                skipTriage: input.skipTriage,
                prefetchedTriage,
                attachments: batch,
                channelId: input.channelId,
                threadTs: input.threadTs,
            });
        } catch (err) {
            console.error('mention-qa handleQuestion failed:', err);
            await this.addReaction(client, input.channelId, reactionTs, 'warning');
            if (placeholderTs) {
                await client.chat.update({
                    channel: input.channelId,
                    ts: placeholderTs,
                    text: '抱歉，查詢過程中發生未預期錯誤，請稍後重試或通知負責成員協助。',
                });
            }
            return;
        }

        if (result.tier === 'ignored') return;
        if (result.tier === 'escalate_now') {
            if (placeholderTs) await client.chat.delete({ channel: input.channelId, ts: placeholderTs }).catch(() => {});
            await this.escalateThread(client, {
                channelId: input.channelId,
                threadTs: input.threadTs,
                actorUserId: input.askerUserId,
                targetUserIds: input.targetUserIds,
                sourceMsgTs: reactionTs,
                reason: '要求轉交',
                actionTaken: 'nl_escalate',
            });
            return;
        }

        let summaryText = result.summaryText || result.answerText;
        if (missingScopeNotice) summaryText = `${missingScopeNotice}\n\n${summaryText}`;
        const blocks = buildReplyBlocks({
            answerText: summaryText,
            citations: result.citations,
            channelId: input.channelId,
            threadTs: input.threadTs,
            targetUserIds: input.targetUserIds,
            tier: result.tier,
            isDirectBotMention: input.isDirectBot,
            hasDetails: Boolean(result.detailsText || result.canExpandDetails),
        });
        const fallback = normalizeForSlack(summaryText).slice(0, 1500);

        let botMsgTs = placeholderTs;
        if (placeholderTs) {
            await client.chat.update({ channel: input.channelId, ts: placeholderTs, text: fallback, blocks });
        } else {
            const sent = await client.chat.postMessage({ channel: input.channelId, thread_ts: input.threadTs, text: fallback, blocks });
            botMsgTs = String(sent.ts ?? '');
        }

        if (botMsgTs) {
            await this.store.saveBotReply({
                channelId: input.channelId,
                msgTs: botMsgTs,
                threadTs: input.threadTs,
                question: cleanQ,
                summaryText,
                detailsText: result.detailsText,
                citations: result.citations,
                evidenceContext: result.evidenceContext,
            });
        }

        await this.addReaction(client, input.channelId, reactionTs, 'white_check_mark');
        const existingThread = await this.store.getThread(input.channelId, input.threadTs);
        const keepEscalated = existingThread?.status === 'escalated';
        await this.store.upsertThread({
            channelId: input.channelId,
            threadTs: input.threadTs,
            rootUserId: input.askerUserId,
            targetUserIds: input.targetUserIds,
            status: (result.shouldAutoEscalate || keepEscalated) ? 'escalated' : 'active',
            lastBotTs: botMsgTs || undefined,
            lastQuestion: cleanQ,
            escalatedBy: result.shouldAutoEscalate && !keepEscalated ? 'system' : undefined,
        });
        await this.store.logFeedback({
            channelId: input.channelId,
            threadTs: input.threadTs,
            question: cleanQ,
            tier: result.tier,
            toolsUsed: result.toolsUsed,
            citations: result.citations,
            actionTaken: input.deepSearch ? 'deep_search' : 'reply',
        });
    }

    async escalateThread(client: WebClient, input: {
        channelId: string;
        threadTs: string;
        actorUserId: string;
        targetUserIds?: string[];
        sourceMsgTs?: string;
        botMsgTs?: string;
        oldBlocks?: KnownBlock[];
        oldText?: string;
        reason?: string;
        actionTaken?: string;
    }): Promise<void> {
        const state = await this.store.getThread(input.channelId, input.threadTs);
        const targets = input.targetUserIds?.length ? input.targetUserIds : (state?.targetUserIds ?? []);
        const reason = input.reason ?? '轉交';
        const actionTaken = input.actionTaken ?? 'escalate_button';

        if (!targets.length) {
            await client.chat.postMessage({
                channel: input.channelId,
                thread_ts: input.threadTs,
                text: '這串討論目前沒有指定負責成員，請直接 `@` 想詢問的學長姐，我之後就會安靜交給本人處理。',
            });
            if (input.sourceMsgTs) await this.addReaction(client, input.channelId, input.sourceMsgTs, 'white_check_mark');
            return;
        }

        if (!state) {
            await this.store.upsertThread({
                channelId: input.channelId,
                threadTs: input.threadTs,
                rootUserId: input.actorUserId,
                targetUserIds: targets,
                status: 'escalated',
                escalatedBy: input.actorUserId,
            });
        } else {
            await this.store.markEscalated(input.channelId, input.threadTs, input.actorUserId);
        }

        await this.store.logFeedback({
            channelId: input.channelId,
            threadTs: input.threadTs,
            question: state?.lastQuestion ?? '',
            tier: actionTaken === 'escalate_button' ? 'manual_escalate' : 'nl_escalate',
            actionTaken,
        });

        if (input.botMsgTs && input.oldBlocks?.length) {
            const updated = markBlocksEscalated(input.oldBlocks, targets, input.actorUserId, reason);
            await client.chat.update({
                channel: input.channelId,
                ts: input.botMsgTs,
                text: input.oldText || '已通知本人',
                blocks: updated,
            }).catch((err) => console.warn('mention-qa update escalated blocks failed:', slackErrorCode(err)));
        }

        const targetsStr = targets.map((u) => `<@${u}>`).join(' ');
        await client.chat.postMessage({
            channel: input.channelId,
            thread_ts: input.threadTs,
            text: `好的，這題交由本人協助！通知 ${targetsStr}（由 <@${input.actorUserId}> ${reason}）:pray:\n（若還想讓 AI 查官方文件或網路，可隨時點擊「擴大搜尋」或直接 \`@\` 我）`,
        });
        if (input.sourceMsgTs) await this.addReaction(client, input.channelId, input.sourceMsgTs, 'white_check_mark');
    }

    async handleShowDetailsAction(body: Record<string, unknown>, client: WebClient): Promise<void> {
        const actionVal = String(((body.actions as Array<{ value?: string }> | undefined)?.[0]?.value) ?? '');
        const sep = actionVal.indexOf('|');
        if (sep < 0) return;
        const channelId = actionVal.slice(0, sep);
        const threadTs = actionVal.slice(sep + 1);
        const actorId = String((body.user as { id?: string } | undefined)?.id ?? '');
        const msg = (body.message ?? {}) as { ts?: string; text?: string; blocks?: KnownBlock[] };
        const msgTs = String(msg.ts ?? '');

        const saved = msgTs ? await this.store.getBotReply(channelId, msgTs) : null;
        if (!saved || (!saved.detailsText.trim() && !saved.summaryText.trim() && !saved.question.trim())) {
            await client.chat.postMessage({
                channel: channelId,
                thread_ts: threadTs,
                text: '這則舊回覆目前沒有儲存詳細內容，可以點擊「🔍 擴大搜尋」重新產生完整說明。',
            });
            return;
        }

        if (saved.detailsText.trim()) {
            await client.chat.postMessage({
                channel: channelId,
                thread_ts: threadTs,
                text: normalizeForSlack(saved.detailsText).slice(0, 1500),
                blocks: buildDetailsBlocks(saved.detailsText, saved.citations),
            });
            await this.store.logFeedback({
                channelId,
                threadTs,
                question: saved.question,
                tier: 'details',
                actionTaken: 'show_details',
            });
            if (msgTs && msg.blocks?.length) {
                await client.chat.update({
                    channel: channelId,
                    ts: msgTs,
                    text: msg.text || '重點摘要',
                    blocks: markBlocksDetailsExpanded(msg.blocks, actorId),
                }).catch(() => {});
            }
            return;
        }

        if (!(await this.store.isBotEnabled())) {
            await client.chat.postEphemeral({
                channel: channelId,
                user: actorId,
                thread_ts: threadTs,
                text: '⏸ Overlooking Bot 目前已由管理員暫停，暫時無法即時產生詳細資訊。',
            }).catch(() => {});
            return;
        }

        const lockKey = `${channelId}:${msgTs}`;
        if (this.expandingDetails.has(lockKey)) return;
        this.expandingDetails.add(lockKey);

        let placeholderTs = '';
        try {
            const placeholder = await client.chat.postMessage({
                channel: channelId,
                thread_ts: threadTs,
                text: ':book: 正在整理完整步驟與詳細說明…',
            });
            placeholderTs = String(placeholder.ts ?? '');

            const detailsText = await this.engine.generateDetails({
                question: saved.question,
                summaryText: saved.summaryText,
                evidenceContext: saved.evidenceContext ?? '',
                citations: saved.citations,
                channelId,
                threadTs,
            });
            if (!detailsText) {
                if (placeholderTs) {
                    await client.chat.update({
                        channel: channelId,
                        ts: placeholderTs,
                        text: '暫時未能整理出詳細資訊，請稍後重試或點擊「🔍 擴大搜尋」。',
                    });
                }
                return;
            }

            await this.store.updateBotReplyDetails(channelId, msgTs, detailsText);
            const fallback = normalizeForSlack(detailsText).slice(0, 1500);
            const blocks = buildDetailsBlocks(detailsText, saved.citations);
            if (placeholderTs) {
                await client.chat.update({ channel: channelId, ts: placeholderTs, text: fallback, blocks });
            } else {
                await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: fallback, blocks });
            }
            await this.store.logFeedback({
                channelId,
                threadTs,
                question: saved.question,
                tier: 'details',
                actionTaken: 'show_details',
            });
            if (msgTs && msg.blocks?.length) {
                await client.chat.update({
                    channel: channelId,
                    ts: msgTs,
                    text: msg.text || '重點摘要',
                    blocks: markBlocksDetailsExpanded(msg.blocks, actorId),
                }).catch(() => {});
            }
        } catch (err) {
            console.error('mention-qa on-demand details failed:', err);
            const errMsg = '抱歉，整理詳細資訊時發生錯誤，請稍後重試或點擊「🔍 擴大搜尋」。';
            if (placeholderTs) {
                await client.chat.update({ channel: channelId, ts: placeholderTs, text: errMsg }).catch(() => {});
            } else {
                await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: errMsg }).catch(() => {});
            }
        } finally {
            this.expandingDetails.delete(lockKey);
        }
    }

    private async handleEscalateAction(body: Record<string, unknown>, client: WebClient): Promise<void> {
        const actionVal = String(((body.actions as Array<{ value?: string }> | undefined)?.[0]?.value) ?? '');
        const sep = actionVal.indexOf('|');
        if (sep < 0) return;
        const channelId = actionVal.slice(0, sep);
        const threadTs = actionVal.slice(sep + 1);
        const actorId = String((body.user as { id?: string } | undefined)?.id ?? '');
        const msg = (body.message ?? {}) as { ts?: string; text?: string; blocks?: KnownBlock[] };
        await this.escalateThread(client, {
            channelId,
            threadTs,
            actorUserId: actorId,
            botMsgTs: msg.ts,
            oldBlocks: msg.blocks,
            oldText: msg.text,
            reason: '轉交',
            actionTaken: 'escalate_button',
        });
    }

    private async recoverFilesForQuestion(client: WebClient, channelId: string, threadTs: string, question: string): Promise<SlackFileInput[]> {
        if (!question) return [];
        let latestFiles: SlackFileInput[] = [];
        const norm = question.trim();
        try {
            await this.paginateThreadReplies(client, channelId, threadTs, (messages) => {
                for (const m of messages) {
                    if (m.bot_id || (this.botUserId && m.user === this.botUserId)) continue;
                    const files = (m.files ?? []) as SlackFileInput[];
                    if (!files.length) continue;
                    let txt = String(m.text ?? '').trim();
                    if (this.botUserId) txt = txt.split(`<@${this.botUserId}>`).join('').trim();
                    if (txt === norm || (norm === FILE_ONLY_FALLBACK_Q && !txt)) {
                        latestFiles = files;
                    }
                }
            });
        } catch (err) {
            console.warn('mention-qa recoverFilesForQuestion failed:', slackErrorCode(err));
        }
        return latestFiles;
    }

    async handleDeepSearchAction(body: Record<string, unknown>, client: WebClient): Promise<void> {
        const actionVal = String(((body.actions as Array<{ value?: string }> | undefined)?.[0]?.value) ?? '');
        const sep = actionVal.indexOf('|');
        if (sep < 0) return;
        const channelId = actionVal.slice(0, sep);
        const threadTs = actionVal.slice(sep + 1);
        const actorId = String((body.user as { id?: string } | undefined)?.id ?? '');
        if (!(await this.store.isBotEnabled())) {
            await client.chat.postEphemeral({
                channel: channelId,
                user: actorId,
                thread_ts: threadTs,
                text: '⏸ Overlooking Bot 目前已由管理員暫停，暫時無法執行擴大搜尋。',
            }).catch(() => {});
            return;
        }
        const msg = (body.message ?? {}) as { ts?: string };
        const [state, saved] = await Promise.all([
            this.store.getThread(channelId, threadTs),
            msg.ts ? this.store.getBotReply(channelId, msg.ts) : Promise.resolve(null),
        ]);
        let question = saved?.question?.trim() || state?.lastQuestion || '';
        const targets = state?.targetUserIds ?? [];
        const hist = await this.fetchThreadContext(client, channelId, threadTs);
        if (!question) {
            const userMsgs = hist.filter((m) => m.role === 'user').map((m) => m.content);
            question = userMsgs[userMsgs.length - 1] ?? '請重新查證此問題';
        }
        const recoveredFiles = await this.recoverFilesForQuestion(client, channelId, threadTs, question);
        await this.processAndReply(client, {
            channelId,
            threadTs,
            sourceMsgTs: threadTs,
            question,
            askerUserId: actorId,
            targetUserIds: targets,
            isDirectBot: !targets.length,
            deepSearch: true,
            threadHistory: hist,
            skipTriage: true,
            files: recoveredFiles,
        });
    }
}
