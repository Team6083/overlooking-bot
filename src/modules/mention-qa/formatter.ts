import type { types } from '@slack/bolt';
import * as OpenCC from 'opencc-js';
import type { Citation } from './types';

type KnownBlock = types.KnownBlock;
type ActionsBlockElement = types.ActionsBlock['elements'][number];

const cnToTw = OpenCC.Converter({ from: 'cn', to: 'tw' });
const twToCn = OpenCC.Converter({ from: 'tw', to: 'cn' });

// Protect code blocks, inline code, URLs, and Slack tokens (<@U...>, <http...|...>, <!date...>)
const PROTECTED_RE =
    /(```[\s\S]*?```|`[^`\n]+`|<!(?:date|subteam|here|channel|everyone)[^>]*>|<@[A-Z0-9]+>|<#[A-Z0-9]+(?:\|[^>]*)?>|<https?:\/\/[^>]+>|https?:\/\/[^\s>)\]]+)/g;
const MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const MD_HEADING_RE = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$/gm;
const MD_BOLD_RE = /\*\*([^*\n]+?)\*\*/g;
const MD_DOUBLE_UNDER_RE = /__([^_\n]+?)__/g;
const DETAILS_DELIM_RE = /^[ \t]*(?:===|---)\s*DETAILS\s*(?:===|---)[ \t]*$/im;

const TEAM_SOURCE_TYPES = new Set(['team_wiki']);

const SLACK_BROADCAST_TOKEN_RE = /<!(?:channel|here|everyone)(?:\|[^>]*)?>/gi;
const SLACK_SPECIAL_TOKEN_RE = /<!(?:subteam\^[^>]+|date\^[^>]+|[a-z][^>]*)>/gi;
const SLACK_USER_TOKEN_RE = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g;

/** Strip Slack mention/broadcast/special tokens from model-generated output outside code spans. */
export function sanitizeModelOutput(text: string): string {
    if (!text) return '';
    const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
    return parts
        .map((part, idx) => {
            if (idx % 2 === 1) return part;
            return part
                .replace(SLACK_BROADCAST_TOKEN_RE, '')
                .replace(SLACK_SPECIAL_TOKEN_RE, '')
                .replace(SLACK_USER_TOKEN_RE, '')
                .replace(/[ \t]{2,}/g, ' ')
                .replace(/^[ \t]+$/gm, '');
        })
        .join('')
        .trim();
}

/** Same Taiwan Traditional Chinese engineering terms as the v3 specification. */
const RAW_TERMINOLOGY_FIXES: ReadonlyArray<readonly [string, string]> = [
    ['電蝦', '三用電表'],
    ['萬用表', '三用電表'],
    ['万用表', '三用電表'],
    ['打印機', '列印機'],
    ['打印机', '列印機'],
    ['印表機', '列印機'],
    ['打印頭', '列印頭'],
    ['打印板', '列印板'],
    ['打印床', '列印板'],
    ['打印件', '列印件'],
    ['打印', '列印'],
    ['粘嘴', '黏噴嘴'],
    ['黏嘴', '黏噴嘴'],
    ['耗材絲', '線材'],
    ['堵頭', '堵塞'],
    ['烘干', '烘乾'],
    ['干燥劑', '乾燥劑'],
    ['喷嘴', '噴嘴'],
    ['挤出', '擠出'],
    ['校准', '校正'],
    ['切片软件', '切片軟體'],
    ['不支持', '不支援'],
    ['支持', '支援'],
    ['网络', '網路'],
    ['網絡', '網路'],
    ['服务器', '伺服器'],
    ['服務器', '伺服器'],
    ['信息', '資訊'],
    ['默认', '預設'],
    ['默認', '預設'],
    ['设置', '設定'],
    ['設置', '設定'],
    ['软件', '軟體'],
    ['軟件', '軟體'],
    ['固件', '韌體'],
    ['主板', '主機板'],
    ['內存', '記憶體'],
    ['線程', '執行緒'],
    ['適配器', '轉接器'],
    ['激光', '雷射'],
    ['視頻', '影片'],
    ['树状支撑', '樹狀支撐'],
];

export const TERMINOLOGY_FIXES: ReadonlyArray<readonly [string, string]> =
    [...RAW_TERMINOLOGY_FIXES].sort((a, b) => b[0].length - a[0].length);

export function toSimplifiedCn(text: string): string {
    if (!text) return '';
    return twToCn(text);
}

/** Convert Simplified/Mainland phrasing to Traditional Chinese (Taiwan) while protecting code/URLs/tokens. */
export function toTraditionalTw(text: string): string {
    if (!text) return '';
    const parts = text.split(PROTECTED_RE);
    return parts
        .map((part, idx) => {
            if (idx % 2 === 1) return part;
            let conv = cnToTw(part);
            for (const [src, dst] of TERMINOLOGY_FIXES) {
                if (conv.includes(src)) conv = conv.split(src).join(dst);
            }
            return conv;
        })
        .join('');
}

const MD_HR_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm;
const CJK_OR_FW_RE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const SLACK_BOLD_SPAN_RE = /\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g;

/** Convert common Markdown formatting into Slack mrkdwn while protecting code spans. */
export function markdownToSlackMrkdwn(text: string): string {
    if (!text) return '';
    const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
    return parts
        .map((part, idx) => {
            if (idx % 2 === 1) return part;
            return part
                .replace(MD_HR_RE, '')
                .replace(MD_LINK_RE, '<$2|$1>')
                .replace(MD_HEADING_RE, (_m, heading: string) => `*${heading.replace(/^[*\s]+|[*\s]+$/g, '')}*`)
                .replace(MD_BOLD_RE, '*$1*')
                .replace(MD_DOUBLE_UNDER_RE, '*$1*')
                .replace(
                    /([^\n])[ \t]+(\*(?:重點(?:整理)?|結論(?:\s*[0-9一二三四五六七八九十]+)?|現在立刻做|注意事項|小提醒|延伸建議|參考連結)(?:[：:])?\*(?:[：:])?)/g,
                    '$1\n\n$2',
                )
                .replace(
                    /([。！？；）」>：]|[：:]\*)[ \t]+(?:[-•])[ \t]+(?=\*|[\u4e00-\u9fffA-Za-z0-9`「『（【<])/g,
                    '$1\n• ',
                )
                .replace(
                    /([。！？；）」>：]|\*)[ \t]+((?:[1-9]|1\d|20)\.[ \t]+)(?=\*|[\u4e00-\u9fff])/g,
                    '$1\n$2',
                )
                .replace(/^([ \t]*)-[ \t]+/gm, '$1• ')
                .replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*[ \t]*：[ \t]*/g, (_m, inner: string) => {
                    const trimmed = inner.replace(/：+$/, '');
                    return `*${trimmed}：* `;
                })
                .replace(SLACK_BOLD_SPAN_RE, (match, _inner: string, offset: number, str: string) => {
                    const prev = offset > 0 ? str[offset - 1] : '';
                    const next = offset + match.length < str.length ? str[offset + match.length] : '';
                    const padBefore = prev && CJK_OR_FW_RE.test(prev) ? ' ' : '';
                    const padAfter = next && CJK_OR_FW_RE.test(next) ? ' ' : '';
                    return `${padBefore}${match}${padAfter}`;
                })
                .replace(/[ \t]+$/gm, '')
                .replace(/\n{3,}/g, '\n\n');
        })
        .join('')
        .trim();
}

