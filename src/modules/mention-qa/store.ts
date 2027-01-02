import type { Collection } from 'mongodb';
import type {
    BotStatusStats,
    BotSwitchMeta,
    BudgetSnapshot,
    Citation,
    LlmUsageSummary,
    MentionQaCacheDoc,
    MentionQaConfigDoc,
    MentionQaFeedbackDoc,
    MentionQaReplyDoc,
    MentionQaThreadDoc,
    MentionQaUsageDoc,
    ModelUsageRow,
    WikiSyncStats,
} from './types';

const STATS_TTL_SEC = 90 * 86_400;

export class MentionQaStore {
    constructor(
        private threads: Collection<MentionQaThreadDoc>,
        private replies: Collection<MentionQaReplyDoc>,
        private configs: Collection<MentionQaConfigDoc>,
        private feedback: Collection<MentionQaFeedbackDoc>,
        private usage: Collection<MentionQaUsageDoc>,
        private cache: Collection<MentionQaCacheDoc>,
    ) {}

    async ensureIndexes(): Promise<void> {
        await Promise.all([
            this.usage.createIndex({ createdAt: 1 }, { expireAfterSeconds: STATS_TTL_SEC }),
            this.feedback.createIndex({ createdAt: 1 }, { expireAfterSeconds: STATS_TTL_SEC }),
            this.cache.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        ]).catch((err) => console.warn('mention-qa ensureIndexes warning:', err));
    }

    // ---------- Threads ----------

    private threadId(channelId: string, threadTs: string): string {
        return `${channelId}:${threadTs}`;
    }

    getThread(channelId: string, threadTs: string): Promise<MentionQaThreadDoc | null> {
        return this.threads.findOne({ _id: this.threadId(channelId, threadTs) });
    }

    async upsertThread(input: {
        channelId: string;
        threadTs: string;
        rootUserId?: string;
        targetUserIds?: string[];
        status: 'active' | 'escalated';
        lastBotTs?: string;
        lastQuestion?: string;
        escalatedBy?: string;
    }): Promise<void> {
        const _id = this.threadId(input.channelId, input.threadTs);
        const now = new Date();
        const existing = await this.threads.findOne({ _id });
        const doc: MentionQaThreadDoc = {
            _id,
            channelId: input.channelId,
            threadTs: input.threadTs,
            rootUserId: input.rootUserId || existing?.rootUserId || '',
            targetUserIds: input.targetUserIds?.length ? input.targetUserIds : (existing?.targetUserIds ?? []),
            status: input.status,
            escalatedAt: input.status === 'escalated' ? (existing?.escalatedAt ?? now) : existing?.escalatedAt,
            escalatedBy: input.escalatedBy ?? existing?.escalatedBy,
            lastBotTs: input.lastBotTs ?? existing?.lastBotTs,
            lastQuestion: input.lastQuestion || existing?.lastQuestion || '',
            updatedAt: now,
        };
        await this.threads.replaceOne({ _id }, doc, { upsert: true });
    }

    async markEscalated(channelId: string, threadTs: string, escalatedBy: string): Promise<void> {
        const now = new Date();
        await this.threads.updateOne(
            { _id: this.threadId(channelId, threadTs) },
            { $set: { status: 'escalated', escalatedAt: now, escalatedBy, updatedAt: now } },
        );
    }

    // ---------- Expandable replies ----------

    async saveBotReply(input: {
        channelId: string;
        msgTs: string;
        threadTs: string;
        question?: string;
        summaryText: string;
        detailsText: string;
        citations: Citation[];
        evidenceContext?: string;
    }): Promise<void> {
        const _id = `${input.channelId}:${input.msgTs}`;
        const existing = await this.replies.findOne({ _id });
        await this.replies.replaceOne(
            { _id },
            {
                channelId: input.channelId,
                msgTs: input.msgTs,
                threadTs: input.threadTs,
                question: input.question || existing?.question || '',
                summaryText: input.summaryText,
                detailsText: input.detailsText,
                citations: input.citations,
                evidenceContext: input.evidenceContext ?? existing?.evidenceContext ?? '',
                createdAt: existing?.createdAt ?? new Date(),
            },
            { upsert: true },
        );
    }

