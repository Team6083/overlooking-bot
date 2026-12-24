import 'dotenv/config';
import { connectDb } from '../db';
import { checkSavedFile, createLimiter, downloadFile, expectedSize, filePathFor, MAX_CONCURRENT_DOWNLOADS, SlackFile, tokenFor } from '../modules/slack-storage/files';

// Lists files of stored messages that are missing on disk or have the wrong size.
// Usage: npx ts-node src/scripts/backfill-files.ts [--download]
// Without --download nothing is changed. With it, the listed files are downloaded again.

function required(name: string): string {
    const val = process.env[name];
    if (!val) throw new Error(`Env ${name} is required.`);
    return val;
}

type StoredMessage = { ts: string; channel: string; user?: string; bot_id?: string; files: SlackFile[] };

export async function scanFiles(prefix: string, messages: AsyncIterable<StoredMessage> | Iterable<StoredMessage>) {
    const seen = new Set<string>();
    const withoutUrl = new Map<string, string>();
    const todo: { file: SlackFile; filePath: string; label: string }[] = [];
    const count = { ok: 0, missing: 0, size_mismatch: 0, no_url: 0 };

    for await (const message of messages) {
        for (const file of message.files) {
            const filePath = filePathFor(prefix, message, file);
            if (seen.has(filePath)) continue;

            const state = await checkSavedFile(filePath, expectedSize(file));
            const label = `${file.id} ${JSON.stringify(file.name ?? '')} (message ${message.ts} @ ${message.channel})`;
            if (state !== 'ok' && !file.url_private_download) {
                // A later message may contain a download URL for this path.
                withoutUrl.set(filePath, `no_url ${label} mode=${file.mode ?? 'unknown'}`);
                continue;
            }
            seen.add(filePath);
            withoutUrl.delete(filePath);
            count[state]++;
            if (state !== 'ok') {
                console.log(`${state} ${label} -> ${filePath}`);
                todo.push({ file, filePath, label });
            }
        }
    }
    count.no_url = withoutUrl.size;
    for (const line of withoutUrl.values()) console.log(line);
    return { todo, count };
}

async function main() {
    const args = process.argv.slice(2);
    const unknown = args.find((a) => a !== '--download');
    if (unknown) throw new Error(`Unknown argument ${unknown}.`);
    const download = args.includes('--download');
    const prefix = required('SLACK_FILE_SAVE_PREFIX');
    const token = download ? required('SLACK_BOT_TOKEN') : undefined;

    const { client, collections } = await connectDb(required('DB_CONN_STRING'));
    try {
        const limit = createLimiter(MAX_CONCURRENT_DOWNLOADS);
        const cursor = collections.messages.find<StoredMessage>(
            { 'files.0': { $exists: true } },
            { projection: { ts: 1, channel: 1, user: 1, bot_id: 1, files: 1 } },
        );
        const { todo, count } = await scanFiles(prefix, cursor);
        const total = count.ok + count.missing + count.size_mismatch + count.no_url;
        console.log(`Checked ${total} files: ok=${count.ok} missing=${count.missing} size_mismatch=${count.size_mismatch} no_url=${count.no_url}`);

        if (!download) {
            if (todo.length) console.log('Nothing was downloaded; add --download to fetch them.');
            return;
        }

        let saved = 0, failed = 0;
        await Promise.all(todo.map(({ file, filePath, label }) => limit(async () => {
            try {
                const url = file.url_private_download!;
                await downloadFile(url, filePath, { token: tokenFor(url, token), expectedSize: expectedSize(file) });
                saved++;
                console.log(`saved ${label}`);
            } catch (err: any) {
                failed++;
                console.error(`failed ${label}: ${err?.message ?? err}`);
            }
        })));
        console.log(`Done. saved=${saved} failed=${failed}`);
        if (failed) process.exitCode = 1;
    } finally {
        await client.close();
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
