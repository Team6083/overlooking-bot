import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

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

const BLOCKED_IP_LIST = new net.BlockList();
// IPv4 non-public / reserved ranges
BLOCKED_IP_LIST.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_IP_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED_IP_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
BLOCKED_IP_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_IP_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_IP_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED_IP_LIST.addSubnet('192.0.0.0', 24, 'ipv4');
BLOCKED_IP_LIST.addSubnet('192.0.2.0', 24, 'ipv4');
BLOCKED_IP_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED_IP_LIST.addSubnet('198.18.0.0', 15, 'ipv4');
BLOCKED_IP_LIST.addSubnet('198.51.100.0', 24, 'ipv4');
BLOCKED_IP_LIST.addSubnet('203.0.113.0', 24, 'ipv4');
BLOCKED_IP_LIST.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED_IP_LIST.addSubnet('240.0.0.0', 4, 'ipv4');
// IPv6 non-public / reserved / transition ranges
BLOCKED_IP_LIST.addAddress('::', 'ipv6');
BLOCKED_IP_LIST.addAddress('::1', 'ipv6');
BLOCKED_IP_LIST.addSubnet('::', 96, 'ipv6'); // IPv4-compatible IPv6
BLOCKED_IP_LIST.addSubnet('fc00::', 7, 'ipv6'); // ULA
BLOCKED_IP_LIST.addSubnet('fe80::', 10, 'ipv6'); // link-local
BLOCKED_IP_LIST.addSubnet('ff00::', 8, 'ipv6'); // multicast
BLOCKED_IP_LIST.addSubnet('100::', 64, 'ipv6'); // discard-only
BLOCKED_IP_LIST.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
BLOCKED_IP_LIST.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known
BLOCKED_IP_LIST.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use
BLOCKED_IP_LIST.addSubnet('2002::', 16, 'ipv6'); // 6to4

export function isDisallowedIp(rawIp: string): boolean {
    const ip = rawIp.trim().toLowerCase();
    const version = net.isIP(ip);
    if (version === 0) return true;
    return BLOCKED_IP_LIST.check(ip, version === 6 ? 'ipv6' : 'ipv4');
}

