import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { SlackStorageModule } from './index';
import { checkSavedFile, createLimiter, downloadFile, expectedSize, filePathFor, safeFileName, tokenFor } from './files';

async function setup(t: TestContext, handler: (req: http.IncomingMessage, res: http.ServerResponse, n: number) => void) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'slack-files-'));
    let requests = 0;
    const server = http.createServer((req, res) => handler(req, res, ++requests));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await rm(dir, { recursive: true, force: true });
    });
    const waits: number[] = [];
    return {
        dir, waits,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/f`,
        dest: path.join(dir, 'F1', 'a.txt'),
        requests: () => requests,
        sleep: async (ms: number) => { waits.push(ms); },
    };
}

test('downloads with the token and leaves only the final file', async (t) => {
    let auth: string | undefined;
    const s = await setup(t, (req, res) => { auth = req.headers.authorization; res.end('good'); });
    await downloadFile(s.url, s.dest, { token: 'xoxb-1', expectedSize: 4 });
    assert.equal(auth, 'Bearer xoxb-1');
    assert.equal(await readFile(s.dest, 'utf8'), 'good');
    assert.deepEqual(await readdir(path.dirname(s.dest)), ['a.txt']);
});

test('waits for Retry-After on 429, backs off on 500, then succeeds', async (t) => {
    const s = await setup(t, (_req, res, n) => {
        if (n === 1) res.writeHead(429, { 'Retry-After': '7' }).end('ratelimited');
        else if (n === 2) res.writeHead(500).end('oops');
        else res.end('good');
    });
    await downloadFile(s.url, s.dest, { sleep: s.sleep });
    assert.deepEqual(s.waits, [7000, 2000]);
    assert.equal(await readFile(s.dest, 'utf8'), 'good');
});

test('retries a connection cut mid-body', async (t) => {
    const s = await setup(t, (_req, res, n) => {
        if (n > 1) return void res.end('good');
        res.writeHead(200, { 'Content-Length': '1000' });
        res.write('part');
        setTimeout(() => res.destroy(), 20);
    });
    await downloadFile(s.url, s.dest, { sleep: s.sleep });
    assert.equal(await readFile(s.dest, 'utf8'), 'good');
});

test('retries a stalled download', async (t) => {
    const s = await setup(t, (_req, res, n) => {
        if (n > 1) return void res.end('good');
        res.writeHead(200, { 'Content-Length': '1000' });
        res.write('part');
    });
    await downloadFile(s.url, s.dest, { sleep: s.sleep, idleTimeoutMs: 200 });
    assert.equal(s.requests(), 2);
    assert.equal(await readFile(s.dest, 'utf8'), 'good');
});

test('gives up after the last attempt and keeps the existing file', async (t) => {
    const s = await setup(t, (_req, res) => { res.end('short'); });
    const dest = path.join(s.dir, 'old.txt');
    await writeFile(dest, 'old');
    await assert.rejects(downloadFile(s.url, dest, { sleep: s.sleep, expectedSize: 9 }), /got 5 bytes, expected 9/);
    assert.equal(s.requests(), 4);
    assert.equal(await readFile(dest, 'utf8'), 'old');
    assert.deepEqual(await readdir(s.dir), ['old.txt']);
});

test('does not retry a 404 or the sign-in page', async (t) => {
    const s = await setup(t, (req, res) => {
        if (req.url === '/f') res.writeHead(404).end();
        else if (req.url === '/private') res.writeHead(302, { Location: '/?redir=%2Fprivate' }).end();
        else res.end('<html>sign in</html>');
    });
    await assert.rejects(downloadFile(s.url, s.dest, { sleep: s.sleep }), /HTTP 404/);
    await assert.rejects(downloadFile(new URL('/private', s.url).href, s.dest, { sleep: s.sleep }), /sign-in page/);
    assert.deepEqual(s.waits, []);
    assert.equal(await checkSavedFile(s.dest, undefined), 'missing');
});

test('limiter never exceeds its maximum and survives failures', async () => {
    const limit = createLimiter(3);
    let active = 0, peak = 0;
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => limit(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        if (i % 4 === 0) throw new Error('x');
    })));
    assert.equal(peak, 3);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 15);
});

test('safeFileName', () => {
    assert.equal(safeFileName('報告.pdf', 'F1'), '報告.pdf');
    assert.equal(safeFileName('../a/b.txt', 'F1'), '.._a_b.txt');
    for (const bad of ['', '.', '..', null, undefined]) assert.equal(safeFileName(bad, 'F1'), 'F1');
    const long = safeFileName('測'.repeat(90) + '.png', 'F1');
    assert.equal(long, '測'.repeat(83) + '.png');
    assert.ok(Buffer.byteLength(long) <= 255);
});

test('filePathFor, expectedSize and checkSavedFile', async (t) => {
    const s = await setup(t, (_req, res) => { res.end(); });
    assert.equal(filePathFor('/x', { user: 'U1' }, { id: 'F1', name: 'a' }), '/x/U1/F1/a');
    assert.equal(filePathFor('/x', { bot_id: 'B1' }, { id: 'F1', name: 'a' }), '/x/B1/F1/a');
    assert.equal(expectedSize({ id: 'F1', mode: 'hosted', size: 3 }), 3);
    assert.equal(expectedSize({ id: 'F1', mode: 'quip', size: 3 }), undefined);
    const f = path.join(s.dir, 'a');
    await writeFile(f, 'abc');
    assert.equal(await checkSavedFile(f, 3), 'ok');
    assert.equal(await checkSavedFile(f, 4), 'size_mismatch');
});

test('module saves files of any message subtype and logs skips and failures', async (t) => {
    const s = await setup(t, (req, res) => { req.url === '/bad' ? res.writeHead(404).end() : res.end('good'); });
    let onMessage: any;
    const app: any = {
        client: { token: 'xoxb-1' },
        use() { }, event() { },
        message(pattern: unknown, fn: unknown) { if (pattern === '') onMessage = fn; },
    };
    const collection: any = { insertOne: async () => { } };
    await new SlackStorageModule(app, collection, collection, collection, s.dir, 'xoxp-1').init();

    const logs: string[] = [];
    const log = (level: string) => (msg: string) => { logs.push(`${level} ${msg}`); };
    const logger = { debug() { }, warn: log('warn'), error: log('error') };
    await onMessage({
        logger,
        message: {
            subtype: 'thread_broadcast', user: 'U1', channel: 'C1', ts: '1.0', text: '',
            files: [
                { id: 'F1', name: 'x', mode: 'hosted', size: 4, url_private_download: new URL('/bad', s.url).href },
                { id: 'F2', name: 'b.txt', mode: 'hosted', size: 4, url_private_download: s.url },
                { id: 'F3', name: 'c', mode: 'external' },
            ],
        },
    });
    assert.equal(await readFile(path.join(s.dir, 'U1', 'F2', 'b.txt'), 'utf8'), 'good');
    assert.equal(logs.length, 2);
    assert.ok(logs.some((l) => l.startsWith('warn Skipped file F3')));
    assert.ok(logs.some((l) => l.startsWith('error Failed to save file F1')));
});

test('tokenFor only trusts Slack over https', () => {
    assert.equal(tokenFor('https://files.slack.com/files-pri/T1-F1/a', 'x'), 'x');
    for (const url of ['http://files.slack.com/a', 'https://evilslack.com/a', 'https://slack.com.evil.test/a']) {
        assert.equal(tokenFor(url, 'x'), undefined);
    }
});
