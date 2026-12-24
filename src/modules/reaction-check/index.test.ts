import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReactionCheckModule } from './index';
import { mentionChunks, parseMentions } from './core';

test('parseMentions reads text, labels and broadcasts', () => {
    const m = parseMentions({ text: 'hi <@U1> <@W2|bob> <!subteam^S1|@team> <!here|here> <#C1|general>' });
    assert.deepEqual([...m.users], ['U1', 'W2']);
    assert.deepEqual([...m.userGroups], ['S1']);
    assert.equal(m.broadcast, true);
    assert.equal(parseMentions({ text: 'plain &lt;!channel&gt; @channel' }).broadcast, false);
});

test('parseMentions reads blocks', () => {
    const m = parseMentions({ text: 'fallback', blocks: [
        { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
            { type: 'user', user_id: 'U1' }, { type: 'usergroup', usergroup_id: 'S1' }, { type: 'broadcast', range: 'channel' },
        ] }] },
        { type: 'section', text: { type: 'mrkdwn', text: '<@U2>' } },
        { type: 'section', text: { type: 'plain_text', text: '<@U3>' } },
    ] });
    assert.deepEqual([...m.users], ['U1', 'U2']);
    assert.deepEqual([...m.userGroups], ['S1']);
    assert.equal(m.broadcast, true);
});

test('mentionChunks respects the length limit', () => {
    assert.deepEqual(mentionChunks([]), []);
    assert.deepEqual(mentionChunks(['U1', 'U2', 'U3'], 12), ['<@U1>, <@U2>', '<@U3>']);
});

/** Runs the shortcut on `message` in a workspace of U1-U5 (U5 ignored) and returns the final modal's text. */
async function run(message: any, opts: { groupError?: string; threadTs?: string } = {}) {
    let handler: any;
    const calls: string[] = [];
    let view: any;
    const client = {
        users: { list: async ({ limit, cursor }: { limit: number; cursor?: string }) => {
            assert.equal(limit, 200);
            if (!cursor) return { members: [{ id: 'U1' }], response_metadata: { next_cursor: 'workspace-page-2' } };
            assert.equal(cursor, 'workspace-page-2');
            return { members: [{ id: 'U2' }, { id: 'U3' }, { id: 'U4' }, { id: 'U5' }, { id: 'UBOT', is_bot: true }] };
        } },
        views: {
            open: async () => { calls.push('open'); return { view: { id: 'V1' } }; },
            update: async (a: any) => { assert.equal(a.view_id, 'V1'); view = a.view; },
        },
        conversations: {
            history: async () => { calls.push('history'); return { messages: [{ ts: '2', ...message }] }; },
            replies: async () => { calls.push('replies'); return { messages: [{ ts: '1', text: '<@U4>' }, { ts: '2', ...message }] }; },
            members: async ({ cursor }: any) => cursor
                ? { members: ['U2', 'UBOT'] }
                : { members: ['U1', 'U5'], response_metadata: { next_cursor: 'next' } },
        },
        usergroups: { users: { list: async () => {
            if (opts.groupError) throw Object.assign(new Error('x'), { data: { error: opts.groupError } });
            return { users: ['U2', 'U3'] };
        } } },
    };
    const app = { client, shortcut: (_: string, h: any) => { handler = h; } };
    await new ReactionCheckModule(app as any, ['U5']).init();
    const payload = { type: 'message_action', channel: { id: 'C1' }, message: { ts: '2', thread_ts: opts.threadTs } };
    await handler({ shortcut: { trigger_id: 'T' }, payload, client, ack: async () => {}, logger: { error() {} } });
    assert.equal(calls[0], 'open');
    const text: string = view.blocks.map((b: any) => b.text?.text ?? '').join('\n');
    return { text, calls, listed: [...text.matchAll(/<@(\w+)>/g)].map((m) => m[1]) };
}

test('no mention: checks everyone except ignored users and bots', async () => {
    const { listed } = await run({ text: 'hi', reactions: [{ users: ['U1'] }] });
    assert.deepEqual(listed, ['U2', 'U3', 'U4']);
});

test('user mentions: checks only those users', async () => {
    assert.deepEqual((await run({ text: '<@U1> <@U2>', reactions: [{ users: ['U1'] }] })).listed, ['U2']);
});

test('partial reaction identities leave only unseen targets unconfirmed', async () => {
    const { text, listed } = await run({
        text: '<@U1> <@U2> <@U3>',
        reactions: [{ count: 2, users: ['U1'] }, { count: 1, users: ['U2'] }],
    });
    assert.deepEqual(listed, ['U3']);
    assert.match(text, /無法確認以下 1 人/);
    assert.doesNotMatch(text, /還沒按/);
});

test('broadcast: checks every page of channel members', async () => {
    assert.deepEqual((await run({ text: '<!channel>' })).listed, ['U1', 'U2']);
});

test('user group and user mentions are combined', async () => {
    assert.deepEqual((await run({ text: '<!subteam^S1> <@U1>' })).listed, ['U1', 'U2', 'U3']);
});

test('a failing user group is reported and does not widen the check', async () => {
    const { text, listed } = await run({ text: '<!subteam^S1>' }, { groupError: 'internal_error' });
    assert.deepEqual(listed, []);
    assert.match(text, /無法取得群組成員/);
    assert.doesNotMatch(text, /✅/);
});

test('user groups are skipped without a warning when the scope is missing', async () => {
    const mixed = await run({ text: '<!subteam^S1> <@U1>' }, { groupError: 'missing_scope' });
    assert.deepEqual(mixed.listed, ['U1']);
    assert.doesNotMatch(mixed.text, /⚠️|群組/);

    const only = await run({ text: '<!subteam^S1>' }, { groupError: 'missing_scope' });
    assert.deepEqual(only.listed, []);
    assert.match(only.text, /沒有需要檢查的成員/);
    assert.doesNotMatch(only.text, /⚠️/);
});

test('everyone reacted', async () => {
    assert.match((await run({ text: '<@U1>', reactions: [{ users: ['U1'] }] })).text, /✅ 1 人/);
});

test('thread reply: uses the reply, not its parent', async () => {
    const { listed, calls } = await run({ text: '<@U1>' }, { threadTs: '1' });
    assert.deepEqual(listed, ['U1']);
    assert.deepEqual(calls, ['open', 'replies']);
});
