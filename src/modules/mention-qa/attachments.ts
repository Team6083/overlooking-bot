import path from 'node:path';
import { tokenFor } from '../slack-storage/files';
import { isSafePublicUrl, readFetchBodyWithLimit } from './html';
import type { MentionQaStore } from './store';
import type { AttachmentBatch, AttachmentKind, ProcessedAttachment, SlackFileInput } from './types';

const IMAGE_MIMES: Record<string, string> = {
    'image/png': 'image/png',
    'image/jpeg': 'image/jpeg',
    'image/jpg': 'image/jpeg',
    'image/webp': 'image/webp',
    'image/gif': 'image/gif',
};

const IMAGE_EXT_MIMES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
};

const TEXT_EXTENSIONS = new Set([
    '.txt', '.md', '.log', '.py', '.java', '.cpp', '.c', '.h', '.hpp',
    '.js', '.ts', '.json', '.yaml', '.yml', '.csv', '.xml', '.ini', '.cfg',
]);

const UNSUPPORTED_NOTE = '不支援直接解析此格式，若為切片／CAD／影片建議截圖或匯出 PDF 再上傳';
const MAX_ATTACHMENTS = 3;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_PDF_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_EXTRACTED_CHARS = 10_000;
const IMAGE_THUMB_PREFER_BYTES = 3_500_000;

function parseNum(v: string | null): number | undefined {
    if (v === null || v.trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}

export function detectImageMagic(raw: Buffer): string | null {
    if (raw.length >= 8 && raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return 'image/png';
    }
    if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xd8) {
        return 'image/jpeg';
    }
    if (raw.length >= 6) {
        const hdr = raw.subarray(0, 6).toString('ascii');
        if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif';
    }
    if (raw.length >= 12 && raw.subarray(0, 4).toString('ascii') === 'RIFF' && raw.subarray(8, 12).toString('ascii') === 'WEBP') {
        return 'image/webp';
    }
    return null;
}

export function isSlackLoginHtml(raw: Buffer, contentType: string, allowHtml: boolean): boolean {
    const ct = contentType.split(';', 1)[0].trim().toLowerCase();
    if (!allowHtml && ct === 'text/html') return true;
    const head = raw.subarray(0, 4096).toString('utf8').toLowerCase();
    if ((head.includes('<!doctype html') || head.includes('<html')) && head.includes('slack')) {
        return head.includes('sign in') || head.includes('signin') || head.includes('oauth') || head.includes('workspace');
    }
    return false;
}

function classifyFile(name: string, mimetype: string): { kind: AttachmentKind; normMime: string } {
    const ext = path.extname(name || '').toLowerCase();
    const mime = (mimetype || '').split(';', 1)[0].trim().toLowerCase();
    if (IMAGE_MIMES[mime]) return { kind: 'image', normMime: IMAGE_MIMES[mime] };
    if (IMAGE_EXT_MIMES[ext]) return { kind: 'image', normMime: IMAGE_EXT_MIMES[ext] };
    if (mime === 'application/pdf' || ext === '.pdf') return { kind: 'pdf', normMime: 'application/pdf' };
    if (mime.startsWith('text/') || mime === 'application/json' || TEXT_EXTENSIONS.has(ext)) {
        return { kind: 'text', normMime: mime || 'text/plain' };
    }
    return { kind: 'unsupported', normMime: mime || 'application/octet-stream' };
}

