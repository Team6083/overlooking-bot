import dns from 'node:dns/promises';
import net from 'node:net';

const HTML_ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    copy: '©',
    reg: '®',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    rarr: '→',
    larr: '←',
};

export function decodeHtmlEntities(input: string): string {
    return input.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (full, entity: string) => {
        const lower = entity.toLowerCase();
        if (lower.startsWith('#x')) {
            const code = Number.parseInt(lower.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        if (lower.startsWith('#')) {
            const code = Number.parseInt(lower.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
        }
        return HTML_ENTITIES[lower] ?? full;
    });
}

function stripTags(html: string): string {
    return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
        .replace(/[ \t]+/g, ' ')
        .trim();
}

/** Convert an article HTML fragment (headings, lists, code, tables) into compact Markdown. */
export function htmlFragmentToMarkdown(htmlText: string): string {
    if (!htmlText) return '';
    let s = htmlText
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|noscript|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<a[^>]*class="[^"]*toc-anchor[^"]*"[^>]*>[\s\S]*?<\/a>/gi, '');

    // Tables -> compact Markdown rows
    s = s.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_m, tableBody: string) => {
        const rows: string[] = [];
        for (const trMatch of tableBody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
            const cells: string[] = [];
            for (const cellMatch of trMatch[1].matchAll(/<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)) {
                cells.push(stripTags(cellMatch[1]).replace(/\s+/g, ' '));
            }
            if (cells.length) rows.push(`| ${cells.join(' | ')} |`);
        }
        return rows.length ? `\n${rows.join('\n')}\n` : '';
    });

    // Fenced pre blocks
    s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
        const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
        return `\n\`\`\`\n${code}\n\`\`\`\n`;
    });

    // Inline code
    s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
        return `\`${decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim()}\``;
    });

    // Headings
    s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
        const text = stripTags(inner).replace(/\s+/g, ' ');
        return `\n\n${'#'.repeat(Number(level))} ${text}\n`;
    });

    // List items
    s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
        return `\n- ${stripTags(inner).replace(/\s+/g, ' ')}`;
    });

    // Line breaks and paragraphs
    s = s
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<p[^>]*>/gi, '\n')
        .replace(/<\/div>/gi, '\n')
        .replace(/<[^>]+>/g, '');

    return decodeHtmlEntities(s)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function extractFocusedExcerpt(text: string, focusKeywords = '', maxChars = 6000): string {
    if (text.length <= maxChars) return text;
    const terms = focusKeywords
        .split(/[\s,，、/]+/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
    if (!terms.length) {
        return `${text.slice(0, maxChars)}\n\n...（內容已截斷，總長 ${text.length} 字元）`;
    }

    const lower = text.toLowerCase();
    let bestPos = 0;
    let bestScore = -1;
    const step = 400;
    for (let start = 0; start < Math.max(1, text.length - maxChars + 1); start += step) {
        const chunk = lower.slice(start, start + maxChars);
        let score = 0;
        for (const t of terms) {
            let idx = 0;
            while ((idx = chunk.indexOf(t, idx)) !== -1) {
                score += 1;
                idx += t.length;
            }
        }
        if (score > bestScore) {
            bestScore = score;
            bestPos = start;
        }
    }

    if (bestScore <= 0) {
        return `${text.slice(0, maxChars)}\n\n...（內容已截斷，總長 ${text.length} 字元）`;
    }
    const end = Math.min(text.length, bestPos + maxChars);
    return `${bestPos > 0 ? '...\n' : ''}${text.slice(bestPos, end)}${end < text.length ? '\n...' : ''}`;
}

export function isDisallowedIp(rawIp: string): boolean {
    const ip = rawIp.trim().toLowerCase();
    const version = net.isIP(ip);
    if (version === 4) {
        const parts = ip.split('.').map(Number);
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a >= 224) return true; // multicast & reserved
        return false;
    }
    if (version === 6) {
        if (ip === '::' || ip === '::1') return true;
        if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA
        if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // link-local
        if (ip.startsWith('ff')) return true; // multicast
        const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
        if (v4Mapped) return isDisallowedIp(v4Mapped[1]);
        return false;
    }
    return true;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultLookup: DnsLookupFn = (hostname) => dns.lookup(hostname, { all: true });

export async function isSafePublicUrl(
    rawUrl: string,
    lookupFn: DnsLookupFn = defaultLookup,
): Promise<{ ok: boolean; reason: string }> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return { ok: false, reason: '網址格式無效。' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, reason: '僅允許 HTTP/HTTPS 協定。' };
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return { ok: false, reason: '網址缺少主機名稱。' };
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') {
        return { ok: false, reason: '拒絕存取內部主機位址。' };
    }
    if (net.isIP(host)) {
        return isDisallowedIp(host)
            ? { ok: false, reason: `拒絕存取非公開 IP 位址：${host}` }
            : { ok: true, reason: '' };
    }

    let records: Array<{ address: string }>;
    try {
        records = await lookupFn(host);
    } catch (err) {
        return { ok: false, reason: `網域解析失敗：${(err as Error).message}` };
    }
    if (!records.length) {
        return { ok: false, reason: '網域解析無結果。' };
    }
    for (const rec of records) {
        if (isDisallowedIp(rec.address)) {
            return { ok: false, reason: `拒絕存取非公開 IP 位址：${rec.address}` };
        }
    }
    return { ok: true, reason: '' };
}
