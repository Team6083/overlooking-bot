import type { MentionQaConfig } from '../../config';
import {
    decodeHtmlEntities,
    extractFocusedExcerpt,
    htmlFragmentToMarkdown,
    readFetchBodyWithLimit,
    safeFetchPublicUrl,
} from './html';
import { toSimplifiedCn } from './formatter';
import type { MentionQaStore } from './store';
import type { Citation, OpenAiToolCall, OpenAiToolSchema, ToolResult } from './types';

const USER_AGENT = 'Mozilla/5.0 (compatible; OverlookingBot/3.0; +https://wiki.cmsrobotics.org)';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_LINK_RE = /\[([^\]]+)\]\((\/[A-Za-z0-9_./-]+)\)/g;
const TEMPLATE_CONTENTS_RE = /<template[^>]*slot="contents"[^>]*>([\s\S]*?)<\/template>/i;
const SPHINX_PREFIX_RE = /^Search\.setIndex\(|\)\s*;?\s*$/g;
const SITEMAP_LOC_RE = /<loc>([^<]+)<\/loc>/g;
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;

const WPILIB_BASE = 'https://docs.wpilib.org/en/stable';
const CTRE_BASE = 'https://v6.docs.ctr-electronics.com/en/stable';
const REV_SITEMAP = 'https://docs.revrobotics.com/sitemap.xml';
const CHIEF_DELPHI_BASE = 'https://www.chiefdelphi.com';
const ALLOWED_OFFICIAL_HOSTS = new Set([
    'wiki.bambulab.com',
    'docs.wpilib.org',
    'v6.docs.ctr-electronics.com',
    'docs.revrobotics.com',
    'www.chiefdelphi.com',
    'chiefdelphi.com',
]);
const STACKEXCHANGE_SITES: Record<string, string> = {
    '3d_printing': '3dprinting',
    electronics: 'electronics',
    robotics: 'robotics',
    programming: 'stackoverflow',
};

const BAMBU_TERM_MAP: ReadonlyArray<readonly [string, string]> = [
    ['黏噴嘴', '粘嘴'],
    ['粘噴嘴', '粘嘴'],
    ['黏嘴', '粘嘴'],
    ['列印機', '打印机'],
    ['列印板', '打印板'],
    ['列印', '打印'],
    ['熱端裹頭', '热端裹头'],
    ['烘乾', '烘干'],
    ['層高', '层高'],
    ['支撐', '支撑'],
    ['調平', '调平'],
    ['錯誤代碼', '错误代码'],
    ['離線', '离线'],
    ['進料', '进料'],
];

const WIKI_PAGE_TTL_SEC = 1800;
const GLOSSARY_TTL_SEC = 21_600;
const OFFICIAL_DOC_TTL_SEC = 86_400;
const WEB_PAGE_TTL_SEC = 3600;
const MAX_FETCH_BYTES = 1_000_000;