function truncateText(text: string, maxChars = MAX_EXTRACTED_CHARS): string {
    const cleaned = text.trim();
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars)}\n\n...（內容已截斷，總長 ${cleaned.length} 字元）`;
}

export function attachmentTriageSummary(batch: AttachmentBatch): string {
    const lines: string[] = [];
    batch.items.forEach((item, i) => {
        const label = item.kind === 'image' ? '圖片／截圖'
            : item.kind === 'pdf' ? 'PDF 文件'
            : item.kind === 'text' ? '文字／程式／紀錄檔'
            : '未支援格式';
        lines.push(`${i + 1}. [${label}] ${item.name}${item.note ? `（${item.note}）` : ''}`);
        if (item.extractedText) {
            lines.push(`   摘要內容：\n${item.extractedText.trim().slice(0, 800)}`);
        }
    });
    for (const w of batch.warnings) lines.push(`- 注意：${w}`);
    return lines.join('\n').trim();
}

export function attachmentAgentContext(batch: AttachmentBatch): string {
    const sections: string[] = [];
    if (batch.items.length) sections.push('## 使用者上傳的附件');
    batch.items.forEach((item, i) => {
        const idx = i + 1;
        if (item.kind === 'image') {
            sections.push(
                item.imageDataUrl
                    ? `### 附件 ${idx}：${item.name}（圖片，已附加影像供檢視）${item.note ? `\n> ${item.note}` : ''}`
                    : `### 附件 ${idx}：${item.name}（圖片讀取失敗）${item.note ? `\n> ${item.note}` : ''}`,
            );
        } else if (item.kind === 'pdf') {
            const mode = item.ocrUsed ? 'MinerU OCR' : 'PDF 文字';
            sections.push(`### 附件 ${idx}：${item.name}（PDF，${mode}）`);
            if (item.note) sections.push(`> ${item.note}`);
            sections.push(item.extractedText || '_未能從 PDF 擷取到文字內容。_');
        } else if (item.kind === 'text') {
            sections.push(`### 附件 ${idx}：${item.name}（文字／程式檔）`);
            if (item.note) sections.push(`> ${item.note}`);
            sections.push(item.extractedText ? `\`\`\`\n${item.extractedText}\n\`\`\`` : '_檔案為空。_');
        } else {
            sections.push(`### 附件 ${idx}：${item.name}（未支援格式 \`${item.mimetype}\`）\n> ${item.note || UNSUPPORTED_NOTE}`);
        }
    });
    if (batch.warnings.length) {
        sections.push(`### 附件處理提示\n${batch.warnings.map((w) => `- ${w}`).join('\n')}`);
    }
    return sections.join('\n\n').trim();
}

export interface AttachmentProcessorOptions {
    slackBotToken: string | undefined;
    llmBaseUrl: string;
    llmApiKey: string;
    llmOcrModel: string;
    ocrTimeoutMs: number;
    store?: MentionQaStore;
    fetchImpl?: typeof fetch;
    isSafeUrlFn?: (rawUrl: string) => Promise<{ ok: boolean; reason: string }>;
}

function safeTokenFor(url: string, token: string | undefined): string | undefined {
    try {
        return tokenFor(url, token);
    } catch {
        return undefined;
    }
}

export class SlackAttachmentProcessor {
    private fetchFn: typeof fetch;
    private isSafeUrlFn: (rawUrl: string) => Promise<{ ok: boolean; reason: string }>;

    constructor(private opts: AttachmentProcessorOptions) {
        this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
        this.isSafeUrlFn = opts.isSafeUrlFn ?? isSafePublicUrl;
    }

