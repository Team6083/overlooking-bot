import { config } from 'dotenv';
config();

import { getBoltLogLevel } from './utils/slack';

export type RecheckAllowed = 'everyone' | 'admins' | 'owners';
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type DetailsMode = 'on_demand' | 'eager';

export interface Config {
    slack: {
        botToken: string;
        signingSecret: string;
        appToken: string;
        userToken: string;
        logLevel: ReturnType<typeof getBoltLogLevel>;
    };
    db: {
        connString: string;
    };
    app: {
        fileSavePrefix: string;
        autoJoinChannels: boolean;
    };
    features: {
        useReactionCheck: boolean;
        reactionUserIgnoreList: string[];
        useGoogleDriveCheck: boolean;
        googleDriveAllowedSharedDriveIds: string[];
        googleDriveAllowedFolderIds: string[];
        googleDriveAllowDomainSharing: boolean;
        googleDriveMaxParentTraversalDepth: number;
        googleDriveReportOnlyViolations: boolean;
        googleDriveAuditChannel?: string;
        googleDriveRecheckAllowed: RecheckAllowed;
        googleServiceAccountKeyFile?: string;
        googleServiceAccountKeyJson?: string;
    };
    /** The HTTP server shared by the REST API and the webhook relay (LISTEN_ADDR). */
    http: ListenAddr;
    /** Sent as X-App-Version / X-App-Commit; injected at image build time. */
    build: { version: string; commit: string };
    /** REST API under /api/v1; disabled unless API_KEY is set. */
    api:
        | { enabled: false }
        | { enabled: true; apiKey: string };
    webhookRelay:
        | { enabled: false }
        | { enabled: true; publicBaseUrl: string };
    mentionQa:
        | { enabled: false }
        | MentionQaConfig;
}

export type MentionQaConfig = {
    enabled: true;
    llmBaseUrl: string;
    llmApiKey: string;
    llmMainModel: string;
    llmFastModel: string;
    llmOcrModel: string;
    wikiUrl: string;
    wikiToken?: string;
    wikiSiteId: string;
    bambuWikiUrl: string;
    defaultTargets: string[];
    maxToolRounds: number;
    deepSearchMaxRounds: number;
    detailsMode: DetailsMode;
    triageReasoningEffort?: ReasoningEffort;
    agentReasoningEffort?: ReasoningEffort;
    detailsReasoningEffort?: ReasoningEffort;
    toolTimeoutMs: number;
    ocrTimeoutMs: number;
    dailySyncEnabled: boolean;
    dailySyncHour: number;
    dailySyncMinute: number;
    dailySyncTimeZone: string;
};

export type ListenAddr = { host?: string; port: number };

