import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { scanFiles } from './backfill-files';

test('backfill selects a later download URL and counts each path once', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'backfill-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const message = { user: 'U1', channel: 'C1', ts: '1.0' };
    const file = { id: 'F1', name: 'file.txt' };
    const available = { ...file, url_private_download: 'https://files.slack.com/file.txt' };
    const unavailable = { id: 'F2', name: 'other.txt' };

    const { todo, count } = await scanFiles(dir, [
        { ...message, files: [file, unavailable] },
        { ...message, ts: '2.0', files: [available, unavailable] },
        { ...message, ts: '3.0', files: [file, available] },
    ]);
    assert.deepEqual(count, { ok: 0, missing: 1, size_mismatch: 0, no_url: 1 });
    assert.deepEqual(todo.map(entry => entry.file), [available]);
});