    async updateBotReplyDetails(channelId: string, msgTs: string, detailsText: string): Promise<void> {
        await this.replies.updateOne(
            { _id: `${channelId}:${msgTs}` },
            { $set: { detailsText } },
        );
    }

    getBotReply(channelId: string, msgTs: string): Promise<MentionQaReplyDoc | null> {
        return this.replies.findOne({ _id: `${channelId}:${msgTs}` });
    }

    // ---------- QA Targets ----------

    async seedDefaultTargets(userIds: string[]): Promise<void> {
        if (!userIds.length) return;
        const existing = await this.configs.findOne({ _id: 'qa_targets' });
        if (existing) return;
        await this.configs.insertOne({
            _id: 'qa_targets',
            enabledUserIds: [...new Set(userIds.filter(Boolean))],
            updatedAt: new Date(),
            updatedBy: 'seed',
        });
    }

    async getEnabledTargets(): Promise<string[]> {
        const doc = (await this.configs.findOne({ _id: 'qa_targets' })) as MentionQaConfigDoc | null;
        if (!doc || doc._id !== 'qa_targets') return [];
        return [...doc.enabledUserIds].sort();
    }

    async isTargetEnabled(userId: string): Promise<boolean> {
        const list = await this.getEnabledTargets();
        return list.includes(userId);
    }

    async setTargetEnabled(userId: string, enabled: boolean, updatedBy: string): Promise<void> {
        const current = new Set(await this.getEnabledTargets());
        if (enabled) current.add(userId);
        else current.delete(userId);
        await this.replaceTargets([...current], updatedBy);
    }

    async replaceTargets(userIds: string[], updatedBy: string): Promise<void> {
        const replacement: MentionQaConfigDoc = {
            _id: 'qa_targets',
            enabledUserIds: [...new Set(userIds.filter(Boolean))].sort(),
            updatedAt: new Date(),
            updatedBy,
        };
        await this.configs.replaceOne({ _id: 'qa_targets' }, replacement, { upsert: true });
    }

    // ---------- Master Bot Switch ----------

    async isBotEnabled(): Promise<boolean> {
        const doc = (await this.configs.findOne({ _id: 'bot_switch' })) as MentionQaConfigDoc | null;
        if (!doc || doc._id !== 'bot_switch') return true;
        return doc.enabled;
    }

    async setBotEnabled(enabled: boolean, updatedBy: string): Promise<void> {
        const replacement: MentionQaConfigDoc = { _id: 'bot_switch', enabled, updatedBy, updatedAt: new Date() };
        await this.configs.replaceOne({ _id: 'bot_switch' }, replacement, { upsert: true });
    }

    async getBotSwitchMeta(): Promise<BotSwitchMeta | null> {
        const doc = (await this.configs.findOne({ _id: 'bot_switch' })) as MentionQaConfigDoc | null;
        if (!doc || doc._id !== 'bot_switch') return null;
        return {
            enabled: doc.enabled,
            updatedBy: doc.updatedBy,
            updatedAt: Math.floor(doc.updatedAt.getTime() / 1000),
        };
    }

    // ---------- Wiki sync stats & Winlab budget snapshot ----------

    async getWikiSyncStats(): Promise<WikiSyncStats | null> {
        const doc = (await this.configs.findOne({ _id: 'wiki_sync_stats' })) as MentionQaConfigDoc | null;
        if (!doc || doc._id !== 'wiki_sync_stats') return null;
        return doc.stats;
    }

    async saveWikiSyncStats(stats: WikiSyncStats): Promise<void> {
        const replacement: MentionQaConfigDoc = { _id: 'wiki_sync_stats', stats, updatedAt: new Date() };
        await this.configs.replaceOne({ _id: 'wiki_sync_stats' }, replacement, { upsert: true });
    }

