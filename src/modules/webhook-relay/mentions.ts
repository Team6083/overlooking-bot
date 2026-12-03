// Resolves `user` elements whose `user_id` is not a Slack ID (e.g. an email) to Slack user IDs.
// No Slack or HTTP here: the lookup is injected, so it can be unit tested.
//
// Contract: after resolving, a payload never contains a `user` element with a non-Slack `user_id`.
// Unknown or unresolvable members become plain text, so Slack cannot reject the message with
// `invalid_blocks` and the sender has nothing to retry.

/** Looks up a Slack user ID by email. Returns null when there is no such user; throws on any other failure. */
export type EmailLookup = (email: string) => Promise<string | null>;

export type MentionResolverOptions = {
    lookup: EmailLookup;
    /** How long a found email -> ID stays cached. Default 6 hours. */
    ttlMs?: number;
    /** How long "no such user" stays cached. Shorter, so a new member shows up soon. Default 10 minutes. */
    notFoundTtlMs?: number;
    /** How long a failed lookup (rate limit, network, missing scope) stays cached as text, so a
     *  struggling Slack API is not hammered. Default 30 seconds. */
    errorTtlMs?: number;
    /** Max distinct emails looked up per payload; the rest fall back to text. Default 50. */
    maxLookups?: number;
    /** Max lookups running at once for one payload. Default 5. */
    concurrency?: number;
    now?: () => number;
    /** Minimum time between two `onError` calls with the same reason. Default 1 minute. */
    errorLogIntervalMs?: number;
    /** Called with a short reason when a lookup fails, at most once per interval per reason.
     *  Never receives the email. */
    onError?: (reason: string) => void;
};

const SLACK_ID_RE = /^[UW][A-Z0-9]+$/;
const MAX_CACHE_ENTRIES = 2000;

export function isSlackUserId(value: string): boolean {
    return SLACK_ID_RE.test(value);
}

type Entry = { id: string | null; expires: number };

export class MentionResolver {
    private cache = new Map<string, Entry>();
    private ttlMs: number;
    private notFoundTtlMs: number;
    private errorTtlMs: number;
    private concurrency: number;
    private maxLookups: number;
    private errorLogIntervalMs: number;
    private lastErrorLog = new Map<string, number>();
    private inflight = new Map<string, Promise<string | null>>();
    private now: () => number;

    constructor(private options: MentionResolverOptions) {
        this.ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
        this.notFoundTtlMs = options.notFoundTtlMs ?? 10 * 60 * 1000;
        this.errorTtlMs = options.errorTtlMs ?? 30 * 1000;
        this.concurrency = Math.max(1, options.concurrency ?? 5);
        this.errorLogIntervalMs = options.errorLogIntervalMs ?? 60 * 1000;
        this.maxLookups = Math.max(0, options.maxLookups ?? 50);
        this.now = options.now ?? Date.now;
    }

    /**
     * Returns a copy of `value` (e.g. a payload's `blocks`) with every non-Slack-ID `user` element
     * replaced: by the member's real ID when found, otherwise by a `text` element. The input is
     * never modified; parts without such elements are shared with it.
     */
    async resolve<T>(value: T): Promise<T> {
        const keys = new Set<string>();
        collect(value, keys);
        if (keys.size === 0) return value;

        const ids = new Map<string, string | null>();
        // The cap counts only emails that need a new API call (not cache hits or lookups already
        // in flight). Past it, emails are not looked up (they become text), so one request cannot fan out.
        const queue: string[] = [];
        let apiCalls = 0;
        for (const key of keys) {
            if (!key.includes('@')) continue;
            if (!this.isFree(key)) {
                if (apiCalls >= this.maxLookups) continue;
                apiCalls++;
            }
            queue.push(key);
        }
        const worker = async () => {
            for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
                ids.set(key, await this.lookup(key));
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));

