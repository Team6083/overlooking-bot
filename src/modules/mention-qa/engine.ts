import type { MentionQaConfig, ReasoningEffort } from '../../config';
import { attachmentAgentContext, attachmentTriageSummary, SlackAttachmentProcessor } from './attachments';
import { sanitizeModelOutput, splitSummaryAndDetails, stripDuplicateDetailsHint } from './formatter';
import { buildAgentSystemPrompt, buildDeepSearchAddendum, buildDetailsSystemPrompt, ESCALATED_FOLLOWUP_PROMPT, TRIAGE_SYSTEM_PROMPT } from './prompts';
import type { MentionQaStore } from './store';
import { MentionQaTools, TOOL_SCHEMAS } from './tools';
import type {
    AgentResult,
    AttachmentBatch,
    ChatThreadMessage,
    Citation,
    FollowupDecision,
    LlmUsageTotals,
    OpenAiToolCall,
    TierHint,
    TriageDecision,
} from './types';

export const IGNORE_PATTERNS: RegExp[] = [
    /^\s*$/,
    /^(?:<@[^>]+>\s*)+$/,
    /^(?:<@[^>]+>\s*)*(?:早安|午安|晚安|嗨|哈囉|hi|Hi|HI|hello|Hello|HELLO|yo|Yo|好喔|好啊|沒問題|收到|了解|謝謝|感謝|好的|ok|OK|Okay|謝謝學長|謝謝學姐|已處理|done|DONE)[!！。.。~～\s]*$/,
    /^(?:<@[^>]+>\s*)*<https?:\/\/[^>]+>\s*$/,
];

const MENTION_STRIP_RE = /<@[A-Z0-9]+>/g;
const INFO_QUESTION_RE = /(?:是誰|誰是|哪一位|哪位|怎麼聯絡|聯絡方式|叫什麼|是什麼|為何|為什麼|多少|怎麼設|怎麼用|在哪|哪裡|什麼時候)/;
const ESCALATE_PATTERNS: RegExp[] = [
    /(?:通知|呼叫|轉交給?|換(?:成)?)(?:一下|一次)?(?:他|她)?(?:本人|真人|負責人)/,
    /(?:幫我|可以|麻煩|再)?(?:叫|找(?!不到)|請(?!問)|讓)(?:一下|一次)?(?:他|她)?(?:本人|真人)(?:$|來|回答|回覆|處理|看|親自|幫|講|說|回|嗎|吧|喔|呢|[!！?？。])/,
    /(?:叫|找(?!不到)|請(?!問)|讓)(?:一下|一次)?負責人(?:來|回答|回覆|處理|看|親自|幫)/,
    /(?:請(?!問)|叫|找(?!不到)|通知|呼叫|轉交給?|讓)(?:一下|一次)?(?:學長姐|學長|學姐)(?:來|回答|回覆|處理|看|親自)/,
    /(?:本人|真人)(?:來|親自)?(?:回答|回覆|處理|看)|(?:本人|真人)來/,
];

function parseNum(v: string | null): number | undefined {
    if (v === null || v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}

export function extractJsonObject(text: string): Record<string, unknown> {
    let raw = (text || '').trim();
    if (raw.startsWith('```')) {
        raw = raw.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
    }
    try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>;
    } catch {
        // try brace extraction
    }
    const m = /\{[\s\S]*\}/.exec(raw);
    if (m) {
        try {
            const obj = JSON.parse(m[0]);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>;
        } catch {
            // ignore
        }
    }
    return {};
}

export function matchesIgnorePattern(text: string): boolean {
    const trimmed = text.trim();
    return IGNORE_PATTERNS.some((pat) => pat.test(trimmed));
}

export function matchesExplicitEscalate(text: string): boolean {
    const clean = (text || '').replace(MENTION_STRIP_RE, '').trim();
    if (!clean || clean.length > 60) return false;
    if (INFO_QUESTION_RE.test(clean)) return false;
    if (['上次', '說過', '教過', '寫的'].some((k) => clean.includes(k))) return false;
    return ESCALATE_PATTERNS.some((pat) => pat.test(clean));
}

