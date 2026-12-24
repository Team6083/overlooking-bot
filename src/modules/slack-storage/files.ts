import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { mkdir, rename, rm, stat } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

/** The parts of a Slack file object that saving it needs. */
export type SlackFile = {
    id: string;
    name?: string | null;
    mode?: string;
    size?: number;
    user?: string;
    url_private_download?: string;
};

type MessageLike = { user?: string; bot_id?: string };

const MAX_NAME_BYTES = 255;
const MAX_EXT_BYTES = 32;

/** Cuts a string to at most `max` UTF-8 bytes without splitting a character. */
function truncateBytes(value: string, max: number): string {
    let bytes = 0;
    let out = '';
    for (const ch of value) {
        bytes += Buffer.byteLength(ch);
        if (bytes > max) break;
        out += ch;
    }
    return out;
}

/** A Slack file name as a single path component: no separators, at most 255 bytes, extension kept. */
export function safeFileName(name: string | null | undefined, fallback: string): string {
    const clean = (name ?? '').replace(/[/\0]/g, '_');
    if (!clean || clean === '.' || clean === '..') return fallback;
    if (Buffer.byteLength(clean) <= MAX_NAME_BYTES) return clean;

    const rawExt = path.extname(clean);
    const ext = Buffer.byteLength(rawExt) <= MAX_EXT_BYTES ? rawExt : '';
    return truncateBytes(clean.slice(0, clean.length - ext.length), MAX_NAME_BYTES - Buffer.byteLength(ext)) + ext;
}

/** Where a message's file is saved: `<prefix>/<user>/<file id>/<name>`. */
export function filePathFor(prefix: string, message: MessageLike, file: SlackFile): string {
    const owner = message.user ?? file.user ?? message.bot_id ?? 'unknown';
    return path.join(prefix, owner, file.id, safeFileName(file.name, file.id));
}

/** The byte size to verify, or undefined for canvases, snippets etc. whose download may differ from `size`. */
export function expectedSize(file: SlackFile): number | undefined {
    return file.mode === 'hosted' && typeof file.size === 'number' ? file.size : undefined;
}

/** The token, only for Slack's own hosts: the URL comes from message data and may point elsewhere. */
export function tokenFor(url: string, token: string | undefined): string | undefined {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === 'slack.com' || hostname.endsWith('.slack.com')) ? token : undefined;
}

export type FileState = 'ok' | 'missing' | 'size_mismatch';

export async function checkSavedFile(filePath: string, size: number | undefined): Promise<FileState> {
    try {
        const s = await stat(filePath);
        return size !== undefined && s.size !== size ? 'size_mismatch' : 'ok';
    } catch (err: any) {
        if (err?.code === 'ENOENT') return 'missing';
        throw err;
    }
}

/** Runs at most `max` tasks at once; the rest wait in order. */
export function createLimiter(max: number) {
    let active = 0;
    const waiting: (() => void)[] = [];
    return async <T>(task: () => Promise<T>): Promise<T> => {
        if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
        else active++;
        try {
            return await task();
        } finally {
            // Hand the slot straight to the next waiter, or free it.
            const next = waiting.shift();
            if (next) next();
            else active--;
        }
    };
}

/** Shared by every message, so several uploads at once stay within the limit too. */
export const MAX_CONCURRENT_DOWNLOADS = 3;

class DownloadError extends Error {
    constructor(message: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
        super(message);
    }
}

export type DownloadOptions = {
    token?: string;
    expectedSize?: number;
    attempts?: number;
    /** Gives up on an attempt after this long without receiving any data. */
    idleTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (error: Error, waitMs: number) => void;
};

const BASE_DELAY_MS = 1000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Downloads to a temporary file next to `savePath` and renames it once complete, so `savePath` never holds a partial
 * file or an error page. Retries rate limits, server errors, broken connections and stalls.
 */
export async function downloadFile(url: string, savePath: string, options: DownloadOptions = {}): Promise<void> {
    const { attempts = 4, sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = options;
    await mkdir(path.dirname(savePath), { recursive: true });

    for (let attempt = 1; ; attempt++) {
        try {
            return await downloadOnce(url, savePath, options);
        } catch (err: any) {
            if (attempt >= attempts || (err instanceof DownloadError && !err.retryable)) throw err;
            const waitMs = (err instanceof DownloadError ? err.retryAfterMs : undefined) ?? BASE_DELAY_MS * 2 ** (attempt - 1);
            options.onRetry?.(err, waitMs);
            await sleep(waitMs);
        }
    }
}

async function downloadOnce(url: string, savePath: string, options: DownloadOptions): Promise<void> {
    const { token, expectedSize, idleTimeoutMs = 30_000 } = options;
    const tempPath = path.join(path.dirname(savePath), `.partial-${randomUUID()}`);

    const abort = new AbortController();
    const onIdle = () => abort.abort(new DownloadError(`no data received for ${idleTimeoutMs}ms`, true));
    let idle = setTimeout(onIdle, idleTimeoutMs);
    const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(onIdle, idleTimeoutMs);
    };

    try {
        const res = await fetch(url, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: abort.signal,
        });
        if (!res.ok || !res.body) {
            await res.body?.cancel();
            const retryAfter = Number(res.headers.get('retry-after'));
            throw new DownloadError(
                `HTTP ${res.status}`,
                res.status === 429 || res.status === 408 || res.status >= 500,
                retryAfter > 0 ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS) : undefined,
            );
        }
        // Without access to the file, Slack redirects to its sign-in page and answers 200.
        if (res.redirected && new URL(res.url).searchParams.has('redir')) {
            await res.body.cancel();
            throw new DownloadError('redirected to the Slack sign-in page (check the token and files:read)', false);
        }

        let received = 0;
        await pipeline(
            Readable.fromWeb(res.body as any),
            async function* (source: AsyncIterable<Buffer>) {
                for await (const chunk of source) {
                    touch();
                    received += chunk.length;
                    yield chunk;
                }
            },
            createWriteStream(tempPath),
            { signal: abort.signal },
        );
        if (expectedSize !== undefined && received !== expectedSize) {
            throw new DownloadError(`got ${received} bytes, expected ${expectedSize}`, true);
        }
        await rename(tempPath, savePath);
    } catch (err) {
        await rm(tempPath, { force: true });
        throw abort.signal.aborted ? abort.signal.reason : err;
    } finally {
        clearTimeout(idle);
    }
}
