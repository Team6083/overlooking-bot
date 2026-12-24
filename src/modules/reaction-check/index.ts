import { App } from "@slack/bolt";
import type { KnownBlock, ModalView, WebClient } from "@slack/web-api";
import { Member } from "@slack/web-api/dist/types/response/UsersListResponse";
import { hasMentions, mentionChunks, Mentions, parseMentions } from "./core";

export class ReactionCheckModule {
    constructor(
        private app: App,
        userIgnoreList: string[],
    ) {
        this.ignoredUsers = new Set(userIgnoreList);
    }

    private userList?: Member[];
    private userListTS?: number;

    private ignoredUsers = new Set<string>();

    private async getUsers(): Promise<Member[]> {
        if (this.userListTS && this.userList && this.userListTS + 10 * 60 * 1000 >= Date.now()) {
            return this.userList;
        }

        const users: Member[] = [];
        let cursor: string | undefined;
        do {
            const page = await this.app.client.users.list({ limit: 200, cursor });
            if (!page.members) throw new Error('users.list returned no members');
            users.push(...page.members.filter((v) => !v.is_invited_user && !v.is_app_user && !v.is_bot && !v.deleted && v.id !== 'USLACKBOT'));
            cursor = page.response_metadata?.next_cursor || undefined;
        } while (cursor);

        this.userList = users;
        this.userListTS = Date.now();
        return users;
    }

    async init() {
        this.app.shortcut('reaction_check', async ({ shortcut, ack, client, payload, logger }) => {
            // Acknowledge shortcut request
            await ack();

            if (payload.type !== 'message_action') return;
            const { channel, message } = payload;

            // The trigger expires after 3 seconds, so open the modal before the slower lookups.
            const opened = await client.views.open({
                trigger_id: shortcut.trigger_id,
                view: modal([section('檢查中…')]),
            });

            const viewId = opened.view?.id;
            if (!viewId) throw new Error('views.open returned no view ID');

            let blocks: KnownBlock[];
            try {
                blocks = await this.check(client, channel.id, message.ts, message.thread_ts, logger);
            } catch (err) {
                logger.error('Reaction check failed', err);
                blocks = [section('❗ 檢查失敗，請確認 bot 已加入這個頻道後再試一次。')];
            }
            await client.views.update({ view_id: viewId, view: modal(blocks) });
        });
    }

    private async check(
        client: WebClient, channel: string, ts: string, threadTs: string | undefined, logger: App['logger'],
    ): Promise<KnownBlock[]> {
        const message = await fetchMessage(client, channel, ts, threadTs);
        if (!message) throw new Error('message not found');

        const users = await this.getUsers();
        const mentions = parseMentions(message);
        const { expected, failedGroups, skippedGroups } = await getExpectedUsers(client, channel, mentions, logger);

        const targets = users
            .flatMap(({ id }) => (id ? [id] : []))
            .filter((id) => !this.ignoredUsers.has(id) && (!expected || expected.has(id)));
        const reacted = new Set(message.reactions?.flatMap((r) => r.users ?? []));
        const unconfirmed = targets.filter((id) => !reacted.has(id));

        const blocks: KnownBlock[] = [section(`*檢查對象：*${describeScope(mentions, skippedGroups)}`)];
        if (failedGroups.length > 0) {
            const names = failedGroups.map((id) => `<!subteam^${id}>`).join(', ');
            blocks.push(section(`⚠️ 無法取得群組成員，以下結果不包含：${names}`));
        }
        blocks.push({ type: 'divider' });

        if (targets.length === 0) {
            blocks.push(section('沒有需要檢查的成員。'));
        } else if (unconfirmed.length === 0) {
            blocks.push(section(`✅ ${targets.length} 人都已按 reaction。`));
        } else {
            const partial = message.reactions?.some((r) => (r.count ?? 0) > (r.users?.length ?? 0));
            blocks.push(section(partial
                ? `Slack 只回傳部分反應者，無法確認以下 ${unconfirmed.length} 人是否已按 reaction：`
                : `*${targets.length} 人中有 ${unconfirmed.length} 人還沒按 reaction：*`));
            blocks.push(...mentionChunks(unconfirmed).map(section));
        }
        return blocks;
    }
}

async function fetchMessage(client: WebClient, channel: string, ts: string, threadTs?: string) {
    const range = { channel, oldest: ts, latest: ts, inclusive: true };
    // conversations.history does not return thread replies. conversations.replies may also return
    // the thread's parent, hence no limit of 1 and the match on ts.
    const res = threadTs && threadTs !== ts
        ? await client.conversations.replies({ ...range, ts: threadTs })
        : await client.conversations.history({ ...range, limit: 1 });
    return res.messages?.find((m) => m.ts === ts);
}

/** The users the message is addressed to; `expected` is undefined when it mentions nobody. */
async function getExpectedUsers(
    client: WebClient, channel: string, mentions: Mentions, logger: App['logger'],
): Promise<{ expected?: Set<string>; failedGroups: string[]; skippedGroups: number }> {
    const failedGroups: string[] = [];
    let skippedGroups = 0;
    if (!hasMentions(mentions)) return { failedGroups, skippedGroups };

    const expected = new Set(mentions.users);
    if (mentions.broadcast) {
        let cursor: string | undefined;
        do {
            const res = await client.conversations.members({ channel, limit: 200, cursor });
            res.members?.forEach((id) => expected.add(id));
            cursor = res.response_metadata?.next_cursor || undefined;
        } while (cursor);
    }
    await Promise.all([...mentions.userGroups].map(async (usergroup) => {
        try {
            const res = await client.usergroups.users.list({ usergroup });
            res.users?.forEach((id) => expected.add(id));
        } catch (err: any) {
            // usergroups:read is optional: without it, user groups are left out of the check.
            if (err?.data?.error === 'missing_scope') {
                skippedGroups++;
                return;
            }
            logger.error(`Failed to list members of user group ${usergroup}`, err);
            failedGroups.push(usergroup);
        }
    }));
    return { expected, failedGroups, skippedGroups };
}

function describeScope(mentions: Mentions, skippedGroups: number): string {
    if (!hasMentions(mentions)) return '所有成員（訊息沒有 mention 任何人）';
    const parts: string[] = [];
    if (mentions.broadcast) parts.push('頻道所有成員');
    const groups = mentions.userGroups.size - skippedGroups;
    if (groups > 0) parts.push(`${groups} 個被 mention 的群組`);
    if (mentions.users.size > 0) parts.push('被 mention 的人');
    return parts.join('、') || '無（不檢查使用者群組）';
}

function section(text: string): KnownBlock {
    return { type: 'section', text: { type: 'mrkdwn', text } };
}

function modal(blocks: KnownBlock[]): ModalView {
    return {
        type: 'modal',
        title: { type: 'plain_text', text: 'Reaction 檢查' },
        close: { type: 'plain_text', text: '關閉' },
        blocks,
    };
}
