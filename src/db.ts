import * as mongoDB from 'mongodb';
import type { WebhookDoc } from './modules/webhook-relay/store';
import type {
    MentionQaCacheDoc,
    MentionQaConfigDoc,
    MentionQaFeedbackDoc,
    MentionQaReplyDoc,
    MentionQaThreadDoc,
    MentionQaUsageDoc,
} from './modules/mention-qa/types';

export interface DbCollections {
    messages: mongoDB.Collection;
    changedMessages: mongoDB.Collection;
    deletedMessages: mongoDB.Collection;
    driveComplianceJobs: mongoDB.Collection;
    webhooks: mongoDB.Collection<WebhookDoc>;
    mentionQaThreads: mongoDB.Collection<MentionQaThreadDoc>;
    mentionQaReplies: mongoDB.Collection<MentionQaReplyDoc>;
    mentionQaConfig: mongoDB.Collection<MentionQaConfigDoc>;
    mentionQaFeedback: mongoDB.Collection<MentionQaFeedbackDoc>;
    mentionQaUsage: mongoDB.Collection<MentionQaUsageDoc>;
    mentionQaCache: mongoDB.Collection<MentionQaCacheDoc>;
}

export async function connectDb(connString: string): Promise<{ client: mongoDB.MongoClient; collections: DbCollections }> {
    const client = new mongoDB.MongoClient(connString);
    await client.connect();
    const db = client.db();
    return {
        client,
        collections: {
            messages: db.collection('messages'),
            changedMessages: db.collection('changedMessages'),
            deletedMessages: db.collection('deletedMessages'),
            driveComplianceJobs: db.collection('driveComplianceJobs'),
            webhooks: db.collection<WebhookDoc>('webhooks'),
            mentionQaThreads: db.collection<MentionQaThreadDoc>('mentionQaThreads'),
            mentionQaReplies: db.collection<MentionQaReplyDoc>('mentionQaReplies'),
            mentionQaConfig: db.collection<MentionQaConfigDoc>('mentionQaConfig'),
            mentionQaFeedback: db.collection<MentionQaFeedbackDoc>('mentionQaFeedback'),
            mentionQaUsage: db.collection<MentionQaUsageDoc>('mentionQaUsage'),
            mentionQaCache: db.collection<MentionQaCacheDoc>('mentionQaCache'),
        },
    };
}