        return rewrite(value, ids) as T;
    }

    private isFree(key: string): boolean {
        const cached = this.cache.get(key);
        return (cached !== undefined && cached.expires > this.now()) || this.inflight.has(key);
    }

    private lookup(key: string): Promise<string | null> {
        const cached = this.cache.get(key);
        if (cached && cached.expires > this.now()) return Promise.resolve(cached.id);
        // Concurrent payloads share one lookup per email.
        let pending = this.inflight.get(key);
        if (!pending) {
            pending = this.fetch(key).finally(() => this.inflight.delete(key));
            this.inflight.set(key, pending);
        }
        return pending;
    }

    private async fetch(key: string): Promise<string | null> {
        let id: string | null;
        let ttl: number;
        try {
            id = await this.options.lookup(key);
            // Defence in depth: never let something that is not a Slack ID back into the payload.
            if (id !== null && !isSlackUserId(id)) id = null;
            ttl = id ? this.ttlMs : this.notFoundTtlMs;
        } catch (err: any) {
            this.reportError(String(err?.code ?? err?.data?.error ?? err?.message ?? 'unknown'));
            id = null;
            ttl = this.errorTtlMs;
        }
        this.remember(key, { id, expires: this.now() + ttl });
        return id;
    }

    /** Passes a reason to `onError` at most once per interval, so a persistent failure cannot flood the log. */
    private reportError(reason: string) {
        const now = this.now();
        const last = this.lastErrorLog.get(reason);
        if (last !== undefined && now - last < this.errorLogIntervalMs) return;
        this.lastErrorLog.set(reason, now);
        this.options.onError?.(reason);
    }

    private remember(key: string, entry: Entry) {
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const now = this.now();
            for (const [k, e] of this.cache) if (e.expires <= now) this.cache.delete(k);
            // Still full: drop the oldest entries (Map keeps insertion order).
            for (const k of this.cache.keys()) {
                if (this.cache.size < MAX_CACHE_ENTRIES) break;
                this.cache.delete(k);
            }
        }
        this.cache.delete(key);
        this.cache.set(key, entry);
    }
}

/** Cache key / lookup value: Slack matches emails case-insensitively. */
function normalize(userId: string): string {
    return userId.trim().toLowerCase();
}

function needsResolving(node: unknown): node is { type: 'user'; user_id: string } {
    return typeof node === 'object' && node !== null && !Array.isArray(node)
        && (node as any).type === 'user'
        && typeof (node as any).user_id === 'string'
        && !isSlackUserId((node as any).user_id);
}

function collect(node: unknown, keys: Set<string>) {
    if (Array.isArray(node)) {
        node.forEach((n) => collect(n, keys));
    } else if (typeof node === 'object' && node !== null) {
        if (needsResolving(node)) {
            keys.add(normalize(node.user_id));
        }
        Object.values(node).forEach((n) => collect(n, keys));
    }
}

/** Display text for an unresolved member: the email's local part, or the value itself. */
function fallbackText(userId: string): string {
    const trimmed = userId.trim();
    const at = trimmed.indexOf('@');
    const text = at > 0 ? trimmed.slice(0, at) : trimmed;
    return text || 'unknown user';
}

const TEXT_STYLE_KEYS = ['bold', 'italic', 'strike', 'code'];

function textStyle(style: unknown): Record<string, boolean> | undefined {
    if (typeof style !== 'object' || style === null) return undefined;
    const out: Record<string, boolean> = {};
    for (const k of TEXT_STYLE_KEYS) if (typeof (style as any)[k] === 'boolean') out[k] = (style as any)[k];
    return Object.keys(out).length ? out : undefined;
}

function rewrite(node: unknown, ids: Map<string, string | null>): unknown {
    if (Array.isArray(node)) return node.map((n) => rewrite(n, ids));
    if (typeof node !== 'object' || node === null) return node;

    if (needsResolving(node)) {
        const id = ids.get(normalize(node.user_id)) ?? null;
        if (id) return { ...node, user_id: id };
        // Built from scratch: a user element's style allows keys (highlight, unlink, ...) that a
        // text element rejects.
        const text: Record<string, unknown> = { type: 'text', text: fallbackText(node.user_id) };
        const style = textStyle((node as any).style);
        if (style) text.style = style;
        return text;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = rewrite(v, ids);
    return out;
}
