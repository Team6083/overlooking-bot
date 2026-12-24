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
        const seen = new Set<string>();
        const todo: { file: SlackFile; filePath: string; label: string }[] = [];
        const count = { ok: 0, missing: 0, size_mismatch: 0, no_url: 0 };

        const cursor = collections.messages.find(
            { 'files.0': { $exists: true } },
            { projection: { ts: 1, channel: 1, user: 1, bot_id: 1, files: 1 } },
        );
        for await (const message of cursor) {
            for (const file of message.files as SlackFile[]) {
                const filePath = filePathFor(prefix, { user: message.user, bot_id: message.bot_id }, file);
                if (seen.has(filePath)) continue;
                seen.add(filePath);

                const state = await checkSavedFile(filePath, expectedSize(file));
                if (state === 'ok') {
                    count.ok++;
                    continue;
                }
                const label = `${file.id} ${JSON.stringify(file.name ?? '')} (message ${message.ts} @ ${message.channel})`;
                if (!file.url_private_download) {
                    count.no_url++;
                    console.log(`no_url ${label} mode=${file.mode ?? 'unknown'}`);
                    continue;
                }
                count[state]++;
                console.log(`${state} ${label} -> ${filePath}`);
                todo.push({ file, filePath, label });
            }
        }
        console.log(`Checked ${seen.size} files: ok=${count.ok} missing=${count.missing} size_mismatch=${count.size_mismatch} no_url=${count.no_url}`);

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

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
