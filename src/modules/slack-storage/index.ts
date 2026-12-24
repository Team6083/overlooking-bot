import { App, ignoreSelf, KnownEventFromType, Logger, subtype } from "@slack/bolt";
import { Collection } from "mongodb";
import { createLimiter, downloadFile, expectedSize, filePathFor, MAX_CONCURRENT_DOWNLOADS, SlackFile, tokenFor } from "./files";

export type SlackStorageModuleOptions = {
    autoJoinChannels: boolean;
}

const defaultOptions: Partial<SlackStorageModuleOptions> = {
    autoJoinChannels: true,
}

export class SlackStorageModule {

    constructor(
        private app: App,
        private msgCollection: Collection,
        private changedMsgCollection: Collection,
        private deletedMsgCollection: Collection,
        private fileSavePrefix: string,
        private slackUserToken: string,
        private options: Partial<SlackStorageModuleOptions> = defaultOptions,
    ) { }

    private limitDownload = createLimiter(MAX_CONCURRENT_DOWNLOADS);

    /** Never throws, so one failed file does not affect the others in the message. */
    private async saveFile(message: { channel: string; ts: string; user?: string; bot_id?: string }, file: SlackFile, logger: Logger) {
        const label = `file ${file.id} of message ${message.ts} @ ${message.channel}`;
        const url = file.url_private_download;
        if (!url) {
            logger.warn(`Skipped ${label}: no download URL (mode: ${file.mode ?? 'unknown'})`);
            return;
        }
        try {
            const filePath = filePathFor(this.fileSavePrefix, message, file);
            await this.limitDownload(() => downloadFile(url, filePath, {
                token: tokenFor(url, this.app.client.token),
                expectedSize: expectedSize(file),
                onRetry: (err, waitMs) => logger.warn(`Retrying ${label} in ${waitMs}ms: ${err.message}`),
            }));
            logger.debug(`Saved ${label} to ${filePath}`);
        } catch (err) {
            logger.error(`Failed to save ${label}:`, err);
        }
    }

    async init() {
        // process self channel join and apply ignore self
        this.app.use(async (args) => {

            if (args.payload.type === 'message') {
                const payload = args.payload as KnownEventFromType<'message'>

                if ((payload.subtype as string) === 'group_join') {
                    payload.subtype = 'channel_join';
                }

                // delete join message
                if (payload.subtype === 'channel_join' && payload.user === args.context.botUserId) {
                    await args.client.chat.delete({
                        channel: payload.channel,
                        ts: payload.ts,
                        token: this.slackUserToken,
                    });
                }
            }

            await ignoreSelf(args);
        });

        this.app.message('', async ({ message, logger }) => {
            await this.msgCollection.insertOne(message);
            logger.debug(`Got ${message.ts} @ ${message.channel}`);

            // Any message can carry files, not only file_share (e.g. thread_broadcast, bot_message).
            const files = 'files' in message ? message.files as SlackFile[] | undefined : undefined;
            if (files?.length && this.fileSavePrefix) {
                await Promise.all(files.map((file) => this.saveFile(message, file, logger)));
            }
        });

        this.app.message(subtype('message_changed'), async ({ event }) => {
            await this.changedMsgCollection.insertOne(event);
        });

        this.app.message(subtype('message_deleted'), async ({ event }) => {
            await this.deletedMsgCollection.insertOne(event);
        });

        this.app.event('channel_created', async ({ event, client, context }) => {
            console.log(`Got channel_created ${event.channel.name} (${event.channel.id})`);

            if (!context.botUserId) {
                console.error('Bot User ID is not found');
                return;
            }

            if (this.options.autoJoinChannels) {
                console.log(`Trying to invite bot to ${event.channel.name} (${event.channel.id})`);

                await client.conversations.invite({
                    token: this.slackUserToken,
                    channel: event.channel.id,
                    users: context.botUserId,
                });
            }
        });
    }
}
