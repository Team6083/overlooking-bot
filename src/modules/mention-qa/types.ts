export type SourceType = 'team_wiki' | 'official_doc' | 'web';

export interface Citation {
    title: string;
    url: string;
    sourceType: SourceType;
    snippet?: string;
}

export interface ToolResult {
    content: string;
    citations?: Citation[];
}

export type TierHint = 'search' | 'escalate_realtime' | 'escalate_now';

export interface TriageDecision {
    shouldRespond: boolean;
    tierHint: TierHint;
    subQuestions: string[];
    suggestedQueries: string[];
    domainHints: string[];
    reason: string;
}

export interface FollowupDecision {
    reengage: boolean;
    forceDeepSearch: boolean;
    escalateNow: boolean;
    reason: string;
}

export interface LlmUsageTotals {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    ocrPages: number;
    costUsd: number;
}

export interface ModelUsageRow extends LlmUsageTotals {
    model: string;
}

export interface LlmUsageSummary extends LlmUsageTotals {
    byModel: ModelUsageRow[];
}

export interface BudgetSnapshot {
    spend?: number;
    maxBudget?: number;
    rpmLimit?: number;
    tpmLimit?: number;
    updatedAt?: number;
}

export interface AgentResult {
    tier: 'search' | 'escalate_realtime' | 'escalate_now' | 'ignored';
    answerText: string;
    summaryText: string;
    detailsText: string;
    citations: Citation[];
    toolsUsed: string[];
    shouldAutoEscalate: boolean;
    escalationReason: string;
    triage?: TriageDecision;
    usage?: Partial<LlmUsageTotals>;
    evidenceContext?: string;
    canExpandDetails?: boolean;
}

export type AttachmentKind = 'image' | 'pdf' | 'text' | 'unsupported';

export interface ProcessedAttachment {
    fileId: string;
    name: string;
    mimetype: string;
    kind: AttachmentKind;
    extractedText?: string;
    imageDataUrl?: string;
    rawBytes?: Buffer;
    ocrUsed?: boolean;
    note?: string;
}

export interface AttachmentBatch {
    items: ProcessedAttachment[];
    missingFilesScope: boolean;
    warnings: string[];
}

export interface SlackFileInput {
    id?: string;
    name?: string;
    title?: string;
    mimetype?: string;
    size?: number;
    url_private_download?: string;
    url_private?: string;
    thumb_1024?: string;
    thumb_960?: string;
    thumb_720?: string;
}

export interface WikiSyncStats {
    pageCount: number;
    truncated: boolean;
    glossaryCount: number;
    syncedAt: number;
    trigger?: string;
    nextAutoSyncAt?: number;
    lastError?: string;
    lastFailedAt?: number;
}

export interface BotSwitchMeta {
    enabled: boolean;
    updatedBy: string;
    updatedAt: number;
}

export interface RecentQuestionRow {
    question: string;
    tier: string;
    actionTaken: string;
    createdAt: number;
}

export interface BotStatusStats {
    usageAll: LlmUsageSummary;
    usageToday: LlmUsageSummary;
    usage7d: LlmUsageSummary;
    budgetSnapshot: BudgetSnapshot;
    threadsTotal: number;
    threadsActive: number;
    threadsEscalated: number;
    feedbackCounts: Record<string, number>;
    botRepliesCount: number;
    docCacheCount: number;
    enabledTargetsCount: number;
    recentQuestions: RecentQuestionRow[];
}

// ---------- MongoDB Document Types ----------

export interface MentionQaThreadDoc {
    _id: string; // `${channelId}:${threadTs}`
    channelId: string;
    threadTs: string;
    rootUserId: string;
    targetUserIds: string[];
    status: 'active' | 'escalated';
    escalatedAt?: Date;
    escalatedBy?: string;
    lastBotTs?: string;
    lastQuestion: string;
    updatedAt: Date;
}

export interface MentionQaReplyDoc {
    _id: string; // `${channelId}:${msgTs}`
    channelId: string;
    msgTs: string;
    threadTs: string;
    question: string;
    summaryText: string;
    detailsText: string;
    citations: Citation[];
    evidenceContext?: string;
    createdAt: Date;
}

export type MentionQaConfigDoc =
    | { _id: 'qa_targets'; enabledUserIds: string[]; updatedAt: Date; updatedBy: string }
    | { _id: 'bot_switch'; enabled: boolean; updatedBy: string; updatedAt: Date }
    | { _id: 'wiki_sync_stats'; stats: WikiSyncStats; updatedAt: Date }
    | { _id: 'llm_budget_snapshot'; snapshot: BudgetSnapshot; updatedAt: Date };

export interface MentionQaFeedbackDoc {
    channelId: string;
    threadTs: string;
    question: string;
    tier: string;
    toolsUsed: string[];
    citations: Citation[];
    actionTaken: string;
    createdAt: Date;
}

export interface MentionQaUsageDoc {
    model: string;
    stage: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    ocrPages: number;
    costUsd: number;
    channelId: string;
    threadTs: string;
    createdAt: Date;
}

export interface MentionQaCacheDoc {
    _id: string; // `${source}:${docKey}`
    source: string;
    docKey: string;
    title: string;
    url: string;
    content: string;
    fetchedAt: Date;
    expiresAt: Date;
}

export interface OpenAiToolSchema {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}

export interface OpenAiToolCall {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string;
    };
}

export interface ChatThreadMessage {
    role: 'user' | 'assistant';
    content: string;
}
