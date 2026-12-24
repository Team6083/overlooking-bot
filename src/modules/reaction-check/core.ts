// Who is expected to react to a message, based on its mentions. No Slack calls here, so it can be unit tested.

export type Mentions = {
    users: Set<string>;
    userGroups: Set<string>;
    /** @channel, @here or @everyone. */
    broadcast: boolean;
};

type MessageLike = { text?: string; blocks?: unknown };

/**
 * Collects the mentions in a message's text and blocks. Blocks are read too because `text` may be
 * only a fallback for messages posted by apps. Attachments are left out on purpose: they include
 * previews of other messages, whose mentions are not addressed by this one.
 */
export function parseMentions(message: MessageLike): Mentions {
    const mentions: Mentions = { users: new Set(), userGroups: new Set(), broadcast: false };
    if (message.text) parseText(message.text, mentions);
    parseNode(message.blocks, mentions);
    return mentions;
}

export function hasMentions(m: Mentions): boolean {
    return m.broadcast || m.users.size > 0 || m.userGroups.size > 0;
}

function parseText(text: string, out: Mentions) {
    for (const [, id] of text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) out.users.add(id);
    for (const [, id] of text.matchAll(/<!subteam\^([A-Z0-9]+)(?:\|[^>]*)?>/g)) out.userGroups.add(id);
    if (/<!(?:channel|here|everyone)(?:\|[^>]*)?>/.test(text)) out.broadcast = true;
}

function parseNode(node: unknown, out: Mentions) {
    if (Array.isArray(node)) {
        node.forEach((n) => parseNode(n, out));
        return;
    }
    if (typeof node !== 'object' || node === null) return;

    const el = node as Record<string, unknown>;
    if (el.type === 'user' && typeof el.user_id === 'string') out.users.add(el.user_id);
    else if (el.type === 'usergroup' && typeof el.usergroup_id === 'string') out.userGroups.add(el.usergroup_id);
    else if (el.type === 'broadcast') out.broadcast = true;
    else if (el.type === 'mrkdwn' && typeof el.text === 'string') parseText(el.text, out);
    else Object.values(el).forEach((n) => parseNode(n, out));
}

/** Slack's limit for a section's text is 3000 characters. */
const MAX_SECTION_LENGTH = 3000;

/** Joins user mentions into strings that each fit in one section block. */
export function mentionChunks(userIds: string[], maxLength = MAX_SECTION_LENGTH): string[] {
    const chunks: string[] = [];
    for (const id of userIds) {
        const mention = `<@${id}>`;
        const last = chunks[chunks.length - 1];
        if (last !== undefined && last.length + 2 + mention.length <= maxLength) {
            chunks[chunks.length - 1] = `${last}, ${mention}`;
        } else {
            chunks.push(mention);
        }
    }
    return chunks;
}