export function normalizeForSlack(text: string): string {
    return toTraditionalTw(markdownToSlackMrkdwn(text));
}

const DUPLICATE_DETAILS_HINT_RE = /[ \t]*_?（完整內容請點下方「[^」]*查看詳細資訊」[^）]*）_?[ \t]*/g;

/** Remove echoed "click 查看詳細資訊" footer hints (standalone or inline) so they don't duplicate the Block Kit context footer. */
export function stripDuplicateDetailsHint(text: string): string {
    return (text || '')
        .replace(DUPLICATE_DETAILS_HINT_RE, '')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function splitSummaryAndDetails(
    text: string,
    fallbackMaxSummary = 550,
    useFallbackSplit = true,
): { summary: string; details: string } {
    const cleaned = (text || '').trim();
    if (!cleaned) return { summary: '', details: '' };

    const m = DETAILS_DELIM_RE.exec(cleaned);
    if (m) {
        const summary = cleaned.slice(0, m.index).trim();
        const details = cleaned.slice(m.index + m[0].length).trim();
        if (summary) return { summary, details };
        return details
            ? { summary: details.slice(0, fallbackMaxSummary).trim(), details }
            : { summary: '', details: '' };
    }

    if (!useFallbackSplit || cleaned.length <= fallbackMaxSummary) {
        return { summary: cleaned, details: '' };
    }

    let cut = cleaned.lastIndexOf('\n\n', fallbackMaxSummary);
    if (cut < Math.floor(fallbackMaxSummary / 3)) cut = cleaned.lastIndexOf('\n', fallbackMaxSummary);
    if (cut < Math.floor(fallbackMaxSummary / 3)) {
        const pos = cleaned.lastIndexOf('。', fallbackMaxSummary);
        if (pos >= Math.floor(fallbackMaxSummary / 3)) cut = pos + 1;
    }
    if (cut <= 0) cut = fallbackMaxSummary;

    const summary = cleaned.slice(0, cut).trim();
    return {
        summary: `${summary}\n_（完整內容請點下方「📖 查看詳細資訊」）_`,
        details: cleaned,
    };
}

export function splitSlackSections(text: string, maxLen = 2800): string[] {
    const cleaned = text.trim();
    if (!cleaned) return ['（沒有可顯示的內容）'];
    if (cleaned.length <= maxLen) return [cleaned];

    const chunks: string[] = [];
    let remaining = cleaned;
    while (remaining) {
        if (remaining.length <= maxLen) {
            chunks.push(remaining.trim());
            break;
        }
        let cut = remaining.lastIndexOf('\n\n', maxLen);
        if (cut < Math.floor(maxLen / 3)) cut = remaining.lastIndexOf('\n', maxLen);
        if (cut < Math.floor(maxLen / 3)) {
            for (const sep of ['。', '；', '. ', ' ']) {
                const pos = remaining.lastIndexOf(sep, maxLen);
                if (pos >= Math.floor(maxLen / 3)) {
                    cut = pos + sep.length;
                    break;
                }
            }
        }
        if (cut <= 0) cut = maxLen;
        const chunk = remaining.slice(0, cut).trim();
        if (chunk) chunks.push(chunk);
        remaining = remaining.slice(cut).trim();
    }
    return chunks;
}

function formatCitationLabel(c: Citation): string {
    let title = toTraditionalTw(c.title.trim()).replace(/\|/g, '／').replace(/[<>]/g, '');
    if (title.length > 48) title = `${title.slice(0, 47)}…`;
    return `<${c.url}|${title}>`;
}

function buildCitationContextText(citations: Citation[], tier: string): string {
    const teamCites: string[] = [];
    const extCites: string[] = [];
    const seen = new Set<string>();
    for (const c of citations) {
        if (!c.url || seen.has(c.url)) continue;
        seen.add(c.url);
        const formatted = formatCitationLabel(c);
        if (TEAM_SOURCE_TYPES.has(c.sourceType)) teamCites.push(formatted);
        else extCites.push(formatted);
    }

    const lines: string[] = [];
    if (teamCites.length) lines.push(`:books: *團隊資料：* ${teamCites.slice(0, 6).join(' · ')}`);
    if (extCites.length) lines.push(`:globe_with_meridians: *官方／外部資料：* ${extCites.slice(0, 6).join(' · ')}`);
    if (tier === 'escalate_realtime') {
        lines.push(':robot_face: 此問題涉及團隊即時狀態／審批，已先附上相關 SOP 並通知本人；若想再讓 AI 追查，可直接 `@` 我或點擊下方按鈕。');
    } else if (tier === 'details') {
        if (!lines.length) lines.push(':book: 以上為詳細說明與排查步驟');
    } else if (!teamCites.length && !extCites.length) {
        lines.push(':information_source: 此回覆為 AI 通用建議（未直接命中團隊知識庫或官方文章），若需確認內部做法請點擊下方按鈕或擴大搜尋。');
    } else {
        lines.push(':robot_face: 先提供重點摘要，點擊「查看詳細資訊」可展開完整步驟與說明');
    }

    const out = lines.join('\n');
    return out.length > 2900 ? `${out.slice(0, 2890)}…` : out;
}

export function buildReplyBlocks(input: {
    answerText: string;
    citations: Citation[];
    channelId: string;
    threadTs: string;
    targetUserIds?: string[];
    tier?: string;
    isDirectBotMention?: boolean;
    escalatedNote?: string;
    hasDetails?: boolean;
}): KnownBlock[] {
    const normalized = normalizeForSlack(stripDuplicateDetailsHint(input.answerText));
    const logicalParts = normalized
        .split(/\n{2,}(?=\*(?:重點|結論|現在立刻做|注意事項|小提醒))/)
        .map((p) => p.trim())
        .filter(Boolean);
    const chunks = logicalParts.flatMap((part) => splitSlackSections(part, 2800));
    const blocks: KnownBlock[] = chunks.slice(0, 40).map((chunk) => ({
        type: 'section',
        text: { type: 'mrkdwn', text: chunk },
    }));

    blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: buildCitationContextText(input.citations, input.tier ?? 'search') }],
    });

    if (input.escalatedNote) {
        blocks.push({
            type: 'context',
            elements: [{ type: 'mrkdwn', text: input.escalatedNote }],
        });
    }

    const elements: ActionsBlockElement[] = [];
    const actionVal = `${input.channelId}|${input.threadTs}`;
    if (input.hasDetails) {
        elements.push({
            type: 'button',
            action_id: 'mention_qa_show_details',
            style: 'primary',
            text: { type: 'plain_text', text: '📖 查看詳細資訊', emoji: true },
            value: actionVal,
        });
    }
    const hasTargets = Boolean(input.targetUserIds?.length) && !input.isDirectBotMention;
    if (hasTargets && !input.escalatedNote && input.tier !== 'escalate_realtime') {
        elements.push({
            type: 'button',
            action_id: 'mention_qa_escalate',
            text: { type: 'plain_text', text: '🙋 沒解決，通知本人', emoji: true },
            value: actionVal,
        });
    }
    elements.push({
        type: 'button',
        action_id: 'mention_qa_deep_search',
        text: { type: 'plain_text', text: '🔍 擴大搜尋', emoji: true },
        value: actionVal,
    });

    if (elements.length) blocks.push({ type: 'actions', elements });
    return blocks;
}