    async ocrBytes(raw: Buffer, mimetype: string, isPdf: boolean): Promise<string> {
        if (!raw.length || !this.opts.llmApiKey) return '';
        const b64 = raw.toString('base64');
        const document = isPdf
            ? { type: 'document_url', document_url: `data:application/pdf;base64,${b64}` }
            : { type: 'image_url', image_url: `data:${IMAGE_MIMES[mimetype] ?? 'image/png'};base64,${b64}` };

        const resp = await this.fetchFn(`${this.opts.llmBaseUrl.replace(/\/+$/, '')}/ocr`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.opts.llmApiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model: this.opts.llmOcrModel, document }),
            signal: AbortSignal.timeout(this.opts.ocrTimeoutMs),
        });
        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            throw new Error(`OCR HTTP ${resp.status}: ${errBody.slice(0, 240)}`);
        }
        const data = (await resp.json()) as {
            pages?: Array<{ index?: number; markdown?: string }>;
            usage_info?: { pages_processed?: number };
        };
        const pages = data.pages ?? [];

        if (this.opts.store) {
            try {
                const pagesProcessed = Number(data.usage_info?.pages_processed ?? pages.length) || 0;
                const cost = parseNum(resp.headers.get('x-litellm-response-cost')) ?? 0;
                await this.opts.store.logLlmUsage({
                    model: this.opts.llmOcrModel,
                    stage: 'ocr',
                    ocrPages: pagesProcessed,
                    costUsd: cost,
                });
                const spend = parseNum(resp.headers.get('x-litellm-key-spend'));
                const maxBudget = parseNum(resp.headers.get('x-litellm-key-max-budget'));
                const rpmLimit = parseNum(resp.headers.get('x-litellm-key-rpm-limit'));
                const tpmLimit = parseNum(resp.headers.get('x-litellm-key-tpm-limit'));
                if (spend !== undefined || maxBudget !== undefined || rpmLimit !== undefined || tpmLimit !== undefined) {
                    await this.opts.store.saveBudgetSnapshot({ spend, maxBudget, rpmLimit, tpmLimit });
                }
            } catch (err) {
                console.warn('Failed to log OCR usage:', err);
            }
        }

        const multi = pages.length > 1;
        const parts: string[] = [];
        pages.forEach((p, idx) => {
            const md = String(p.markdown ?? '').trim();
            if (!md) return;
            parts.push(multi ? `--- 第 ${Number(p.index ?? idx) + 1} 頁 ---\n${md}` : md);
        });
        return parts.join('\n\n').trim();
    }

    private pickDownloadUrl(file: SlackFileInput, kind: AttachmentKind): { url: string; isThumbnail: boolean } {
        if (kind === 'image' && (file.size ?? 0) > IMAGE_THUMB_PREFER_BYTES) {
            for (const url of [file.thumb_1024, file.thumb_960, file.thumb_720]) {
                if (url?.trim()) return { url: url.trim(), isThumbnail: true };
            }
        }
        return { url: (file.url_private_download || file.url_private || '').trim(), isThumbnail: false };
    }

    private async downloadSlackFile(
        url: string,
        allowHtml: boolean,
        limits: { maxBytes: number; mode: 'reject' | 'truncate' },
    ): Promise<{ raw?: Buffer; truncated?: boolean; tooLarge?: boolean; missingScope: boolean }> {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return { missingScope: false };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { missingScope: false };
        }
        const isSlackHost = Boolean(safeTokenFor(url, 'check'));
        if (!isSlackHost) {
            const check = await this.isSafeUrlFn(url);
            if (!check.ok) {
                console.warn(`mention-qa skipped unsafe attachment URL (${parsed.hostname}): ${check.reason}`);
                return { missingScope: false };
            }
        }
        const token = safeTokenFor(url, this.opts.slackBotToken);
        const resp = await this.fetchFn(url, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            redirect: 'follow',
            signal: AbortSignal.timeout(25_000),
        });
        if (resp.status === 401 || resp.status === 403) {
            await resp.body?.cancel().catch(() => {});
            return { missingScope: isSlackHost };
        }
        if (!resp.ok) {
            await resp.body?.cancel().catch(() => {});
            return { missingScope: false };
        }
        if (resp.redirected) {
            try {
                if (new URL(resp.url).searchParams.has('redir')) {
                    await resp.body?.cancel().catch(() => {});
                    return { missingScope: true };
                }
            } catch {
                // ignore malformed resp.url
            }
        }
        const contentLength = parseNum(resp.headers.get('content-length'));
        if (limits.mode === 'reject' && contentLength !== undefined && contentLength > limits.maxBytes) {
            await resp.body?.cancel().catch(() => {});
            return { tooLarge: true, missingScope: false };
        }
        const ct = resp.headers.get('content-type') ?? '';
        const body = await readFetchBodyWithLimit(resp, limits.maxBytes, limits.mode);
        if (body.tooLarge) return { tooLarge: true, missingScope: false };
        if (isSlackLoginHtml(body.raw, ct, allowHtml)) return { missingScope: true };
        return { raw: body.raw, truncated: body.truncated, missingScope: false };
    }

    async processSlackFiles(files: SlackFileInput[]): Promise<AttachmentBatch> {
        const batch: AttachmentBatch = { items: [], missingFilesScope: false, warnings: [] };
        if (!files.length) return batch;

        const selected = files.slice(0, MAX_ATTACHMENTS);
        if (files.length > MAX_ATTACHMENTS) {
            batch.warnings.push(`一次最多處理 ${MAX_ATTACHMENTS} 個附件，已略過其餘 ${files.length - MAX_ATTACHMENTS} 個檔案。`);
        }

        for (const f of selected) {
            const fileId = String(f.id ?? '');
            const name = String(f.name || f.title || 'attachment');
            const { kind, normMime } = classifyFile(name, String(f.mimetype ?? ''));

            if (kind === 'unsupported') {
                batch.items.push({ fileId, name, mimetype: normMime, kind: 'unsupported', note: UNSUPPORTED_NOTE });
                continue;
            }

            const { url, isThumbnail } = this.pickDownloadUrl(f, kind);
            if (!url) {
                batch.warnings.push(`附件「${name}」缺少下載連結，已略過。`);
                continue;
            }

            if (kind === 'pdf' && typeof f.size === 'number' && f.size > MAX_PDF_BYTES) {
                batch.items.push({
                    fileId,
                    name,
                    mimetype: normMime,
                    kind: 'unsupported',
                    note: `PDF 檔案過大（超過 ${MAX_PDF_BYTES / (1024 * 1024)} MB 上限）`,
                });
                continue;
            }
            if (kind === 'image' && !isThumbnail && typeof f.size === 'number' && f.size > MAX_IMAGE_BYTES) {
                batch.items.push({
                    fileId,
                    name,
                    mimetype: normMime,
                    kind: 'unsupported',
                    note: `圖片檔案過大（超過 ${MAX_IMAGE_BYTES / (1024 * 1024)} MB 上限）`,
                });
                continue;
            }

            const limits = kind === 'pdf'
                ? { maxBytes: MAX_PDF_BYTES, mode: 'reject' as const }
                : kind === 'image'
                    ? { maxBytes: MAX_IMAGE_BYTES, mode: 'reject' as const }
                    : { maxBytes: MAX_TEXT_BYTES, mode: 'truncate' as const };

            const allowHtml = ['.html', '.htm'].includes(path.extname(name).toLowerCase());
            let dl: { raw?: Buffer; truncated?: boolean; tooLarge?: boolean; missingScope: boolean };
            try {
                dl = await this.downloadSlackFile(url, allowHtml, limits);
            } catch (err) {
                console.warn(`mention-qa attachment download failed for ${name}:`, err);
                batch.warnings.push(`下載附件「${name}」失敗。`);
                continue;
            }

            if (dl.tooLarge) {
                const limitMb = kind === 'pdf' ? MAX_PDF_BYTES / (1024 * 1024) : MAX_IMAGE_BYTES / (1024 * 1024);
                const label = kind === 'pdf' ? 'PDF' : '圖片';
                batch.items.push({
                    fileId,
                    name,
                    mimetype: normMime,
                    kind: 'unsupported',
                    note: `${label} 檔案過大（超過 ${limitMb} MB 上限）`,
                });
                continue;
            }
            if (dl.missingScope) {
                batch.missingFilesScope = true;
                batch.warnings.push(`無法下載附件「${name}」（Slack App 缺少 \`files:read\` 權限）。`);
                continue;
            }
            if (!dl.raw) {
                batch.warnings.push(`下載附件「${name}」失敗。`);
                continue;
            }

            batch.items.push(await this.buildFromBytes(fileId, name, normMime, kind, dl.raw, dl.truncated));
        }
        return batch;
    }

    async buildFromBytes(
        fileId: string,
        name: string,
        mimetype: string,
        kind: AttachmentKind,
        raw: Buffer,
        truncated = false,
    ): Promise<ProcessedAttachment> {
        if (kind === 'image') {
            if (raw.length > MAX_IMAGE_BYTES) {
                return { fileId, name, mimetype, kind: 'unsupported', note: `圖片檔案過大（超過 ${MAX_IMAGE_BYTES / (1024 * 1024)} MB 上限）` };
            }
            const detected = detectImageMagic(raw);
            if (!detected) {
                return { fileId, name, mimetype, kind: 'unsupported', note: '無法確認為有效圖片格式（PNG/JPEG/WEBP/GIF）' };
            }
            return {
                fileId,
                name,
                mimetype: detected,
                kind: 'image',
                imageDataUrl: `data:${detected};base64,${raw.toString('base64')}`,
                rawBytes: raw,
            };
        }
        if (kind === 'pdf') {
            if (raw.length > MAX_PDF_BYTES) {
                return { fileId, name, mimetype, kind: 'unsupported', note: `PDF 檔案過大（超過 ${MAX_PDF_BYTES / (1024 * 1024)} MB 上限）` };
            }
            if (raw.subarray(0, 4).toString('ascii') !== '%PDF') {
                return { fileId, name, mimetype, kind: 'unsupported', note: '檔案內容並非有效 PDF 格式' };
            }
            let text = '';
            let ocrUsed = false;
            try {
                text = truncateText(await this.ocrBytes(raw, 'application/pdf', true));
                ocrUsed = Boolean(text);
            } catch (err) {
                console.warn(`MinerU PDF OCR failed for ${name}:`, err);
            }
            return {
                fileId,
                name,
                mimetype: 'application/pdf',
                kind: 'pdf',
                extractedText: text,
                ocrUsed,
                note: text ? '' : '無法讀取 PDF 文字內容，可能是加密、空白檔案或 OCR 暫時無法連線',
            };
        }
        if (kind === 'text') {
            const clipped = raw.subarray(0, MAX_TEXT_BYTES);
            return {
                fileId,
                name,
                mimetype,
                kind: 'text',
                extractedText: truncateText(clipped.toString('utf8')),
                note: (truncated || raw.length > MAX_TEXT_BYTES) ? `檔案超過 ${MAX_TEXT_BYTES / 1024} KB，僅讀取前段內容` : '',
            };
        }
        return { fileId, name, mimetype, kind: 'unsupported', note: UNSUPPORTED_NOTE };
    }
}