interface ChatCompletionResponse {
    choices?: Array<{
        finish_reason?: string | null;
        message?: {
            content?: string | null;
            tool_calls?: OpenAiToolCall[];
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
        prompt_tokens_details?: { cached_tokens?: number };
    };
}

export class AgentEngine {
    private fetchFn: typeof fetch;
    private reasoningEffortFallbackByModel = new Map<string, ReasoningEffort | null>();

    constructor(
        private config: MentionQaConfig,
        private tools: MentionQaTools,
        private attachments: SlackAttachmentProcessor,
        private store: MentionQaStore,
        fetchImpl?: typeof fetch,
    ) {
        this.fetchFn = fetchImpl ?? globalThis.fetch;
    }

    private async callChatCompletion(
        body: Record<string, unknown>,
        stage: string,
        channelId = '',
        threadTs = '',
    ): Promise<{ data: ChatCompletionResponse; usage?: Partial<LlmUsageTotals> }> {
        const model = String(body.model ?? '');
        const requestedEffort = 'reasoning_effort' in body ? String(body.reasoning_effort) : '';
        const fallbackKey = requestedEffort ? `${model}|${requestedEffort}` : '';
        let reqBody = body;
        if (fallbackKey && this.reasoningEffortFallbackByModel.has(fallbackKey)) {
            const mapped = this.reasoningEffortFallbackByModel.get(fallbackKey);
            reqBody = { ...body };
            if (mapped === null) delete reqBody.reasoning_effort;
            else reqBody.reasoning_effort = mapped;
        }

        const send = (payload: Record<string, unknown>) => this.fetchFn(`${this.config.llmBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.config.llmApiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(60_000),
        });

        let resp = await send(reqBody);
        for (let attempt = 0; !resp.ok && attempt < 2; attempt++) {
            const errText = await resp.text().catch(() => '');
            if (resp.status === 400 && 'reasoning_effort' in reqBody && errText.includes('reasoning_effort')) {
                const cur = String(reqBody.reasoning_effort);
                const retryBody = { ...reqBody };
                if (cur === 'none' || cur === 'minimal') {
                    console.warn(`Model ${model} rejected reasoning_effort=${cur}; retrying with low.`);
                    if (fallbackKey) this.reasoningEffortFallbackByModel.set(fallbackKey, 'low');
                    retryBody.reasoning_effort = 'low';
                } else {
                    console.warn(`Model ${model} rejected reasoning_effort=${cur}; retrying without it.`);
                    if (fallbackKey) this.reasoningEffortFallbackByModel.set(fallbackKey, null);
                    delete retryBody.reasoning_effort;
                }
                reqBody = retryBody;
                resp = await send(retryBody);
                continue;
            }
            throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 240)}`);
        }
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 240)}`);
        }

        const respCost = parseNum(resp.headers.get('x-litellm-response-cost')) ?? 0;
        const spend = parseNum(resp.headers.get('x-litellm-key-spend'));
        const maxBudget = parseNum(resp.headers.get('x-litellm-key-max-budget'));
        const rpmLimit = parseNum(resp.headers.get('x-litellm-key-rpm-limit'));
        const tpmLimit = parseNum(resp.headers.get('x-litellm-key-tpm-limit'));
        if (spend !== undefined || maxBudget !== undefined || rpmLimit !== undefined || tpmLimit !== undefined) {
            await this.store.saveBudgetSnapshot({ spend, maxBudget, rpmLimit, tpmLimit }).catch(() => {});
        }

        const data = (await resp.json()) as ChatCompletionResponse;
        const u = data.usage;
        if (!u) return { data };
        const promptTokens = Number(u.prompt_tokens ?? 0);
        const completionTokens = Number(u.completion_tokens ?? 0);
        const totalTokens = Number(u.total_tokens ?? promptTokens + completionTokens);
        const reasoningTokens = Number(u.completion_tokens_details?.reasoning_tokens ?? 0);
        const cachedTokens = Number(u.prompt_tokens_details?.cached_tokens ?? 0);
        if (totalTokens > 0 || promptTokens > 0 || completionTokens > 0) {
            await this.store.logLlmUsage({
                model: String(body.model ?? ''),
                stage,
                promptTokens,
                completionTokens,
                totalTokens,
                reasoningTokens,
                cachedTokens,
                costUsd: respCost,
                channelId,
                threadTs,
            }).catch(() => {});
        }
        return {
            data,
            usage: { calls: 1, promptTokens, completionTokens, totalTokens, reasoningTokens, cachedTokens, costUsd: respCost },
        };
    }

    async triageMessage(input: {
        question: string;
        targetLabels?: string[];
        threadHistory?: ChatThreadMessage[];
        isDirectBotMention?: boolean;
        attachmentSummary?: string;
        channelId?: string;
        threadTs?: string;
    }): Promise<TriageDecision> {
        const explicitEscalate = matchesExplicitEscalate(input.question);
        if (!input.isDirectBotMention && !input.attachmentSummary && !explicitEscalate && matchesIgnorePattern(input.question)) {
            return { shouldRespond: false, tierHint: 'search', subQuestions: [], suggestedQueries: [], domainHints: [], reason: 'matched ignore pattern' };
        }

        const parts: string[] = [];
        if (input.targetLabels?.length) parts.push(`被 @ 的對象：${input.targetLabels.join(', ')}`);
        if (input.threadHistory?.length) {
            const histStr = input.threadHistory.slice(-6).map((m) => `- ${m.role}: ${m.content.slice(0, 300)}`).join('\n');
            parts.push(`近期討論串脈絡：\n${histStr}`);
        }
        if (input.attachmentSummary) parts.push(`附件資訊：\n${input.attachmentSummary}`);
        parts.push(`最新訊息：\n${input.question}`);

        let data: Record<string, unknown>;
        try {
            const { data: resp } = await this.callChatCompletion(
                {
                    model: this.config.llmFastModel,
                    messages: [
                        { role: 'system', content: TRIAGE_SYSTEM_PROMPT },
                        { role: 'user', content: parts.join('\n\n') },
                    ],
                    temperature: 0,
                    max_tokens: 450,
                    ...(this.config.triageReasoningEffort ? { reasoning_effort: this.config.triageReasoningEffort } : {}),
                },
                'triage',
                input.channelId,
                input.threadTs,
            );
            data = extractJsonObject(resp.choices?.[0]?.message?.content ?? '');
        } catch (err) {
            console.warn('Triage LLM failed; defaulting:', err);
            if (explicitEscalate) {
                return { shouldRespond: true, tierHint: 'escalate_now', subQuestions: [input.question], suggestedQueries: [], domainHints: [], reason: '使用者明確要求轉交本人' };
            }
            return { shouldRespond: true, tierHint: 'search', subQuestions: [input.question], suggestedQueries: [input.question.slice(0, 80)], domainHints: [], reason: 'triage fallback' };
        }

        let shouldRespond = data.should_respond !== false;
        if (input.isDirectBotMention) shouldRespond = true;
        const rawHint = String(data.tier_hint ?? 'search');
        let tierHint: TierHint = (rawHint === 'escalate_realtime' || rawHint === 'escalate_now') ? rawHint : 'search';
        let reason = String(data.reason ?? '');

        if (explicitEscalate && (!shouldRespond || tierHint !== 'escalate_now')) {
            shouldRespond = true;
            tierHint = 'escalate_now';
            reason = '使用者明確要求轉交本人';
        }

        return {
            shouldRespond,
            tierHint,
            subQuestions: Array.isArray(data.sub_questions) ? data.sub_questions.map(String).filter(Boolean) : [],
            suggestedQueries: Array.isArray(data.suggested_queries) ? data.suggested_queries.map(String).filter(Boolean) : [],
            domainHints: Array.isArray(data.domain_hints) ? data.domain_hints.map(String).filter(Boolean) : [],
            reason,
        };
    }

    async shouldReengageEscalatedThread(
        newMessage: string,
        threadHistory: ChatThreadMessage[],
        channelId = '',
        threadTs = '',
    ): Promise<FollowupDecision> {
        if (matchesExplicitEscalate(newMessage)) {
            return { reengage: false, forceDeepSearch: false, escalateNow: true, reason: '使用者明確要求再次通知本人' };
        }
        const histStr = threadHistory.slice(-8).map((m) => `- ${m.role}: ${m.content.slice(0, 300)}`).join('\n');
        try {
            const { data: resp } = await this.callChatCompletion(
                {
                    model: this.config.llmFastModel,
                    messages: [
                        { role: 'system', content: ESCALATED_FOLLOWUP_PROMPT },
                        { role: 'user', content: `討論串歷史：\n${histStr}\n\n最新訊息：\n${newMessage}` },
                    ],
                    temperature: 0,
                    max_tokens: 200,
                    ...(this.config.triageReasoningEffort ? { reasoning_effort: this.config.triageReasoningEffort } : {}),
                },
                'escalated_followup',
                channelId,
                threadTs,
            );
            const data = extractJsonObject(resp.choices?.[0]?.message?.content ?? '');
            const escalateNow = Boolean(data.escalate_now);
            return {
                reengage: escalateNow ? false : Boolean(data.reengage),
                forceDeepSearch: data.force_deep_search !== false,
                escalateNow,
                reason: String(data.reason ?? ''),
            };
        } catch {
            return { reengage: false, forceDeepSearch: false, escalateNow: false, reason: 'llm error' };
        }
    }

    private async fallbackImagesToOcrText(baseText: string, batch: AttachmentBatch): Promise<string> {
        const blocks: string[] = [];
        const imgs = batch.items.filter((i) => i.kind === 'image' && i.rawBytes);
        for (let idx = 0; idx < imgs.length; idx++) {
            const img = imgs[idx];
            let md = '';
            try {
                md = await this.attachments.ocrBytes(img.rawBytes!, img.mimetype, false);
            } catch (err) {
                console.warn(`Image OCR fallback failed for ${img.name}:`, err);
            }
            blocks.push(
                md.trim()
                    ? `### 圖片 ${idx + 1}（${img.name}）OCR 辨識結果\n${md.trim().slice(0, 4000)}`
                    : `### 圖片 ${idx + 1}（${img.name}）\n_（未能從圖片辨識出文字）_`,
            );
        }
        return blocks.length ? `${baseText}\n\n[圖片 OCR 內容]\n${blocks.join('\n\n')}` : baseText;
    }

    async handleQuestion(input: {
        question: string;
        threadHistory?: ChatThreadMessage[];
        targetUsers?: string[];
        isDirectBotMention?: boolean;
        deepSearch?: boolean;
        skipTriage?: boolean;
        prefetchedTriage?: TriageDecision;
        attachments?: AttachmentBatch;
        channelId?: string;
        threadTs?: string;
    }): Promise<AgentResult> {
        let triage = input.prefetchedTriage;
        const attSummary = input.attachments ? attachmentTriageSummary(input.attachments) : '';
        if (!input.skipTriage && !input.deepSearch) {
            if (!triage) {
                triage = await this.triageMessage({
                    question: input.question,
                    targetLabels: input.targetUsers,
                    threadHistory: input.threadHistory,
                    isDirectBotMention: input.isDirectBotMention,
                    attachmentSummary: attSummary,
                    channelId: input.channelId,
                    threadTs: input.threadTs,
                });
            }
            if (!triage.shouldRespond) {
                return { tier: 'ignored', answerText: '', summaryText: '', detailsText: '', citations: [], toolsUsed: [], shouldAutoEscalate: false, escalationReason: triage.reason, triage };
            }
            if (triage.tierHint === 'escalate_now') {
                return { tier: 'escalate_now', answerText: '', summaryText: '', detailsText: '', citations: [], toolsUsed: [], shouldAutoEscalate: true, escalationReason: triage.reason || '使用者要求轉交本人', triage };
            }
            if (triage.tierHint === 'escalate_realtime' && !input.isDirectBotMention) {
                const sopQuery = triage.suggestedQueries[0] || input.question.slice(0, 30);
                const sopSession = this.tools.newSession();
                await sopSession.executeOne('search_team_wiki', JSON.stringify({ query: sopQuery.slice(0, 40), limit: 3 }));
                const cites = [...sopSession.citationsByUrl.values()].slice(0, 5);
                const targetStr = input.targetUsers?.map((u) => (u.startsWith('U') ? `<@${u}>` : u)).join(' ') || '相關負責成員';
                const safeReason = sanitizeModelOutput(triage.reason) || '屬於即時人工確認事項';
                let body = `這題涉及團隊即時狀態、借用情況或審批，需要由本人協助確認（${targetStr}）:pray:\n> 判斷原因：${safeReason}`;
                if (cites.length) {
                    body += `\n\n先附上可能相關的團隊參考資料供參考：\n${cites.map((c) => `- <${c.url}|${c.title}>`).join('\n')}`;
                }
                return {
                    tier: 'escalate_realtime',
                    answerText: body,
                    summaryText: body,
                    detailsText: '',
                    citations: cites,
                    toolsUsed: sopSession.toolsUsed,
                    shouldAutoEscalate: true,
                    escalationReason: safeReason,
                    triage,
                };
            }
        }

        const detailsMode = this.config.detailsMode ?? 'on_demand';
        let systemPrompt = buildAgentSystemPrompt(detailsMode);
        if (input.deepSearch) systemPrompt += `\n${buildDeepSearchAddendum()}`;

        const messages: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];
        for (const item of (input.threadHistory ?? []).slice(-6)) {
            if (item.content.trim()) messages.push({ role: item.role, content: item.content.slice(0, 1200) });
        }

        const planningNotes: string[] = [];
        if (input.targetUsers?.length) planningNotes.push(`被 @ 對象：${input.targetUsers.join(', ')}`);
        if (triage?.domainHints.length) planningNotes.push(`領域提示：${triage.domainHints.join(', ')}`);
        if (triage && triage.subQuestions.length > 1) {
            planningNotes.push(`已偵測到多題連問，請務必逐題平行查證並全部作答：\n${triage.subQuestions.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`);
        }
        if (triage?.suggestedQueries.length) planningNotes.push(`建議雙語搜尋詞：${triage.suggestedQueries.join(', ')}`);
        if (input.deepSearch) planningNotes.push('【請執行深度多來源重查：務必查閱官方文件正文與外部網頁】');

        const evidenceParts: string[] = [];
        let evidenceLen = 0;
        const appendEvidence = (chunk: string) => {
            if (!chunk.trim() || evidenceLen >= 10_000) return;
            const remaining = 10_000 - evidenceLen;
            const trimmed = chunk.slice(0, remaining);
            evidenceParts.push(trimmed);
            evidenceLen += trimmed.length + 2;
        };

        let userPrompt = input.question;
        if (input.attachments) {
            const attCtx = attachmentAgentContext(input.attachments);
            if (attCtx) {
                userPrompt += `\n\n${attCtx}`;
                appendEvidence(attCtx.slice(0, 3000));
            }
        }
        if (planningNotes.length) {
            userPrompt += `\n\n---\n（系統檢索規劃提示）\n${planningNotes.join('\n')}`;
        }

        const imageItems = (input.attachments?.items ?? []).filter((i) => i.kind === 'image' && i.imageDataUrl);
        let hasImages = imageItems.length > 0;
        if (hasImages) {
            const content: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }];
            for (const img of imageItems) content.push({ type: 'image_url', image_url: { url: img.imageDataUrl } });
            messages.push({ role: 'user', content });
        } else {
            messages.push({ role: 'user', content: userPrompt });
        }

        const session = this.tools.newSession();
        const maxRounds = input.deepSearch ? this.config.deepSearchMaxRounds : this.config.maxToolRounds;
        const stageLabel = input.deepSearch ? 'agent_deep' : 'agent';
        const usageTotals: LlmUsageTotals = {
            calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, ocrPages: 0, costUsd: 0,
        };
        const addUsage = (u?: Partial<LlmUsageTotals>) => {
            if (!u) return;
            usageTotals.calls += u.calls ?? 0;
            usageTotals.promptTokens += u.promptTokens ?? 0;
            usageTotals.completionTokens += u.completionTokens ?? 0;
            usageTotals.totalTokens += u.totalTokens ?? 0;
            usageTotals.reasoningTokens += u.reasoningTokens ?? 0;
            usageTotals.cachedTokens += u.cachedTokens ?? 0;
            usageTotals.costUsd += u.costUsd ?? 0;
        };

        let finalText = '';
        for (let roundIdx = 0; roundIdx < maxRounds; roundIdx++) {
            const isLastRound = roundIdx === maxRounds - 1;
            if (isLastRound) {
                messages.push({
                    role: 'system',
                    content: detailsMode === 'on_demand'
                        ? '工具呼叫輪數已達上限，請立刻根據以上查證資料，嚴格依照「*結論：*（1～2 句）＋空行＋`*重點：*`＋換行的精簡條列（每點 1 行，不含詳細步驟與長篇說明）」輸出台灣繁體中文摘要，並標註出處層級。必須實際換行，不要把 `*重點：*` 與條列項目擠在同一行，也不要加上「完整內容請點下方查看詳細資訊」。'
                        : '工具呼叫輪數已達上限，請立刻根據以上實際查證到的所有資料，用台灣繁體中文與 Slack mrkdwn 產出完整、結構清楚的最終回答，並標註出處層級。',
                });
            }
            // Keep tools in the schema on the final round and set tool_choice='none' so the prefix cache stays valid.
            const reqBody: Record<string, unknown> = {
                model: this.config.llmMainModel,
                messages,
                temperature: 0.2,
                max_tokens: detailsMode === 'on_demand' ? 1100 : 2600,
                tools: TOOL_SCHEMAS,
                tool_choice: isLastRound ? 'none' : 'auto',
                ...(this.config.agentReasoningEffort ? { reasoning_effort: this.config.agentReasoningEffort } : {}),
            };

            let callStage = stageLabel;
            let resp: ChatCompletionResponse;
            try {
                const out = await this.callChatCompletion(reqBody, callStage, input.channelId, input.threadTs);
                resp = out.data;
                addUsage(out.usage);
            } catch (err) {
                if (roundIdx === 0 && hasImages && input.attachments) {
                    console.warn('Multimodal Round-0 failed; falling back to MinerU OCR:', err);
                    const fallbackPrompt = await this.fallbackImagesToOcrText(userPrompt, input.attachments);
                    messages[messages.length - 1] = { role: 'user', content: fallbackPrompt };
                    hasImages = false;
                    callStage = 'agent_ocr_fallback';
                    try {
                        const out = await this.callChatCompletion(reqBody, callStage, input.channelId, input.threadTs);
                        resp = out.data;
                        addUsage(out.usage);
                    } catch (retryErr) {
                        console.error('mention-qa LLM OCR-fallback request failed:', retryErr);
                        const msg = '抱歉，查詢過程中 AI 模型暫時無回應。請點擊「擴大搜尋」重試，或通知負責成員協助。';
                        return { tier: 'search', answerText: msg, summaryText: msg, detailsText: '', citations: [...session.citationsByUrl.values()], toolsUsed: session.toolsUsed, shouldAutoEscalate: false, escalationReason: '', triage, usage: usageTotals.calls ? usageTotals : undefined, canExpandDetails: false };
                    }
                } else {
                    console.error('mention-qa LLM request failed:', err);
                    const msg = '抱歉，查詢過程中 AI 模型暫時無回應。請點擊「擴大搜尋」重試，或通知負責成員協助。';
                    return { tier: 'search', answerText: msg, summaryText: msg, detailsText: '', citations: [...session.citationsByUrl.values()], toolsUsed: session.toolsUsed, shouldAutoEscalate: false, escalationReason: '', triage, usage: usageTotals.calls ? usageTotals : undefined, canExpandDetails: false };
                }
            }

            const msg = resp.choices?.[0]?.message;
            const toolCalls = msg?.tool_calls ?? [];
            if (toolCalls.length && !isLastRound) {
                messages.push({ role: 'assistant', content: msg?.content ?? '', tool_calls: toolCalls });
                const outputs = await session.executeBatch(toolCalls);
                for (const o of outputs) {
                    const clipped = o.output.length > 4200 ? o.output.slice(0, 4200) : o.output;
                    appendEvidence(`[${o.name}]\n${o.output.slice(0, 2500)}`);
                    messages.push({
                        role: 'tool',
                        tool_call_id: o.id,
                        name: o.name,
                        content: clipped,
                    });
                }
                continue;
            }

            finalText = sanitizeModelOutput((msg?.content ?? '').trim());
            break;
        }

        if (!finalText) {
            finalText = '我已嘗試檢索相關來源，但暫時沒能產生完整回答。建議點擊「擴大搜尋」或通知負責成員協助確認。';
        }
        const cleanedFinal = stripDuplicateDetailsHint(finalText);
        const citations = session.selectCitations(cleanedFinal, 10);
        const { summary, details } = splitSummaryAndDetails(cleanedFinal, 550, detailsMode !== 'on_demand');
        const evidenceContext = evidenceParts.join('\n\n').slice(0, 10_000);
        return {
            tier: 'search',
            answerText: summary || cleanedFinal,
            summaryText: summary || cleanedFinal,
            detailsText: details,
            citations,
            toolsUsed: session.toolsUsed,
            shouldAutoEscalate: false,
            escalationReason: '',
            triage,
            usage: usageTotals.calls ? usageTotals : undefined,
            evidenceContext,
            canExpandDetails: true,
        };
    }

    async generateDetails(input: {
        question: string;
        summaryText: string;
        evidenceContext: string;
        citations: Citation[];
        channelId?: string;
        threadTs?: string;
    }): Promise<string> {
        const citeLines = input.citations.length
            ? input.citations.map((c) => `- [${c.sourceType}] ${c.title}: ${c.url}`).join('\n')
            : '（無外部連結引用）';
        const userParts = [
            `原始問題：\n${input.question || '（未記錄）'}`,
            `已回覆的重點摘要：\n${input.summaryText || '（無）'}`,
            input.evidenceContext.trim() ? `檢索證據節錄：\n${input.evidenceContext.slice(0, 10_000)}` : '',
            `已驗證的參考連結（僅可引用以下網址）：\n${citeLines}`,
        ].filter(Boolean);

        const systemPrompt = buildDetailsSystemPrompt();
        const userContent = userParts.join('\n\n');
        const reasoningParam = this.config.detailsReasoningEffort
            ? { reasoning_effort: this.config.detailsReasoningEffort }
            : {};

        const { data: resp } = await this.callChatCompletion(
            {
                model: this.config.llmMainModel,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userContent },
                ],
                temperature: 0.2,
                max_tokens: 3500,
                ...reasoningParam,
            },
            'details',
            input.channelId,
            input.threadTs,
        );
        const firstChoice = resp.choices?.[0];
        let text = sanitizeModelOutput((firstChoice?.message?.content ?? '').trim());
        if (text && firstChoice?.finish_reason === 'length') {
            let truncated = true;
            try {
                const { data: contResp } = await this.callChatCompletion(
                    {
                        model: this.config.llmMainModel,
                        messages: [
                            { role: 'system', content: systemPrompt },
                            { role: 'user', content: userContent },
                            { role: 'assistant', content: text },
                            { role: 'user', content: '上一則輸出因長度上限被截斷，請從斷點處無縫接著寫完剩餘內容（不要重複已寫過的部分），並在結尾收尾完整。' },
                        ],
                        temperature: 0.2,
                        max_tokens: 1500,
                        ...reasoningParam,
                    },
                    'details_continue',
                    input.channelId,
                    input.threadTs,
                );
                const contChoice = contResp.choices?.[0];
                const contText = sanitizeModelOutput((contChoice?.message?.content ?? '').trim());
                if (contText) {
                    const joiner = text.endsWith('\n') || contText.startsWith('\n')
                        ? ''
                        : (/^(?:#|[-*•]|\d+\.)/.test(contText) ? '\n' : '');
                    text = `${text}${joiner}${contText}`.trim();
                    truncated = contChoice?.finish_reason === 'length';
                }
            } catch (err) {
                console.warn('mention-qa details continuation failed:', err);
            }
            if (truncated) {
                text += '\n\n_（內容較長已達單次輸出上限；若需針對特定步驟深入展開，請直接在討論串追問）_';
            }
        }
        return text;
    }
}