export interface DnsRecord {
    address: string;
    family?: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>;

const defaultLookup: DnsLookupFn = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

export function validatePublicUrlSyntax(
    rawUrl: string,
): { ok: true; url: URL; host: string } | { ok: false; reason: string } {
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
    if (
        host === 'localhost'
        || host.endsWith('.localhost')
        || host === 'metadata.google.internal'
        || host.endsWith('.internal')
    ) {
        return { ok: false, reason: '拒絕存取內部主機位址。' };
    }
    if (net.isIP(host) !== 0 && isDisallowedIp(host)) {
        return { ok: false, reason: `拒絕存取非公開 IP 位址：${host}` };
    }
    return { ok: true, url: parsed, host };
}

export async function isSafePublicUrl(
    rawUrl: string,
    lookupFn: DnsLookupFn = defaultLookup,
): Promise<{ ok: boolean; reason: string }> {
    const syn = validatePublicUrlSyntax(rawUrl);
    if (!syn.ok) return syn;
    if (net.isIP(syn.host) !== 0) return { ok: true, reason: '' };

    let records: DnsRecord[];
    try {
        records = await lookupFn(syn.host);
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

class SsrfBlockedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SsrfBlockedError';
    }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type SafeFetchRequestFn = (
    url: URL,
    options: http.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

export interface SafeFetchOptions {
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    acceptContentType?: (contentType: string) => boolean;
    lookupFn?: DnsLookupFn;
    requestFn?: SafeFetchRequestFn;
}

export type SafeFetchResult =
    | {
        ok: true;
        status: number;
        finalUrl: string;
        contentType: string;
        body: Buffer;
        truncated: boolean;
    }
    | {
        ok: false;
        blocked?: boolean;
        status?: number;
        finalUrl?: string;
        unsupportedContentType?: string;
        reason: string;
    };

const defaultRequestFn: SafeFetchRequestFn = (url, options, callback) => (
    url.protocol === 'https:'
        ? https.request(url, options, callback)
        : http.request(url, options, callback)
);

function createDecompressor(encoding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
    const enc = encoding.trim().toLowerCase();
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
    if (enc === 'deflate') return zlib.createInflate();
    if (enc === 'br') return zlib.createBrotliDecompress();
    return null;
}

type HopOutcome =
    | { kind: 'redirect'; location: string }
    | { kind: 'result'; result: SafeFetchResult };

function safeFetchHop(
    parsed: URL,
    opts: {
        headers: Record<string, string>;
        maxBytes: number;
        acceptContentType?: (contentType: string) => boolean;
        lookupFn: DnsLookupFn;
        requestFn: SafeFetchRequestFn;
        signal: AbortSignal;
    },
): Promise<HopOutcome> {
    return new Promise<HopOutcome>((resolve) => {
        let settled = false;
        const done = (outcome: HopOutcome) => {
            if (settled) return;
            settled = true;
            resolve(outcome);
        };

        const lookup: http.RequestOptions['lookup'] = (hostname, lookupOpts, cb) => {
            const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
            const finish = (err: Error | null, records?: DnsRecord[]) => {
                if (err) {
                    cb(err, '', 4);
                    return;
                }
                if (!records?.length) {
                    cb(new SsrfBlockedError('網域解析無結果。'), '', 4);
                    return;
                }
                for (const rec of records) {
                    if (isDisallowedIp(rec.address)) {
                        cb(new SsrfBlockedError(`拒絕存取非公開 IP 位址：${rec.address}`), '', 4);
                        return;
                    }
                }
                const normalized = records.map((r) => ({
                    address: r.address,
                    family: r.family || (net.isIP(r.address) === 6 ? 6 : 4),
                }));
                if (typeof lookupOpts === 'object' && lookupOpts && lookupOpts.all) {
                    (cb as unknown as (e: Error | null, addrs: Array<{ address: string; family: number }>) => void)(null, normalized);
                } else {
                    cb(null, normalized[0].address, normalized[0].family);
                }
            };

            if (net.isIP(cleanHost) !== 0) {
                finish(null, [{ address: cleanHost, family: net.isIP(cleanHost) === 6 ? 6 : 4 }]);
                return;
            }
            opts.lookupFn(cleanHost).then(
                (records) => finish(null, records),
                (err) => finish(err instanceof Error ? err : new Error(String(err))),
            );
        };

        const req = opts.requestFn(
            parsed,
            {
                method: 'GET',
                headers: {
                    'Accept-Encoding': 'gzip, deflate, br',
                    ...opts.headers,
                },
                agent: false,
                lookup,
                signal: opts.signal,
            },
            (res) => {
                const status = res.statusCode ?? 0;
                if (REDIRECT_STATUSES.has(status)) {
                    const location = String(res.headers.location ?? '').trim();
                    res.destroy();
                    done({ kind: 'redirect', location });
                    return;
                }
                if (status < 200 || status >= 300) {
                    res.destroy();
                    done({
                        kind: 'result',
                        result: { ok: false, status, finalUrl: parsed.toString(), reason: `HTTP ${status}` },
                    });
                    return;
                }
                const ct = String(res.headers['content-type'] ?? '').toLowerCase();
                if (opts.acceptContentType && !opts.acceptContentType(ct)) {
                    res.destroy();
                    done({
                        kind: 'result',
                        result: {
                            ok: false,
                            status,
                            finalUrl: parsed.toString(),
                            unsupportedContentType: ct,
                            reason: `不支援的內容格式（${ct}）`,
                        },
                    });
                    return;
                }

                const encoding = String(res.headers['content-encoding'] ?? '');
                const decoder = createDecompressor(encoding);
                const maxCompressedBytes = opts.maxBytes * 2;
                let compressedBytes = 0;
                let outBytes = 0;
                let truncated = false;
                const chunks: Buffer[] = [];

                const finishOk = (isTruncated: boolean) => {
                    if (decoder && !decoder.destroyed) decoder.destroy();
                    if (!res.destroyed) res.destroy();
                    if (!req.destroyed) req.destroy();
                    done({
                        kind: 'result',
                        result: {
                            ok: true,
                            status,
                            finalUrl: parsed.toString(),
                            contentType: ct,
                            body: Buffer.concat(chunks, outBytes),
                            truncated: isTruncated,
                        },
                    });
                };

                const onChunk = (chunk: Buffer) => {
                    if (settled) return;
                    const remaining = opts.maxBytes - outBytes;
                    if (remaining <= 0) {
                        truncated = true;
                        finishOk(true);
                        return;
                    }
                    if (chunk.length > remaining) {
                        chunks.push(chunk.subarray(0, remaining));
                        outBytes += remaining;
                        truncated = true;
                        finishOk(true);
                        return;
                    }
                    chunks.push(chunk);
                    outBytes += chunk.length;
                };

                if (decoder) {
                    res.on('data', (chunk: Buffer) => {
                        compressedBytes += chunk.length;
                        if (compressedBytes > maxCompressedBytes) {
                            finishOk(true);
                        }
                    });
                    decoder.on('data', onChunk);
                    decoder.on('end', () => finishOk(truncated));
                    decoder.on('error', () => finishOk(truncated));
                    res.on('error', () => finishOk(truncated));
                    res.pipe(decoder);
                } else {
                    res.on('data', onChunk);
                    res.on('end', () => finishOk(truncated));
                    res.on('error', (err) => {
                        if (outBytes > 0) finishOk(true);
                        else done({ kind: 'result', result: { ok: false, finalUrl: parsed.toString(), reason: err.message } });
                    });
                }
            },
        );

        req.on('socket', (socket) => {
            socket.on('connect', () => {
                if (socket.remoteAddress && isDisallowedIp(socket.remoteAddress)) {
                    req.destroy(new SsrfBlockedError(`拒絕存取非公開 IP 位址：${socket.remoteAddress}`));
                }
            });
        });

        req.on('error', (err) => {
            if (err instanceof SsrfBlockedError) {
                done({ kind: 'result', result: { ok: false, blocked: true, finalUrl: parsed.toString(), reason: err.message } });
                return;
            }
            done({ kind: 'result', result: { ok: false, finalUrl: parsed.toString(), reason: err.message } });
        });

        req.end();
    });
}

/**
 * Fetch a public HTTP/HTTPS resource with connect-time IP validation (mitigating DNS rebinding),
 * manual per-hop redirect validation, and a streaming byte limit (including decompression cap).
 */
export async function safeFetchPublicUrl(
    rawUrl: string,
    options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
    const maxRedirects = options.maxRedirects ?? 5;
    const maxBytes = options.maxBytes ?? 1_000_000;
    const timeoutMs = options.timeoutMs ?? 8000;
    const lookupFn = options.lookupFn ?? defaultLookup;
    const requestFn = options.requestFn ?? defaultRequestFn;
    const headers = options.headers ?? {};
    const signal = AbortSignal.timeout(timeoutMs);

    let currentUrl = rawUrl.trim();
    for (let hop = 0; hop <= maxRedirects; hop++) {
        if (signal.aborted) {
            return { ok: false, finalUrl: currentUrl, reason: '請求逾時。' };
        }
        const syn = validatePublicUrlSyntax(currentUrl);
        if (!syn.ok) {
            return { ok: false, blocked: true, finalUrl: currentUrl, reason: syn.reason };
        }
        const outcome = await safeFetchHop(syn.url, {
            headers,
            maxBytes,
            acceptContentType: options.acceptContentType,
            lookupFn,
            requestFn,
            signal,
        });
        if (outcome.kind === 'result') {
            return outcome.result;
        }
        if (!outcome.location) {
            return { ok: false, finalUrl: currentUrl, reason: '重導向缺少 Location 標頭。' };
        }
        if (hop === maxRedirects) {
            return { ok: false, finalUrl: currentUrl, reason: `重導向次數超過上限（${maxRedirects}）。` };
        }
        try {
            currentUrl = new URL(outcome.location, syn.url).toString();
        } catch {
            return { ok: false, blocked: true, finalUrl: currentUrl, reason: '重導向網址格式無效。' };
        }
    }
    return { ok: false, finalUrl: currentUrl, reason: `重導向次數超過上限（${maxRedirects}）。` };
}

/** Stream a Fetch API Response body while enforcing a hard byte limit. */
export async function readFetchBodyWithLimit(
    resp: Response,
    maxBytes: number,
    mode: 'reject' | 'truncate',
): Promise<{ raw: Buffer; truncated: boolean; tooLarge: boolean }> {
    if (!resp.body) {
        return { raw: Buffer.alloc(0), truncated: false, tooLarge: false };
    }
    const reader = resp.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (total + value.byteLength > maxBytes) {
                await reader.cancel().catch(() => {});
                if (mode === 'reject') {
                    return { raw: Buffer.alloc(0), truncated: false, tooLarge: true };
                }
                const remaining = maxBytes - total;
                if (remaining > 0) {
                    chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
                    total += remaining;
                }
                return { raw: Buffer.concat(chunks, total), truncated: true, tooLarge: false };
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            total += value.byteLength;
        }
        return { raw: Buffer.concat(chunks, total), truncated: false, tooLarge: false };
    } finally {
        reader.releaseLock();
    }
}