/** Parses `:8080`, `0.0.0.0:8080` or `[::]:8080`; an empty host means every interface. */
export function parseListenAddr(raw: string): ListenAddr {
    const m = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(raw);
    const port = m ? Number(m[3]) : NaN;
    if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Env LISTEN_ADDR must look like :8080 or host:8080 (got ${JSON.stringify(raw)}).`);
    }
    const host = m[1] ?? m[2];
    return host ? { host, port } : { port };
}

/** A `<purpose>_KEY` secret: base64 (or base64url) of at least 32 bytes. */
export function isValidKey(value: string): boolean {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;
    return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').length >= 32;
}

/** GOOGLE_DRIVE_RECHECK_ALLOWED: who may recheck Drive reports; defaults to everyone. */
export function parseRecheckAllowed(raw: string | undefined): RecheckAllowed {
    if (!raw) return 'everyone';
    if (raw === 'everyone' || raw === 'admins' || raw === 'owners') return raw;
    throw new Error(`Env GOOGLE_DRIVE_RECHECK_ALLOWED must be "everyone", "admins" or "owners" (got ${JSON.stringify(raw)}).`);
}

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function parseReasoningEffort(
    raw: string | undefined,
    fallback: ReasoningEffort,
    name: string,
): ReasoningEffort | undefined {
    if (!raw) return fallback;
    if (raw === 'off') return undefined;
    if (VALID_REASONING_EFFORTS.has(raw as ReasoningEffort)) return raw as ReasoningEffort;
    throw new Error(
        `Env ${name} must be "none", "minimal", "low", "medium", "high", "xhigh" or "off" (got ${JSON.stringify(raw)}).`,
    );
}

export function parseDetailsMode(raw: string | undefined): DetailsMode {
    if (!raw) return 'on_demand';
    if (raw === 'on_demand' || raw === 'eager') return raw;
    throw new Error(`Env MENTION_QA_DETAILS_MODE must be "on_demand" or "eager" (got ${JSON.stringify(raw)}).`);
}

function required(name: string): string {
    const val = process.env[name];
    if (!val) throw new Error(`Env ${name} is required.`);
    return val;
}

function optional(name: string): string | undefined {
    return process.env[name] || undefined;
}

function parseIntInRange(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`Env ${name} must be an integer between ${min} and ${max} (got ${JSON.stringify(raw)}).`);
    }
    return n;
}

export function loadConfig(): Config {
    const useGoogleDriveCheck = process.env.USE_GOOGLE_DRIVE_CHECK === 'true';

    if (useGoogleDriveCheck && !process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE && !process.env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON) {
        throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY_FILE or GOOGLE_SERVICE_ACCOUNT_KEY_JSON is required when USE_GOOGLE_DRIVE_CHECK=true.');
    }

    // Replaced by the single LISTEN_ADDR; fail loudly instead of silently listening elsewhere.
    for (const old of ['WEBHOOK_PORT', 'API_PORT']) {
        if (optional(old)) throw new Error(`Env ${old} is no longer used; set LISTEN_ADDR (e.g. :8080) instead.`);
    }
    const http = parseListenAddr(optional('LISTEN_ADDR') ?? ':8080');

    const apiKey = optional('API_KEY');
    if (apiKey && !isValidKey(apiKey)) {
        throw new Error('Env API_KEY must be base64 of at least 32 bytes (e.g. `openssl rand -base64 32`).');
    }
    const api: Config['api'] = apiKey ? { enabled: true, apiKey } : { enabled: false };

    let webhookRelay: Config['webhookRelay'] = { enabled: false };
    if (process.env.USE_WEBHOOK_RELAY === 'true') {
        const publicBaseUrl = optional('WEBHOOK_PUBLIC_BASE_URL');
        if (!publicBaseUrl) throw new Error('Env WEBHOOK_PUBLIC_BASE_URL is required when USE_WEBHOOK_RELAY=true.');
        webhookRelay = { enabled: true, publicBaseUrl };
    }

    let mentionQa: Config['mentionQa'] = { enabled: false };
    if (process.env.USE_MENTION_QA === 'true') {
        const llmApiKey = optional('MENTION_QA_LLM_API_KEY') ?? optional('LLM_API_KEY');
        if (!llmApiKey) {
            throw new Error('Env MENTION_QA_LLM_API_KEY (or LLM_API_KEY) is required when USE_MENTION_QA=true.');
        }
        mentionQa = {
            enabled: true,
            llmBaseUrl: (optional('MENTION_QA_LLM_BASE_URL') ?? 'https://llm.winlab.tw/v1').replace(/\/+$/, ''),
            llmApiKey,
            llmMainModel: optional('MENTION_QA_LLM_MAIN_MODEL') ?? 'qwen4-35b-a3b-fp8',
            llmFastModel: optional('MENTION_QA_LLM_FAST_MODEL') ?? 'qwen3.8-flash-next',
            llmOcrModel: optional('MENTION_QA_LLM_OCR_MODEL') ?? 'mineru-standard',
            wikiUrl: (optional('MENTION_QA_WIKI_URL') ?? 'https://wiki.cmsrobotics.org').replace(/\/+$/, ''),
            wikiToken: optional('MENTION_QA_WIKI_TOKEN') ?? optional('WIKI_CMSROBOTICS_TOKEN'),
            wikiSiteId: optional('MENTION_QA_WIKI_SITE_ID') ?? 'aac938dd-f733-4029-9386-b7814c761a7c',
            bambuWikiUrl: (optional('MENTION_QA_BAMBU_WIKI_URL') ?? 'https://wiki.bambulab.com').replace(/\/+$/, ''),
            defaultTargets: (optional('MENTION_QA_DEFAULT_TARGETS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
            maxToolRounds: parseIntInRange(optional('MENTION_QA_MAX_TOOL_ROUNDS'), 4, 1, 15, 'MENTION_QA_MAX_TOOL_ROUNDS'),
            deepSearchMaxRounds: parseIntInRange(optional('MENTION_QA_DEEP_SEARCH_MAX_ROUNDS'), 6, 1, 20, 'MENTION_QA_DEEP_SEARCH_MAX_ROUNDS'),
            detailsMode: parseDetailsMode(optional('MENTION_QA_DETAILS_MODE')),
            triageReasoningEffort: parseReasoningEffort(optional('MENTION_QA_TRIAGE_REASONING_EFFORT'), 'none', 'MENTION_QA_TRIAGE_REASONING_EFFORT'),
            agentReasoningEffort: parseReasoningEffort(optional('MENTION_QA_AGENT_REASONING_EFFORT'), 'low', 'MENTION_QA_AGENT_REASONING_EFFORT'),
            detailsReasoningEffort: parseReasoningEffort(optional('MENTION_QA_DETAILS_REASONING_EFFORT'), 'none', 'MENTION_QA_DETAILS_REASONING_EFFORT'),
            toolTimeoutMs: parseIntInRange(optional('MENTION_QA_TOOL_TIMEOUT_MS'), 12000, 1000, 120000, 'MENTION_QA_TOOL_TIMEOUT_MS'),
            ocrTimeoutMs: parseIntInRange(optional('MENTION_QA_OCR_TIMEOUT_MS'), 35000, 1000, 180000, 'MENTION_QA_OCR_TIMEOUT_MS'),
            dailySyncEnabled: process.env.MENTION_QA_DAILY_SYNC_ENABLED !== 'false',
            dailySyncHour: parseIntInRange(optional('MENTION_QA_DAILY_SYNC_HOUR'), 4, 0, 23, 'MENTION_QA_DAILY_SYNC_HOUR'),
            dailySyncMinute: parseIntInRange(optional('MENTION_QA_DAILY_SYNC_MINUTE'), 0, 0, 59, 'MENTION_QA_DAILY_SYNC_MINUTE'),
            dailySyncTimeZone: optional('MENTION_QA_DAILY_SYNC_TIMEZONE') ?? 'Asia/Taipei',
        };
    }

    return {
        slack: {
            botToken: required('SLACK_BOT_TOKEN'),
            signingSecret: required('SLACK_SIGNING_SECRET'),
            appToken: required('SLACK_APP_TOKEN'),
            userToken: required('SLACK_USER_TOKEN'),
            logLevel: getBoltLogLevel(process.env.LOG_LEVEL),
        },
        db: {
            connString: required('DB_CONN_STRING'),
        },
        app: {
            fileSavePrefix: required('SLACK_FILE_SAVE_PREFIX'),
            autoJoinChannels: process.env.AUTO_JOIN_CHANNELS === 'true',
        },
        features: {
            useReactionCheck: process.env.USE_REACTION_CHECK === 'true',
            reactionUserIgnoreList: process.env.REACTION_USER_IGN_LIST
                ? process.env.REACTION_USER_IGN_LIST.split(',')
                : [],
            useGoogleDriveCheck,
            googleDriveAllowedSharedDriveIds: (process.env.GOOGLE_DRIVE_ALLOWED_SHARED_DRIVE_IDS || '').split(',').filter(Boolean),
            googleDriveAllowedFolderIds: (process.env.GOOGLE_DRIVE_ALLOWED_FOLDER_IDS || '').split(',').filter(Boolean),
            googleDriveAllowDomainSharing: process.env.GOOGLE_DRIVE_ALLOW_DOMAIN_SHARING === 'true',
            googleDriveMaxParentTraversalDepth: 10,
            googleDriveReportOnlyViolations: process.env.GOOGLE_DRIVE_REPORT_ONLY_VIOLATIONS !== 'false',
            googleDriveAuditChannel: optional('GOOGLE_DRIVE_AUDIT_CHANNEL'),
            googleDriveRecheckAllowed: parseRecheckAllowed(process.env.GOOGLE_DRIVE_RECHECK_ALLOWED),
            googleServiceAccountKeyFile: optional('GOOGLE_SERVICE_ACCOUNT_KEY_FILE'),
            googleServiceAccountKeyJson: optional('GOOGLE_SERVICE_ACCOUNT_KEY_JSON'),
        },
        http,
        build: {
            version: optional('APP_VERSION') ?? 'dev',
            commit: optional('APP_COMMIT') ?? 'unknown',
        },
        api,
        webhookRelay,
        mentionQa,
    };
}
