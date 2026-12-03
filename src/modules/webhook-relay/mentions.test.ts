import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MentionResolver } from './mentions';

const section = (...elements: unknown[]) => [{
    type: 'rich_text',
    elements: [{ type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements }] }],
}];
const inner = (blocks: any) => blocks[0].elements[0].elements[0].elements;

function setup(users: Record<string, string> = {}, opts: { fail?: boolean } = {}) {
    const calls: string[] = [];
    const clock = { t: 1_000_000 };
    const resolver = new MentionResolver({
        lookup: async (email) => {
            calls.push(email);
            if (opts.fail) throw Object.assign(new Error('x'), { code: 'slack_webapi_rate_limited_error' });
            return users[email] ?? null;
        },
        ttlMs: 1000,
        notFoundTtlMs: 100,
        errorTtlMs: 50,
        now: () => clock.t,
    });
    return { resolver, calls, clock };
}

test('resolves nested emails, keeps real IDs, replaces unknown with text', async () => {
    const { resolver } = setup({ 'alice@example.com': 'U111ABC' });
    const blocks = section(
        { type: 'text', text: 'hi', style: { bold: true } },
        { type: 'user', user_id: 'alice@example.com' },
        { type: 'user', user_id: 'W222DEF' },
        { type: 'user', user_id: 'ghost@example.com' },
    );
    const out = inner(await resolver.resolve(blocks));
    assert.deepEqual(out[0], { type: 'text', text: 'hi', style: { bold: true } });
    assert.deepEqual(out[1], { type: 'user', user_id: 'U111ABC' });
    assert.deepEqual(out[2], { type: 'user', user_id: 'W222DEF' });
    assert.deepEqual(out[3], { type: 'text', text: 'ghost' });
});

test('non-ID values without @ become text, never left as user', async () => {
    const { resolver, calls } = setup();
    const out = inner(await resolver.resolve(section({ type: 'user', user_id: 'bob' })));
    assert.deepEqual(out[0], { type: 'text', text: 'bob' });
    assert.equal(calls.length, 0);
});

test('does not mutate the input and returns it as-is when nothing to resolve', async () => {
    const { resolver } = setup({ 'a@x.com': 'U1' });
    const blocks = section({ type: 'user', user_id: 'a@x.com' });
    const snapshot = JSON.stringify(blocks);
    const out = await resolver.resolve(blocks);
    assert.equal(JSON.stringify(blocks), snapshot);
    assert.notEqual(out, blocks);
    const plain = section({ type: 'user', user_id: 'U1' });
    assert.equal(await resolver.resolve(plain), plain);
});

test('dedupes lookups within a payload, case-insensitively', async () => {
    const { resolver, calls } = setup({ 'a@x.com': 'U1' });
    const out = inner(await resolver.resolve(section(
        { type: 'user', user_id: 'a@x.com' },
        { type: 'user', user_id: 'A@X.com' },
    )));
    assert.deepEqual(calls, ['a@x.com']);
    assert.equal(out[1].user_id, 'U1');
});

test('caches hits until the TTL', async () => {
    const { resolver, calls, clock } = setup({ 'a@x.com': 'U1' });
    const b = section({ type: 'user', user_id: 'a@x.com' });
    await resolver.resolve(b);
    clock.t += 999;
    await resolver.resolve(b);
    assert.equal(calls.length, 1);
    clock.t += 2;
    await resolver.resolve(b);
    assert.equal(calls.length, 2);
});

test('negative results expire sooner than hits', async () => {
    const users: Record<string, string> = {};
    const { resolver, calls, clock } = setup(users);
    const b = section({ type: 'user', user_id: 'new@x.com' });
    assert.deepEqual(inner(await resolver.resolve(b))[0], { type: 'text', text: 'new' });
    clock.t += 50;
    await resolver.resolve(b);
    assert.equal(calls.length, 1);
    clock.t += 51;
    await resolver.resolve(b);
    assert.equal(calls.length, 2);
});

test('lookup errors fall back to text, are not cached long and never reach the log with the email', async () => {
    const reasons: string[] = [];
    const resolver = new MentionResolver({
        lookup: async () => { throw Object.assign(new Error('boom'), { code: 'slack_webapi_rate_limited_error' }); },
        errorTtlMs: 50,
        onError: (r) => reasons.push(r),
    });
    const out = inner(await resolver.resolve(section({ type: 'user', user_id: 'a@x.com' })));
    assert.deepEqual(out[0], { type: 'text', text: 'a' });
    assert.deepEqual(reasons, ['slack_webapi_rate_limited_error']);
});

test('a lookup returning a non-Slack ID is treated as not found', async () => {
    const { resolver } = setup({ 'a@x.com': 'not-an-id' });
    const out = inner(await resolver.resolve(section({ type: 'user', user_id: 'a@x.com' })));
    assert.deepEqual(out[0], { type: 'text', text: 'a' });
});

test('walks attachments blocks too', async () => {
    const { resolver } = setup({ 'a@x.com': 'U1' });
    const attachments = [{ color: '#fff', blocks: section({ type: 'user', user_id: 'a@x.com' }) }];
    const out: any = await resolver.resolve(attachments);
    assert.equal(inner(out[0].blocks)[0].user_id, 'U1');
});

test('fallback text keeps only the style keys a text element accepts', async () => {
    const { resolver } = setup();
    const out = inner(await resolver.resolve(section(
        { type: 'user', user_id: 'a@x.com', style: { bold: true, highlight: true, unlink: true } },
        { type: 'user', user_id: 'b@x.com', style: { highlight: true } },
    )));
    assert.deepEqual(out[0], { type: 'text', text: 'a', style: { bold: true } });
    assert.deepEqual(out[1], { type: 'text', text: 'b' });
});

test('caps distinct lookups per payload; the rest become text', async () => {
    const calls: string[] = [];
    const resolver = new MentionResolver({
        lookup: async (e) => { calls.push(e); return 'U1'; },
        maxLookups: 2,
    });
    const out = inner(await resolver.resolve(section(
        { type: 'user', user_id: 'a@x.com' },
        { type: 'user', user_id: 'b@x.com' },
        { type: 'user', user_id: 'c@x.com' },
    )));
    assert.equal(calls.length, 2);
    assert.equal(out[0].type, 'user');
    assert.deepEqual(out[2], { type: 'text', text: 'c' });
});

test('concurrent resolves share one in-flight lookup', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const resolver = new MentionResolver({
        lookup: async (e) => { calls.push(e); await gate; return 'U1'; },
    });
    const b = section({ type: 'user', user_id: 'a@x.com' });
    const p1 = resolver.resolve(b);
    const p2 = resolver.resolve(b);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls.length, 1);
    assert.equal(inner(r1)[0].user_id, 'U1');
    assert.equal(inner(r2)[0].user_id, 'U1');
});