    async getBudgetSnapshot(): Promise<BudgetSnapshot> {
        const doc = (await this.configs.findOne({ _id: 'llm_budget_snapshot' })) as MentionQaConfigDoc | null;
        if (!doc || doc._id !== 'llm_budget_snapshot') return {};
        return doc.snapshot;
    }

    async saveBudgetSnapshot(patch: Partial<BudgetSnapshot>): Promise<void> {
        const current = await this.getBudgetSnapshot();
        const next: BudgetSnapshot = {
            ...current,
            ...(patch.spend !== undefined ? { spend: patch.spend } : {}),
            ...(patch.maxBudget !== undefined ? { maxBudget: patch.maxBudget } : {}),
            ...(patch.rpmLimit !== undefined ? { rpmLimit: patch.rpmLimit } : {}),
            ...(patch.tpmLimit !== undefined ? { tpmLimit: patch.tpmLimit } : {}),
            updatedAt: Math.floor(Date.now() / 1000),
        };
        const replacement: MentionQaConfigDoc = { _id: 'llm_budget_snapshot', snapshot: next, updatedAt: new Date() };
        await this.configs.replaceOne({ _id: 'llm_budget_snapshot' }, replacement, { upsert: true });
    }

    // ---------- Document cache ----------

    async getCachedDoc(source: string, docKey: string): Promise<MentionQaCacheDoc | null> {
        const doc = await this.cache.findOne({ _id: `${source}:${docKey}` });
        if (!doc) return null;
        if (doc.expiresAt.getTime() <= Date.now()) return null;
        return doc;
    }

    async setCachedDoc(input: {
        source: string;
        docKey: string;
        title: string;
        url: string;
        content: string;
        ttlSeconds: number;
    }): Promise<void> {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
        const _id = `${input.source}:${input.docKey}`;
        await this.cache.replaceOne(
            { _id },
            { source: input.source, docKey: input.docKey, title: input.title, url: input.url, content: input.content, fetchedAt: now, expiresAt },
            { upsert: true },
        );
    }

    async clearCacheSource(source: string): Promise<number> {
        const res = await this.cache.deleteMany({ source });
        return res.deletedCount ?? 0;
    }

    // ---------- Feedback & Token usage ----------

    async logFeedback(input: {
        channelId: string;
        threadTs: string;
        question: string;
        tier: string;
        toolsUsed?: string[];
        citations?: Citation[];
        actionTaken: string;
    }): Promise<void> {
        await this.feedback.insertOne({
            channelId: input.channelId,
            threadTs: input.threadTs,
            question: input.question,
            tier: input.tier,
            toolsUsed: input.toolsUsed ?? [],
            citations: input.citations ?? [],
            actionTaken: input.actionTaken,
            createdAt: new Date(),
        });
    }

    async logLlmUsage(input: {
        model: string;
        stage: string;
        promptTokens?: number;
        completionTokens?: number;
        totalTokens?: number;
        reasoningTokens?: number;
        cachedTokens?: number;
        ocrPages?: number;
        costUsd?: number;
        channelId?: string;
        threadTs?: string;
    }): Promise<void> {
        await this.usage.insertOne({
            model: input.model,
            stage: input.stage,
            promptTokens: input.promptTokens ?? 0,
            completionTokens: input.completionTokens ?? 0,
            totalTokens: input.totalTokens ?? 0,
            reasoningTokens: input.reasoningTokens ?? 0,
            cachedTokens: input.cachedTokens ?? 0,
            ocrPages: input.ocrPages ?? 0,
            costUsd: input.costUsd ?? 0,
            channelId: input.channelId ?? '',
            threadTs: input.threadTs ?? '',
            createdAt: new Date(),
        });
    }