export function buildDetailsBlocks(detailsText: string, citations: Citation[]): KnownBlock[] {
    const normalized = normalizeForSlack(detailsText);
    const full = normalized.startsWith('*📖') ? normalized : `*📖 詳細資訊*\n\n${normalized}`;
    const blocks: KnownBlock[] = splitSlackSections(full, 2800).slice(0, 40).map((chunk) => ({
        type: 'section',
        text: { type: 'mrkdwn', text: chunk },
    }));
    const ctx = buildCitationContextText(citations, 'details');
    if (ctx) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ctx }] });
    return blocks;
}

function mutateActionBlock(blocks: KnownBlock[], removeActionId: string, note: string): KnownBlock[] {
    const out: KnownBlock[] = [];
    for (const b of blocks) {
        if (b.type === 'actions') {
            const kept = b.elements.filter((el) => !('action_id' in el && el.action_id === removeActionId));
            out.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] });
            if (kept.length) out.push({ type: 'actions', elements: kept });
        } else {
            out.push(b);
        }
    }
    return out;
}

export function markBlocksEscalated(
    blocks: KnownBlock[],
    targetUserIds: string[],
    actorUserId: string,
    reason = '轉交',
): KnownBlock[] {
    const nowSec = Math.floor(Date.now() / 1000);
    const targetsStr = targetUserIds.map((uid) => `<@${uid}>`).join(' ');
    const note = `:white_check_mark: 已於 <!date^${nowSec}^{date_short_pretty} {time}|now> 通知 ${targetsStr}（由 <@${actorUserId}> ${reason}）`;
    return mutateActionBlock(blocks, 'mention_qa_escalate', note);
}

export function markBlocksDetailsExpanded(blocks: KnownBlock[], actorUserId: string): KnownBlock[] {
    return mutateActionBlock(blocks, 'mention_qa_show_details', `:book: 詳細資訊已展開於下方（由 <@${actorUserId}> 點擊）`);
}
