import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import { ErrorCode } from '@slack/web-api';
import { hashSecret } from './core';
import { WebhookHttpHandler } from './http';

const SECRET = 'secret1234';
const webhook = {
    _id: 'W1', name: 'test', secretHash: hashSecret(SECRET), defaultChannel: 'C0DEFAULT1',
    allowedChannels: [], defaultIdentity: {}, allowIdentityOverride: false, enabled: true,
};

const platformError = (error: string) => Object.assign(new Error(error), { code: ErrorCode.PlatformError, data: { error } });
const rateLimited = () => Object.assign(new Error('rl'), { code: ErrorCode.RateLimitedError, retryAfter: 1 });

const userBlocks = (...ids: string[]) => [{
    type: 'rich_text',
    elements: [{ type: 'rich_text_section', elements: ids.map((user_id) => ({ type: 'user', user_id })) }],
}];

function setup(lookup: (email: string) => Promise<any>) {
    const lookups: string[] = [];
    const posted: any[] = [];
    const warnings: string[] = [];
    const clock = { t: 1_000_000 };
    const client: any = {
        users: { lookupByEmail: async ({ email }: { email: string }) => { lookups.push(email); return lookup(email); } },
        chat: { postMessage: async (args: any) => { posted.push(args); return { ok: true, ts: '1', channel: args.channel }; } },
    };
    const store: any = { get: async () => webhook, recordSuccess: async () => { }, recordError: async () => { } };
    const msgs: any = { insertOne: async () => { } };
    const logger = { info() { }, error() { }, warn: (m: string) => warnings.push(m) };
    const handler = new WebhookHttpHandler(store, client, msgs, logger, {
        now: () => clock.t, ttlMs: 1000, notFoundTtlMs: 100, errorTtlMs: 50,
    });

    async function send(payload: unknown): Promise<number> {
        const req: any = Readable.from([Buffer.from(JSON.stringify(payload))]);
        Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' }, params: { id: 'W1', secret: SECRET }, complete: true });
        let status = 0;
        const res: any = { headersSent: false, writeHead: (s: number) => { status = s; }, end() { } };
        await handler.handle(req, res);
        return status;
    }
    return { send, lookups, posted, warnings, clock };
}

test('resolves blocks and attachments, posting real IDs', async () => {
    const { send, posted, lookups } = setup(async () => ({ user: { id: 'U111ABC' } }));
    const status = await send({
        blocks: userBlocks('a@x.com', 'W222DEF'),
        attachments: [{ blocks: userBlocks('a@x.com') }],
    });
    assert.equal(status, 200);
    assert.deepEqual(lookups, ['a@x.com']);
    assert.equal(posted[0].blocks[0].elements[0].elements[0].user_id, 'U111ABC');
    assert.equal(posted[0].blocks[0].elements[0].elements[1].user_id, 'W222DEF');
    assert.equal(posted[0].attachments[0].blocks[0].elements[0].elements[0].user_id, 'U111ABC');
});

test('users_not_found becomes text and is cached as not found', async () => {
    const { send, posted, lookups, clock, warnings } = setup(async () => { throw platformError('users_not_found'); });
    await send({ blocks: userBlocks('ghost@x.com') });
    assert.deepEqual(posted[0].blocks[0].elements[0].elements[0], { type: 'text', text: 'ghost' });
    clock.t += 99; // within the not-found TTL
    await send({ blocks: userBlocks('ghost@x.com') });
    assert.equal(lookups.length, 1);
    clock.t += 2; // past it
    await send({ blocks: userBlocks('ghost@x.com') });
    assert.equal(lookups.length, 2);
    assert.deepEqual(warnings, []);
});

for (const [name, err] of [['a platform error', platformError('missing_scope')], ['a rate-limit rejection', rateLimited()]] as const) {
    test(`${name} becomes text, is cached for the error TTL and logs no email`, async () => {
        const { send, posted, lookups, clock, warnings } = setup(async () => { throw err; });
        assert.equal(await send({ blocks: userBlocks('a@x.com') }), 200);
        assert.deepEqual(posted[0].blocks[0].elements[0].elements[0], { type: 'text', text: 'a' });
        clock.t += 49;
        await send({ blocks: userBlocks('a@x.com') });
        assert.equal(lookups.length, 1);
        clock.t += 2;
        await send({ blocks: userBlocks('a@x.com') });
        assert.equal(lookups.length, 2);
        assert.equal(warnings.length, 1); // throttled: one per reason per interval
        assert.ok(!warnings.join().includes('a@x.com'));
    });
}