    async getLlmUsageSummary(since?: Date): Promise<LlmUsageSummary> {
        const pipeline: Array<Record<string, unknown>> = [];
        if (since) pipeline.push({ $match: { createdAt: { $gte: since } } });
        pipeline.push({
            $group: {
                _id: '$model',
                calls: { $sum: 1 },
                promptTokens: { $sum: '$promptTokens' },
                completionTokens: { $sum: '$completionTokens' },
                totalTokens: { $sum: '$totalTokens' },
                reasoningTokens: { $sum: '$reasoningTokens' },
                cachedTokens: { $sum: '$cachedTokens' },
                ocrPages: { $sum: '$ocrPages' },
                costUsd: { $sum: '$costUsd' },
            },
        });
        const rows = await this.usage.aggregate(pipeline).toArray() as Array<Record<string, unknown>>;
        const totals: LlmUsageSummary = {
            calls: 0,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            reasoningTokens: 0,
            cachedTokens: 0,
            ocrPages: 0,
            costUsd: 0,
            byModel: [],
        };
        const byModel: ModelUsageRow[] = rows.map((r) => {
            const row: ModelUsageRow = {
                model: String(r._id ?? ''),
                calls: Number(r.calls ?? 0),
                promptTokens: Number(r.promptTokens ?? 0),
                completionTokens: Number(r.completionTokens ?? 0),
                totalTokens: Number(r.totalTokens ?? 0),
                reasoningTokens: Number(r.reasoningTokens ?? 0),
                cachedTokens: Number(r.cachedTokens ?? 0),
                ocrPages: Number(r.ocrPages ?? 0),
                costUsd: Number(r.costUsd ?? 0),
            };
            totals.calls += row.calls;
            totals.promptTokens += row.promptTokens;
            totals.completionTokens += row.completionTokens;
            totals.totalTokens += row.totalTokens;
            totals.reasoningTokens += row.reasoningTokens;
            totals.cachedTokens += row.cachedTokens;
            totals.ocrPages += row.ocrPages;
            totals.costUsd += row.costUsd;
            return row;
        });
        totals.byModel = byModel.sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
        return totals;
    }

    async getBotStatusStats(todayStart: Date, sevenDaysAgo: Date): Promise<BotStatusStats> {
        const [
            usageAll,
            usageToday,
            usage7d,
            budgetSnapshot,
            threadsTotal,
            threadsActive,
            threadsEscalated,
            feedbackGroups,
            recentFeedback,
            botRepliesCount,
            docCacheCount,
            enabledTargets,
        ] = await Promise.all([
            this.getLlmUsageSummary(),
            this.getLlmUsageSummary(todayStart),
            this.getLlmUsageSummary(sevenDaysAgo),
            this.getBudgetSnapshot(),
            this.threads.countDocuments({}),
            this.threads.countDocuments({ status: 'active' }),
            this.threads.countDocuments({ status: 'escalated' }),
            this.feedback.aggregate([
                { $group: { _id: '$actionTaken', count: { $sum: 1 } } },
            ]).toArray() as Promise<Array<{ _id?: unknown; count?: unknown }>>,
            this.feedback.find({}).sort({ createdAt: -1 }).limit(5).toArray(),
            this.replies.countDocuments({}),
            this.cache.countDocuments({}),
            this.getEnabledTargets(),
        ]);

        const feedbackCounts: Record<string, number> = {};
        for (const g of feedbackGroups) {
            const key = String(g._id ?? '');
            feedbackCounts[key] = Number(g.count ?? 0);
        }
        return {
            usageAll,
            usageToday,
            usage7d,
            budgetSnapshot,
            threadsTotal,
            threadsActive,
            threadsEscalated,
            feedbackCounts,
            botRepliesCount,
            docCacheCount,
            enabledTargetsCount: enabledTargets.length,
            recentQuestions: recentFeedback.map((f) => ({
                question: f.question,
                tier: f.tier,
                actionTaken: f.actionTaken,
                createdAt: Math.floor(f.createdAt.getTime() / 1000),
            })),
        };
    }
}