export const TOOL_SCHEMAS: OpenAiToolSchema[] = [
    {
        type: 'function',
        function: {
            name: 'search_team_wiki',
            description: '搜尋 CMS Robotics 團隊內部 Wiki（https://wiki.cmsrobotics.org/），涵蓋團隊規範、設備 SOP、加工流程、Wi-Fi、FRC 知識庫等。會自動展開詞彙表別名。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: '搜尋關鍵字（可為中文或英文）' },
                    limit: { type: 'integer', description: '最多回傳筆數（預設 8）' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_team_wiki_page',
            description: '讀取 CMS Robotics 團隊 Wiki 單頁完整 Markdown 內容與內部交叉連結。取得精確規則、參數或步驟時務必呼叫。',
            parameters: {
                type: 'object',
                properties: {
                    page_id_or_path: { type: 'string', description: '頁面 UUID 或路徑' },
                    focus_keywords: { type: 'string', description: '選填：聚焦擷取相關段落的關鍵字' },
                },
                required: ['page_id_or_path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'lookup_team_glossary',
            description: '查詢 CMS Robotics 團隊詞彙表中的專有名詞縮寫與定義。',
            parameters: {
                type: 'object',
                properties: {
                    term: { type: 'string', description: '要查詢的名詞或縮寫' },
                },
                required: ['term'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'search_bambu_wiki',
            description: '即時搜尋 Bambu Lab 官方 Wiki（https://wiki.bambulab.com/zh/home 與英文版）。涵蓋 A1 / A1 mini / AMS lite、Bambu Studio、耗材參數、黏噴嘴、流量比例（Flow Ratio）、錯誤代碼（HMS）、堵塞與故障排除。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: '搜尋關鍵字（中文或英文）' },
                    locale: { type: 'string', enum: ['auto', 'zh', 'en'], description: '語系（預設 auto）' },
                    limit: { type: 'integer', description: '最多回傳筆數（預設 8）' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_bambu_wiki_page',
            description: '讀取 Bambu Lab 官方 Wiki 指定頁面正文（包含表格、數值範圍、建議參數與處理步驟）。',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Wiki 路徑或完整 URL' },
                    locale: { type: 'string', enum: ['zh', 'en'], description: '頁面語系（預設 zh）' },
                    focus_keywords: { type: 'string', description: '選填：聚焦擷取相關段落的關鍵字' },
                },
                required: ['path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'search_frc_docs',
            description: '搜尋 FRC 官方技術文件與社群（WPILib、CTRE Phoenix 6、REV Robotics、Chief Delphi）。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: '建議使用英文技術關鍵字' },
                    source: { type: 'string', enum: ['all', 'wpilib', 'ctre', 'rev', 'chief_delphi'] },
                    limit: { type: 'integer' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_official_doc',
            description: '讀取官方文件網址正文（支援 WPILib、CTRE Phoenix 6、REV Docs、Bambu Wiki、Chief Delphi 討論串）。',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: '官方文件完整 URL' },
                    focus_keywords: { type: 'string' },
                },
                required: ['url'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'search_web',
            description: '搜尋開放網路（Bing RSS、Wikipedia、StackExchange）。',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    category: { type: 'string', enum: ['general', '3d_printing', 'electronics', 'robotics', 'programming'] },
                    limit: { type: 'integer' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'fetch_webpage',
            description: '安全讀取公開 HTTP/HTTPS 網頁正文內容（具 SSRF 防護）。',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string' },
                    focus_keywords: { type: 'string' },
                },
                required: ['url'],
            },
        },
    },
];

const READ_TOOLS = new Set([
    'read_team_wiki_page',
    'read_bambu_wiki_page',
    'read_official_doc',
    'fetch_webpage',
]);

const SEARCH_FETCHABLE_TOOLS = new Set([
    'search_web',
    'search_frc_docs',
    'search_bambu_wiki',
]);

function normalizeBambuQuery(query: string): string {
    let q = query.trim();
    for (const [src, dst] of BAMBU_TERM_MAP) {
        q = q.split(src).join(dst);
    }
    return toSimplifiedCn(q);
}

export interface SphinxIndex {
    docnames?: string[];
    titles?: string[];
    terms?: Record<string, number | number[]>;
    titleterms?: Record<string, number | number[]>;
}

export function parseSphinxIndex(rawText: string): SphinxIndex {
    const stripped = rawText.trim().replace(SPHINX_PREFIX_RE, '');
    return JSON.parse(stripped) as SphinxIndex;
}

function scoreSphinxIndex(index: SphinxIndex, query: string, limit = 6): Array<{ docname: string; title: string }> {
    const docnames = index.docnames ?? [];
    const titles = index.titles ?? [];
    const termsMap = index.terms ?? {};
    const titleTermsMap = index.titleterms ?? {};
    const tokens = (query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length >= 2);
    if (!tokens.length) return [];

    const scores = new Map<number, number>();
    const add = (entry: number | number[] | undefined, weight: number) => {
        if (typeof entry === 'number') scores.set(entry, (scores.get(entry) ?? 0) + weight);
        else if (Array.isArray(entry)) {
            for (const idx of entry) {
                if (typeof idx === 'number') scores.set(idx, (scores.get(idx) ?? 0) + weight);
            }
        }
    };

    for (const tok of tokens) {
        add(titleTermsMap[tok], 6);
        add(termsMap[tok], 1.5);
        if (tok.length >= 4) {
            for (const [k, v] of Object.entries(titleTermsMap)) {
                if (k.length >= 4 && (k.startsWith(tok) || tok.startsWith(k))) add(v, 2);
            }
        }
    }

    titles.forEach((title, idx) => {
        const tLow = String(title).toLowerCase();
        const dLow = String(docnames[idx] ?? '').toLowerCase();
        let boost = 0;
        for (const tok of tokens) {
            if (tLow.includes(tok)) boost += 4;
            if (dLow.includes(tok)) boost += 1.5;
        }
        if (boost > 0) scores.set(idx, (scores.get(idx) ?? 0) + boost);
    });

    return [...scores.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .filter(([idx]) => idx >= 0 && idx < docnames.length)
        .map(([idx]) => ({ docname: String(docnames[idx]), title: String(titles[idx] ?? docnames[idx]) }));
}

function mainHtmlSection(html: string): string {
    const match = /<(?:article|main)[^>]*>([\s\S]*?)<\/(?:article|main)>/i.exec(html);
    if (match) return match[1];
    const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    return body ? body[1] : html;
}

function extractTitle(html: string, fallback: string): string {
    const m = TITLE_RE.exec(html);
    return m ? decodeHtmlEntities(m[1]).split('|')[0].trim() || fallback : fallback;
}

interface GlossaryEntry {
    term?: string;
    expansion?: string;
    aliases?: string[];
    category?: string;
}

export class MentionQaTools {
    private siteId: string;
    private siteIdResolved = false;
    private wikiHost: string;
    private fetchFn: typeof fetch;
    private safeFetchFn: typeof safeFetchPublicUrl;

    constructor(
        private config: MentionQaConfig,
        private store: MentionQaStore,
        fetchImpl?: typeof fetch,
        safeFetchImpl?: typeof safeFetchPublicUrl,
    ) {
        this.siteId = config.wikiSiteId;
        this.wikiHost = new URL(config.wikiUrl).hostname;
        this.fetchFn = fetchImpl ?? globalThis.fetch;
        this.safeFetchFn = safeFetchImpl ?? safeFetchPublicUrl;
    }

    private wikiAuthHeaders(): Record<string, string> {
        return this.config.wikiToken ? { Authorization: `Bearer ${this.config.wikiToken}` } : {};
    }

    async resolveSiteId(): Promise<string> {
        if (this.siteIdResolved && this.siteId) return this.siteId;
        try {
            // Wiki.js PAT gets 403 on /_api/sites; resolve unauthenticated.
            const resp = await this.fetchFn(
                `${this.config.wikiUrl}/_api/sites/${encodeURIComponent(this.wikiHost)}`,
                { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) },
            );
            if (resp.ok) {
                const data = (await resp.json()) as { id?: string; data?: { id?: string } };
                const sid = data.id ?? data.data?.id;
                if (sid) this.siteId = String(sid);
            }
        } catch (err) {
            console.warn('CMS Wiki siteId lookup failed; using configured fallback:', err);
        }
        this.siteIdResolved = true;
        return this.siteId;
    }

    async loadGlossary(forceRefresh = false): Promise<GlossaryEntry[]> {
        if (!forceRefresh) {
            const cached = await this.store.getCachedDoc('cms_wiki_glossary', 'en');
            if (cached) {
                try {
                    return JSON.parse(cached.content) as GlossaryEntry[];
                } catch {
                    // ignore malformed cache
                }
            }
        }
        const siteId = await this.resolveSiteId();
        try {
            const resp = await this.fetchFn(
                `${this.config.wikiUrl}/_api/sites/${siteId}/glossary?locale=en`,
                { headers: this.wikiAuthHeaders(), signal: AbortSignal.timeout(8000) },
            );
            if (!resp.ok) return [];
            const payload = (await resp.json()) as GlossaryEntry[] | { items?: GlossaryEntry[] };
            const items = Array.isArray(payload) ? payload : (payload.items ?? []);
            await this.store.setCachedDoc({
                source: 'cms_wiki_glossary',
                docKey: 'en',
                title: 'CMS Wiki Glossary',
                url: `${this.config.wikiUrl}/`,
                content: JSON.stringify(items),
                ttlSeconds: GLOSSARY_TTL_SEC,
            });
            return items;
        } catch {
            return [];
        }
    }

    async syncCatalog(): Promise<
        | { ok: true; pageCount: number; truncated: boolean; glossaryCount: number; syncedAt: number }
        | { ok: false; error: string; syncedAt: number }
    > {
        const syncedAt = Math.floor(Date.now() / 1000);
        const siteId = await this.resolveSiteId();
        let pageCount = 0;
        let truncated = false;
        try {
            const resp = await this.fetchFn(
                `${this.config.wikiUrl}/_api/sites/${siteId}/tree/graph?locale=en`,
                { headers: this.wikiAuthHeaders(), signal: AbortSignal.timeout(12_000) },
            );
            if (!resp.ok) {
                const error = `HTTP ${resp.status}`;
                console.warn(`CMS Wiki catalog sync failed: ${error}`);
                return { ok: false, error, syncedAt };
            }
            const data = (await resp.json()) as { pages?: unknown[]; truncated?: boolean };
            pageCount = (data.pages ?? []).length;
            truncated = Boolean(data.truncated);
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            console.warn('CMS Wiki catalog sync failed:', err);
            return { ok: false, error, syncedAt };
        }
        await this.store.clearCacheSource('cms_wiki_page');
        const glossary = await this.loadGlossary(true);
        return {
            ok: true,
            pageCount,
            truncated,
            glossaryCount: glossary.length,
            syncedAt,
        };
    }

    private async expandQueryWithGlossary(query: string): Promise<string[]> {
        const queries = [query.trim()];
        const glossary = await this.loadGlossary();
        const qLow = query.toLowerCase();
        for (const entry of glossary) {
            const names = [entry.term, entry.expansion, ...(entry.aliases ?? [])]
                .map((x) => String(x ?? '').trim())
                .filter(Boolean);
            if (names.some((n) => n.length >= 2 && qLow.includes(n.toLowerCase()))) {
                for (const cand of names) {
                    if (!qLow.includes(cand.toLowerCase()) && !queries.includes(cand)) {
                        queries.push(cand);
                        if (queries.length >= 3) return queries;
                    }
                }
            }
        }
        return queries;
    }

    private async searchCmsRaw(query: string): Promise<Array<Record<string, unknown>>> {
        const siteId = await this.resolveSiteId();
        const url = `${this.config.wikiUrl}/_api/sites/${siteId}/pages/search?q=${encodeURIComponent(query)}`;
        const resp = await this.fetchFn(url, { headers: this.wikiAuthHeaders(), signal: AbortSignal.timeout(10_000) });
        if (!resp.ok) return [];
        const data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
        return data.results ?? [];
    }

    async searchTeamWiki(args: { query?: string; limit?: number }): Promise<ToolResult> {
        const query = String(args.query ?? '').trim();
        const limit = Number(args.limit ?? 8) || 8;
        if (!query) return { content: '查詢字串不可為空。' };

        const expanded = await this.expandQueryWithGlossary(query);
        const matchesQuery = (item: Record<string, unknown>, qText: string) => {
            if (Number(item.relevancy ?? 0) > 0) return true;
            const hay = ['title', 'description', 'path', 'tags'].map((k) => String(item[k] ?? '')).join(' ').toLowerCase();
            const tokens: string[] = [...(qText.toLowerCase().match(/[a-z0-9_.-]{2,}/g) ?? [])];
            for (const m of qText.matchAll(/[\u4e00-\u9fff]+/g)) {
                const run = m[0];
                if (run.length >= 2) {
                    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
                } else {
                    tokens.push(run);
                }
            }
            return tokens.some((tok) => hay.includes(tok));
        };

        const seen = new Set<string>();
        const merged: Array<Record<string, unknown>> = [];
        for (const q of expanded) {
            const hits = await this.searchCmsRaw(q).catch(() => []);
            for (const item of hits.filter((h) => matchesQuery(h, q))) {
                const pid = String(item.id ?? '');
                if (pid && !seen.has(pid)) {
                    seen.add(pid);
                    merged.push(item);
                }
                if (merged.length >= limit) break;
            }
            if (merged.length >= limit) break;
        }

        if (!merged.length) {
            return {
                content: `CMS Robotics Wiki（${this.config.wikiUrl}/）搜尋「${query}」沒有找到相關頁面。（已嘗試查詢詞：${expanded.join(', ')}）建議換用英文縮寫或改查官方文件。`,
            };
        }

        const lines = [`團隊 Wiki 搜尋結果（${this.config.wikiUrl}/，查詢：${query}）：`];
        const citations: Citation[] = [];
        merged.slice(0, limit).forEach((item, idx) => {
            const pid = String(item.id ?? '');
            const pagePath = String(item.path ?? '').replace(/^\/+/, '');
            const title = String(item.title ?? pagePath);
            const desc = String(item.description ?? '').trim();
            const url = `${this.config.wikiUrl}/${pagePath}`;
            lines.push(`${idx + 1}. [${title}](${url}) | page_id=\`${pid}\` | path=\`${pagePath}\`${desc ? `\n   摘要：${desc}` : ''}`);
            citations.push({ title, url, sourceType: 'team_wiki', snippet: desc.slice(0, 160) });
        });
        lines.push('\n提示：若需確切步驟或數據，請呼叫 `read_team_wiki_page` 讀取完整 Markdown 內文。');
        return { content: lines.join('\n'), citations };
    }

    async readTeamWikiPage(args: { page_id_or_path?: string; focus_keywords?: string }): Promise<ToolResult> {
        const target = String(args.page_id_or_path ?? '').trim().replace(/^\/+/, '');
        const focus = String(args.focus_keywords ?? '');
        if (!target) return { content: '請提供 page_id 或 path。' };

        let pageId = target;
        if (!UUID_RE.test(target)) {
            const seg = target.split('/').pop() ?? target;
            const hits = await this.searchCmsRaw(seg);
            const matched = hits.find((h) => String(h.path ?? '').replace(/^\/+/, '') === target) ?? hits[0];
            if (!matched) return { content: `在 CMS Robotics Wiki 找不到頁面：${target}` };
            pageId = String(matched.id ?? '');
        }

        const cached = await this.store.getCachedDoc('cms_wiki_page', pageId);
        if (cached) {
            const excerpt = extractFocusedExcerpt(cached.content, focus, 6000);
            return {
                content: `團隊 Wiki 頁面：${cached.title}\n網址：${cached.url}\n\n${excerpt}`,
                citations: [{ title: cached.title, url: cached.url, sourceType: 'team_wiki', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
            };
        }

        const siteId = await this.resolveSiteId();
        const resp = await this.fetchFn(
            `${this.config.wikiUrl}/_api/sites/${siteId}/pages/${pageId}?withContent=true`,
            { headers: this.wikiAuthHeaders(), signal: AbortSignal.timeout(12_000) },
        );
        if (!resp.ok) return { content: `讀取 CMS Robotics Wiki 頁面失敗（HTTP ${resp.status}）：${pageId}` };
        const data = (await resp.json()) as Record<string, unknown>;
        const pagePath = String(data.path ?? '').replace(/^\/+/, '');
        const title = String(data.title ?? pagePath ?? pageId);
        const pageUrl = `${this.config.wikiUrl}/${pagePath}`;
        let fullText = String(data.content ?? '').trim() || String(data.description ?? '（此頁面目前沒有內文）');

        const links: string[] = [];
        const seen = new Set<string>();
        for (const m of fullText.matchAll(INTERNAL_LINK_RE)) {
            const clean = m[2].replace(/^\/+/, '');
            if (!seen.has(clean)) {
                seen.add(clean);
                links.push(`- ${m[1]}: \`${clean}\` (${this.config.wikiUrl}/${clean})`);
            }
        }
        if (links.length) fullText += `\n\n---\n相關內部頁面連結：\n${links.slice(0, 12).join('\n')}`;

        await this.store.setCachedDoc({
            source: 'cms_wiki_page',
            docKey: pageId,
            title,
            url: pageUrl,
            content: fullText,
            ttlSeconds: WIKI_PAGE_TTL_SEC,
        });
        const excerpt = extractFocusedExcerpt(fullText, focus, 6000);
        return {
            content: `團隊 Wiki 頁面：${title}\n網址：${pageUrl}\n\n${excerpt}`,
            citations: [{ title, url: pageUrl, sourceType: 'team_wiki', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
        };
    }

    async lookupTeamGlossary(args: { term?: string }): Promise<ToolResult> {
        const term = String(args.term ?? '').trim();
        const glossary = await this.loadGlossary();
        if (!glossary.length) return { content: '目前無法讀取 CMS Robotics Wiki 詞彙表。' };
        const q = term.toLowerCase();
        const matches = glossary.filter((e) => {
            const hay = [e.term, e.expansion, ...(e.aliases ?? []), e.category].map((x) => String(x ?? '')).join(' ').toLowerCase();
            return hay.includes(q) || (e.term ? q.includes(e.term.toLowerCase()) : false);
        });
        if (!matches.length) return { content: `詞彙表中找不到與「${term}」相關的項目（共收錄 ${glossary.length} 筆）。` };
        const lines = [`CMS Robotics 詞彙表結果（查詢：${term}）：`];
        for (const e of matches.slice(0, 15)) {
            const parts = [`*${e.term ?? ''}*`];
            if (e.expansion) parts.push(`全稱：${e.expansion}`);
            if (e.aliases?.length) parts.push(`別名：${e.aliases.join(', ')}`);
            if (e.category) parts.push(`分類：${e.category}`);
            lines.push(`- ${parts.join('｜')}`);
        }
        return {
            content: lines.join('\n'),
            citations: [{ title: 'CMS Robotics Wiki 詞彙表', url: `${this.config.wikiUrl}/`, sourceType: 'team_wiki', snippet: term }],
        };
    }

    private async bambuGraphqlSearch(query: string, locale: string): Promise<Array<Record<string, unknown>>> {
        const resp = await this.fetchFn(`${this.config.bambuWikiUrl}/graphql`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
            body: JSON.stringify({
                query: 'query SearchPages($query: String!, $locale: String!) { pages { search(query: $query, locale: $locale) { results { id title description path locale } totalHits } } }',
                variables: { query, locale },
            }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) return [];
        const payload = (await resp.json()) as { data?: { pages?: { search?: { results?: Array<Record<string, unknown>> } } } };
        return payload.data?.pages?.search?.results ?? [];
    }

    async searchBambuWiki(args: { query?: string; locale?: string; limit?: number }): Promise<ToolResult> {
        const q = String(args.query ?? '').trim();
        const locale = String(args.locale ?? 'auto');
        const limit = Number(args.limit ?? 8) || 8;
        if (!q) return { content: '查詢字串不可為空。' };

        const zhQ = normalizeBambuQuery(q);
        const searches: Array<[string, string]> = [];
        if (locale === 'zh') searches.push([zhQ, 'zh']);
        else if (locale === 'en') searches.push([q, 'en']);
        else {
            searches.push([zhQ, 'zh']);
            if (/[A-Za-z0-9._-]{2,}/.test(q) || zhQ === q) searches.push([q, 'en']);
        }

        const seen = new Set<string>();
        const merged: Array<Record<string, unknown>> = [];
        for (const [sq, loc] of searches) {
            const hits = await this.bambuGraphqlSearch(sq, loc).catch(() => []);
            for (const item of hits) {
                const p = String(item.path ?? '').replace(/^\/+/, '');
                const l = String(item.locale ?? loc);
                const key = `${l}:${p}`;
                if (p && !seen.has(key)) {
                    seen.add(key);
                    merged.push({ ...item, locale: l, path: p });
                }
            }
        }
        if (locale === 'auto' && merged.length < 2 && searches.every(([, l]) => l !== 'en')) {
            const hits = await this.bambuGraphqlSearch(q, 'en').catch(() => []);
            for (const item of hits) {
                const p = String(item.path ?? '').replace(/^\/+/, '');
                const key = `en:${p}`;
                if (p && !seen.has(key)) {
                    seen.add(key);
                    merged.push({ ...item, locale: 'en', path: p });
                }
            }
        }

        if (!merged.length) {
            return { content: `Bambu Lab Wiki 搜尋「${q}」（zh 轉換：${zhQ}）沒有找到結果。建議改用簡中或英文術語重試。` };
        }

        const lines = [`Bambu Lab 官方 Wiki 搜尋結果（查詢：${q}）：`];
        const citations: Citation[] = [];
        merged.slice(0, limit).forEach((item, idx) => {
            const loc = String(item.locale);
            const p = String(item.path);
            const title = String(item.title ?? p);
            const desc = String(item.description ?? '').trim();
            const url = `${this.config.bambuWikiUrl}/${loc}/${p}`;
            lines.push(`${idx + 1}. [${title}](${url}) | locale=\`${loc}\` | path=\`${p}\`${desc ? `\n   摘要：${desc}` : ''}`);
            citations.push({ title: `Bambu Wiki: ${title}`, url, sourceType: 'official_doc', snippet: desc.slice(0, 160) });
        });
        lines.push('\n提示：涉及具體數值區間、錯誤代碼或操作步驟時，務必呼叫 `read_bambu_wiki_page` 讀取正文。');
        return { content: lines.join('\n'), citations };
    }

    async readBambuWikiPage(args: { path?: string; locale?: string; focus_keywords?: string }): Promise<ToolResult> {
        let cleanPath = String(args.path ?? '').trim();
        let locale = String(args.locale ?? 'zh');
        const focus = String(args.focus_keywords ?? '');
        if (cleanPath.startsWith('http')) {
            const parsed = new URL(cleanPath);
            const parts = parsed.pathname.replace(/^\/+/, '').split('/', 2);
            if (parts.length === 2 && (parts[0] === 'zh' || parts[0] === 'en')) {
                locale = parts[0];
                cleanPath = parsed.pathname.replace(/^\/+(?:zh|en)\//, '');
            } else {
                cleanPath = parsed.pathname.replace(/^\/+/, '');
            }
        }
        cleanPath = cleanPath.replace(/^\/+/, '');
        if (cleanPath.startsWith('zh/') || cleanPath.startsWith('en/')) {
            const slash = cleanPath.indexOf('/');
            locale = cleanPath.slice(0, slash);
            cleanPath = cleanPath.slice(slash + 1);
        }

        const cacheKey = `${locale}:${cleanPath}`;
        const url = `${this.config.bambuWikiUrl}/${locale}/${cleanPath}`;
        const cached = await this.store.getCachedDoc('bambu_wiki', cacheKey);
        if (cached) {
            const excerpt = extractFocusedExcerpt(cached.content, focus, 6000);
            return {
                content: `Bambu Lab Wiki 頁面：${cached.title}\n網址：${url}\n\n${excerpt}`,
                citations: [{ title: `Bambu Wiki: ${cached.title}`, url, sourceType: 'official_doc', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
            };
        }

        const resp = await this.fetchFn(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: AbortSignal.timeout(12_000) });
        if (!resp.ok) return { content: `讀取 Bambu Lab Wiki 頁面失敗（HTTP ${resp.status}）：${url}` };
        const rawHtml = await resp.text();
        const tmpl = TEMPLATE_CONTENTS_RE.exec(rawHtml);
        const markdown = htmlFragmentToMarkdown(tmpl ? tmpl[1] : mainHtmlSection(rawHtml));
        const title = extractTitle(rawHtml, cleanPath);

        await this.store.setCachedDoc({
            source: 'bambu_wiki',
            docKey: cacheKey,
            title,
            url,
            content: markdown,
            ttlSeconds: OFFICIAL_DOC_TTL_SEC,
        });
        const excerpt = extractFocusedExcerpt(markdown, focus, 6000);
        return {
            content: `Bambu Lab Wiki 頁面：${title}\n網址：${url}\n\n${excerpt}`,
            citations: [{ title: `Bambu Wiki: ${title}`, url, sourceType: 'official_doc', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
        };
    }

    private async loadSphinxIndex(source: string, indexUrl: string): Promise<SphinxIndex> {
        const cached = await this.store.getCachedDoc('sphinx_index', source);
        if (cached) {
            try {
                return JSON.parse(cached.content) as SphinxIndex;
            } catch (err) {
                console.warn(`mention-qa cached Sphinx index parse failed (${source}):`, err);
            }
        }
        const resp = await this.fetchFn(indexUrl, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15_000) });
        if (!resp.ok) {
            console.warn(`mention-qa Sphinx index fetch failed (${source}): HTTP ${resp.status}`);
            return {};
        }
        const rawText = await resp.text();
        let data: SphinxIndex;
        try {
            data = parseSphinxIndex(rawText);
        } catch (err) {
            console.warn(`mention-qa Sphinx index parse failed (${source}):`, err);
            return {};
        }
        await this.store.setCachedDoc({
            source: 'sphinx_index',
            docKey: source,
            title: `${source} search index`,
            url: indexUrl,
            content: JSON.stringify(data),
            ttlSeconds: OFFICIAL_DOC_TTL_SEC,
        });
        return data;
    }

    private async loadRevUrls(): Promise<string[]> {
        const cached = await this.store.getCachedDoc('rev_sitemap', 'urls');
        if (cached) {
            try {
                return JSON.parse(cached.content) as string[];
            } catch {
                // ignore
            }
        }
        const resp = await this.fetchFn(REV_SITEMAP, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(12_000) });
        if (!resp.ok) return [];
        const body = await resp.text();
        const urls: string[] = [];
        const children = [...body.matchAll(SITEMAP_LOC_RE)].map((m) => m[1]);
        for (const child of children.slice(0, 12)) {
            if (child.includes('sitemap')) {
                const sub = await this.fetchFn(child, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
                if (sub?.ok) {
                    const subText = await sub.text();
                    urls.push(...[...subText.matchAll(SITEMAP_LOC_RE)].map((m) => m[1]));
                }
            } else {
                urls.push(child);
            }
        }
        const unique = [...new Set(urls)];
        if (unique.length) {
            await this.store.setCachedDoc({
                source: 'rev_sitemap',
                docKey: 'urls',
                title: 'REV Robotics Docs Sitemap',
                url: REV_SITEMAP,
                content: JSON.stringify(unique),
                ttlSeconds: OFFICIAL_DOC_TTL_SEC,
            });
        }
        return unique;
    }

    async searchFrcDocs(args: { query?: string; source?: string; limit?: number }): Promise<ToolResult> {
        const q = String(args.query ?? '').trim();
        const src = String(args.source ?? 'all').toLowerCase();
        const limit = Number(args.limit ?? 8) || 8;
        if (!q) return { content: '查詢字串不可為空。' };

        const results: Array<{ label: string; title: string; url: string; snippet: string }> = [];
        if (src === 'all' || src === 'wpilib') {
            const idx = await this.loadSphinxIndex('wpilib', `${WPILIB_BASE}/searchindex.js`).catch((err) => {
                console.warn('mention-qa: failed to load wpilib Sphinx index:', err);
                return {};
            });
            for (const h of scoreSphinxIndex(idx, q, 4)) {
                results.push({ label: 'WPILib', title: h.title, url: `${WPILIB_BASE}/${h.docname}.html`, snippet: h.docname });
            }
        }
        if (src === 'all' || src === 'ctre') {
            const idx = await this.loadSphinxIndex('ctre', `${CTRE_BASE}/searchindex.js`).catch((err) => {
                console.warn('mention-qa: failed to load ctre Sphinx index:', err);
                return {};
            });
            for (const h of scoreSphinxIndex(idx, q, 4)) {
                results.push({ label: 'CTRE Phoenix 6', title: h.title, url: `${CTRE_BASE}/${h.docname}.html`, snippet: h.docname });
            }
        }
        if (src === 'all' || src === 'rev') {
            const urls = await this.loadRevUrls().catch(() => []);
            const tokens = (q.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2);
            const scored = urls
                .map((u) => ({ u, s: tokens.filter((t) => u.toLowerCase().includes(t)).length }))
                .filter((x) => x.s > 0)
                .sort((a, b) => b.s - a.s)
                .slice(0, 3);
            for (const { u } of scored) {
                const slug = (u.replace(/\/+$/, '').split('/').pop() ?? u).replace(/-/g, ' ');
                results.push({ label: 'REV Docs', title: slug, url: u, snippet: u.replace('https://docs.revrobotics.com/', '') });
            }
        }
        if (src === 'all' || src === 'chief_delphi' || src === 'cd') {
            const resp = await this.fetchFn(
                `${CHIEF_DELPHI_BASE}/search.json?q=${encodeURIComponent(q)}`,
                { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) },
            ).catch(() => null);
            if (resp?.ok) {
                const data = (await resp.json()) as { topics?: Array<{ id?: number; slug?: string; title?: string }> };
                for (const t of (data.topics ?? []).slice(0, 4)) {
                    const slug = t.slug || 'topic';
                    const title = t.title || slug;
                    results.push({
                        label: 'Chief Delphi',
                        title,
                        url: `${CHIEF_DELPHI_BASE}/t/${slug}/${t.id}`,
                        snippet: `topic_id=${t.id}`,
                    });
                }
            }
        }

        if (!results.length) {
            return { content: `FRC 官方文件（source=${src}）找不到「${q}」。建議改用英文關鍵字（例如 \`current limit\`、\`TalonFX\`、\`SparkMax\`、\`PID\`）。` };
        }
        const lines = [`FRC 官方文件與社群搜尋結果（查詢：${q}）：`];
        const citations: Citation[] = [];
        results.slice(0, limit).forEach((r, idx) => {
            lines.push(`${idx + 1}. [${r.label}] [${r.title}](${r.url}) (${r.snippet})`);
            citations.push({ title: `${r.label}: ${r.title}`, url: r.url, sourceType: 'official_doc', snippet: r.snippet.slice(0, 140) });
        });
        lines.push('\n提示：請呼叫 `read_official_doc` 讀取對應連結的完整說明或程式碼範例。');
        return { content: lines.join('\n'), citations };
    }

    async readOfficialDoc(args: { url?: string; focus_keywords?: string }): Promise<ToolResult> {
        const cleanUrl = String(args.url ?? '').trim();
        const focus = String(args.focus_keywords ?? '');
        let parsed: URL;
        try {
            parsed = new URL(cleanUrl);
        } catch {
            return { content: `無效的 URL：${cleanUrl}` };
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !ALLOWED_OFFICIAL_HOSTS.has(parsed.hostname)) {
            return { content: `不支援的官方文件網域：${parsed.hostname}。若是一般網頁請改用 \`fetch_webpage\`。` };
        }
        if (parsed.hostname === 'wiki.bambulab.com') {
            return this.readBambuWikiPage({ path: cleanUrl, focus_keywords: focus });
        }

        const cached = await this.store.getCachedDoc('official_doc', cleanUrl);
        if (cached) {
            const excerpt = extractFocusedExcerpt(cached.content, focus, 6000);
            return {
                content: `官方文件：${cached.title}\n網址：${cleanUrl}\n\n${excerpt}`,
                citations: [{ title: cached.title, url: cleanUrl, sourceType: 'official_doc', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
            };
        }

        if (parsed.hostname === 'www.chiefdelphi.com' || parsed.hostname === 'chiefdelphi.com') {
            const m = /\/t\/(?:[^/]+\/)?(\d+)/.exec(parsed.pathname);
            if (m) {
                const resp = await this.fetchFn(`${CHIEF_DELPHI_BASE}/t/${m[1]}.json`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10_000) });
                if (!resp.ok) return { content: `讀取 Chief Delphi 討論串失敗（HTTP ${resp.status}）。` };
                const data = (await resp.json()) as { title?: string; post_stream?: { posts?: Array<{ post_number?: number; username?: string; cooked?: string }> } };
                const title = data.title || `Chief Delphi #${m[1]}`;
                const parts = [`# ${title}`];
                for (const p of (data.post_stream?.posts ?? []).slice(0, 8)) {
                    parts.push(`\n### 回覆 #${p.post_number ?? ''} (@${p.username ?? 'user'})\n${htmlFragmentToMarkdown(p.cooked ?? '').slice(0, 1200)}`);
                }
                const content = parts.join('\n');
                await this.store.setCachedDoc({ source: 'official_doc', docKey: cleanUrl, title: `Chief Delphi: ${title}`, url: cleanUrl, content, ttlSeconds: OFFICIAL_DOC_TTL_SEC });
                const excerpt = extractFocusedExcerpt(content, focus, 6000);
                return {
                    content: `Chief Delphi 討論串：${title}\n網址：${cleanUrl}\n\n${excerpt}`,
                    citations: [{ title: `Chief Delphi: ${title}`, url: cleanUrl, sourceType: 'official_doc', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
                };
            }
        }

        let currentUrl = cleanUrl;
        let resp: Response | undefined;
        for (let hop = 0; hop <= 5; hop++) {
            const hopResp = await this.fetchFn(currentUrl, {
                headers: { 'User-Agent': USER_AGENT },
                redirect: 'manual',
                signal: AbortSignal.timeout(12_000),
            });
            if (hopResp.status >= 300 && hopResp.status < 400) {
                await hopResp.body?.cancel().catch(() => {});
                const loc = hopResp.headers.get('location')?.trim() ?? '';
                if (!loc || hop === 5) return { content: `讀取官方文件失敗（重導向無效或超過上限）：${cleanUrl}` };
                let nextUrl: URL;
                try {
                    nextUrl = new URL(loc, currentUrl);
                } catch {
                    return { content: `讀取官方文件失敗（重導向網址無效）：${cleanUrl}` };
                }
                if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || !ALLOWED_OFFICIAL_HOSTS.has(nextUrl.hostname)) {
                    return { content: `官方文件重導向至未授權網域（${nextUrl.hostname}），已中止讀取。` };
                }
                currentUrl = nextUrl.toString();
                continue;
            }
            resp = hopResp;
            break;
        }
        if (!resp || !resp.ok) {
            await resp?.body?.cancel().catch(() => {});
            return { content: `讀取官方文件失敗（HTTP ${resp?.status ?? 0}）：${cleanUrl}` };
        }
        const body = await readFetchBodyWithLimit(resp, MAX_FETCH_BYTES, 'truncate');
        const html = body.raw.toString('utf8');
        const title = extractTitle(html, cleanUrl);
        const markdown = htmlFragmentToMarkdown(mainHtmlSection(html));
        await this.store.setCachedDoc({ source: 'official_doc', docKey: cleanUrl, title, url: cleanUrl, content: markdown, ttlSeconds: OFFICIAL_DOC_TTL_SEC });
        const excerpt = extractFocusedExcerpt(markdown, focus, 6000);
        return {
            content: `官方文件：${title}\n網址：${cleanUrl}\n\n${excerpt}`,
            citations: [{ title, url: cleanUrl, sourceType: 'official_doc', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
        };
    }

    async searchWeb(args: { query?: string; category?: string; limit?: number }): Promise<ToolResult> {
        const q = String(args.query ?? '').trim();
        const category = String(args.category ?? 'general').toLowerCase();
        const limit = Number(args.limit ?? 8) || 8;
        if (!q) return { content: '查詢字串不可為空。' };

        const tasks: Array<Promise<Array<{ source: string; title: string; url: string; snippet: string }>>> = [
            this.searchBingRss(q, 5),
            this.searchWikipedia(q, 'zh', 2),
        ];
        const seSite = STACKEXCHANGE_SITES[category];
        if (seSite) tasks.push(this.searchStackExchange(q, seSite, 3));

        const settled = await Promise.allSettled(tasks);
        const seen = new Set<string>();
        const merged: Array<{ source: string; title: string; url: string; snippet: string }> = [];
        for (const res of settled) {
            if (res.status !== 'fulfilled') continue;
            for (const item of res.value) {
                if (!seen.has(item.url)) {
                    seen.add(item.url);
                    merged.push(item);
                }
            }
        }
        if (!merged.length) {
            return { content: `網路搜尋「${q}」目前沒有找到結果，建議調整關鍵字或改用英文搜尋。` };
        }
        const lines = [`開放網路搜尋結果（查詢：${q}）：`];
        const citations: Citation[] = [];
        merged.slice(0, limit).forEach((item, idx) => {
            lines.push(`${idx + 1}. [${item.source}] [${item.title}](${item.url})${item.snippet ? `\n   摘要：${item.snippet}` : ''}`);
            citations.push({ title: item.title, url: item.url, sourceType: 'web', snippet: item.snippet.slice(0, 160) });
        });
        lines.push('\n提示：若需讀取某篇網頁的完整細節或數值，請呼叫 `fetch_webpage`。');
        return { content: lines.join('\n'), citations };
    }

    private async searchBingRss(query: string, limit: number) {
        const resp = await this.fetchFn(`https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) return [];
        const xml = await resp.text();
        const items: Array<{ source: string; title: string; url: string; snippet: string }> = [];
        for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
            const block = m[1];
            const tagVal = (name: string) => {
                const tm = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block);
                return tm ? decodeHtmlEntities(tm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim() : '';
            };
            const title = tagVal('title');
            const url = tagVal('link');
            const snippet = tagVal('description');
            if (title && url) items.push({ source: 'Web', title, url, snippet });
            if (items.length >= limit) break;
        }
        return items;
    }

    private async searchWikipedia(query: string, lang: string, limit: number) {
        const resp = await this.fetchFn(
            `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=${limit}`,
            { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(6000) },
        );
        if (!resp.ok) return [];
        const data = (await resp.json()) as { query?: { search?: Array<{ title?: string; snippet?: string }> } };
        return (data.query?.search ?? []).slice(0, limit).map((hit) => {
            const title = String(hit.title ?? '');
            const snippet = decodeHtmlEntities(String(hit.snippet ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
            return {
                source: `Wikipedia(${lang})`,
                title,
                url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
                snippet,
            };
        });
    }

    private async searchStackExchange(query: string, site: string, limit: number) {
        const resp = await this.fetchFn(
            `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=${site}&pagesize=${limit}`,
            { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) },
        );
        if (!resp.ok) return [];
        const data = (await resp.json()) as { items?: Array<{ title?: string; link?: string; is_answered?: boolean; score?: number }> };
        return (data.items ?? []).slice(0, limit).map((hit) => ({
            source: `StackExchange(${site})`,
            title: decodeHtmlEntities(String(hit.title ?? '')),
            url: String(hit.link ?? ''),
            snippet: `狀態：${hit.is_answered ? '已解答' : '討論中'}｜分數：${hit.score ?? 0}`,
        })).filter((x) => x.title && x.url);
    }

    async fetchWebpage(args: { url?: string; focus_keywords?: string }): Promise<ToolResult> {
        const cleanUrl = String(args.url ?? '').trim();
        const focus = String(args.focus_keywords ?? '');
        const cached = await this.store.getCachedDoc('web_page', cleanUrl);
        if (cached) {
            const excerpt = extractFocusedExcerpt(cached.content, focus, 5000);
            return {
                content: `網頁：${cached.title}\n網址：${cached.url || cleanUrl}\n\n${excerpt}`,
                citations: [{ title: cached.title, url: cached.url || cleanUrl, sourceType: 'web', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
            };
        }

        const res = await this.safeFetchFn(cleanUrl, {
            headers: { 'User-Agent': USER_AGENT },
            maxBytes: MAX_FETCH_BYTES,
            timeoutMs: 8000,
            acceptContentType: (ct) => ct.includes('html') || ct.includes('text'),
        });
        if (!res.ok) {
            if (res.blocked) return { content: `無法讀取網址（安全防護攔截）：${res.reason}` };
            if (res.unsupportedContentType !== undefined) return { content: `不支援的內容格式（${res.unsupportedContentType}）：${cleanUrl}` };
            if (res.status !== undefined) return { content: `讀取網頁失敗（HTTP ${res.status}）：${cleanUrl}` };
            return { content: `讀取網頁失敗（${res.reason}）：${cleanUrl}` };
        }
        const html = res.body.toString('utf8');
        const targetUrl = res.finalUrl || cleanUrl;
        const title = extractTitle(html, targetUrl);
        const markdown = htmlFragmentToMarkdown(mainHtmlSection(html));
        await this.store.setCachedDoc({ source: 'web_page', docKey: cleanUrl, title, url: targetUrl, content: markdown, ttlSeconds: WEB_PAGE_TTL_SEC });
        const excerpt = extractFocusedExcerpt(markdown, focus, 5000);
        return {
            content: `網頁：${title}\n網址：${targetUrl}\n\n${excerpt}`,
            citations: [{ title, url: targetUrl, sourceType: 'web', snippet: excerpt.slice(0, 160).replace(/\n/g, ' ') }],
        };
    }

    async executeTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
        switch (name) {
            case 'search_team_wiki': return this.searchTeamWiki(args);
            case 'read_team_wiki_page': return this.readTeamWikiPage(args);
            case 'lookup_team_glossary': return this.lookupTeamGlossary(args);
            case 'search_bambu_wiki': return this.searchBambuWiki(args);
            case 'read_bambu_wiki_page': return this.readBambuWikiPage(args);
            case 'search_frc_docs': return this.searchFrcDocs(args);
            case 'read_official_doc': return this.readOfficialDoc(args);
            case 'search_web': return this.searchWeb(args);
            case 'fetch_webpage': return this.fetchWebpage(args);
            default: return { content: `找不到工具：\`${name}\`。` };
        }
    }

    newSession(): ToolSession {
        return new ToolSession(this, this.config.toolTimeoutMs);
    }
}

function normalizeAllowedUrl(raw: string): string | null {
    try {
        return new URL(raw.trim()).toString();
    } catch {
        return null;
    }
}

export class ToolSession {
    citationsByUrl = new Map<string, Citation>();
    readUrls: string[] = [];
    toolsUsed: string[] = [];
    private allowedFetchUrls = new Set<string>();

    constructor(private tools: MentionQaTools, private timeoutMs: number) {}

    private recordCitations(toolName: string, citations: Citation[] | undefined, isRead: boolean): void {
        if (!citations) return;
        const allowFetch = SEARCH_FETCHABLE_TOOLS.has(toolName);
        for (const c of citations) {
            if (!c.url) continue;
            const prev = this.citationsByUrl.get(c.url);
            if (!prev || (c.snippet?.length ?? 0) > (prev.snippet?.length ?? 0)) {
                this.citationsByUrl.set(c.url, c);
            }
            if (isRead && !this.readUrls.includes(c.url)) this.readUrls.push(c.url);
            if (allowFetch) {
                const norm = normalizeAllowedUrl(c.url);
                if (norm) this.allowedFetchUrls.add(norm);
            }
        }
    }

    selectCitations(answerText = '', maxItems = 10): Citation[] {
        const chosen: Citation[] = [];
        const seen = new Set<string>();
        const push = (c: Citation | undefined) => {
            if (c && !seen.has(c.url) && chosen.length < maxItems) {
                seen.add(c.url);
                chosen.push(c);
            }
        };
        if (answerText) {
            for (const [url, c] of this.citationsByUrl.entries()) {
                if (answerText.includes(url)) push(c);
            }
        }
        for (const url of this.readUrls) push(this.citationsByUrl.get(url));
        if (!chosen.length) {
            for (const c of this.citationsByUrl.values()) push(c);
        }
        return chosen;
    }

    async executeOne(name: string, rawArgs: string): Promise<string> {
        if (!this.toolsUsed.includes(name)) this.toolsUsed.push(name);
        let args: Record<string, unknown>;
        try {
            const parsed = rawArgs ? JSON.parse(rawArgs) : {};
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return `工具 \`${name}\` 參數錯誤：必須為 JSON 物件。`;
            }
            args = parsed as Record<string, unknown>;
        } catch (err) {
            return `工具 \`${name}\` JSON 參數解析失敗：${(err as Error).message}`;
        }

        if (name === 'fetch_webpage') {
            const norm = normalizeAllowedUrl(String(args.url ?? ''));
            if (!norm || !this.allowedFetchUrls.has(norm)) {
                return '基於安全限制，`fetch_webpage` 僅能讀取本次搜尋結果回傳的公開網址，請先使用 `search_web` 搜尋後再讀取結果連結。';
            }
        }

        let timer: NodeJS.Timeout | undefined;
        try {
            const res = await Promise.race([
                this.tools.executeTool(name, args),
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('TIMEOUT')), this.timeoutMs);
                }),
            ]);
            this.recordCitations(name, res.citations, READ_TOOLS.has(name));
            return res.content;
        } catch (err) {
            if ((err as Error).message === 'TIMEOUT') {
                return `工具 \`${name}\` 執行逾時（>${Math.round(this.timeoutMs / 1000)}s），請改試其他來源或簡化查詢。`;
            }
            return `工具 \`${name}\` 發生錯誤：${(err as Error).message}。請改試其他工具。`;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async executeBatch(toolCalls: OpenAiToolCall[]): Promise<Array<{ id: string; name: string; output: string }>> {
        return Promise.all(
            toolCalls.map(async (tc) => ({
                id: tc.id,
                name: tc.function.name,
                output: await this.executeOne(tc.function.name, tc.function.arguments || '{}'),
            })),
        );
    }
}
