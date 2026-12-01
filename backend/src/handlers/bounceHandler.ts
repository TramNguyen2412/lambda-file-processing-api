import type { SQSEvent } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

interface SesBouncePayload {
  notificationType?: string;
  bounce?: { bouncedRecipients?: Array<{ emailAddress?: string }> };
  complaint?: { complainedRecipients?: Array<{ emailAddress?: string }> };
}

export function createBounceHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(event: SQSEvent): Promise<void> {
    const pool = await getPoolFn();
    for (const record of event.Records) {
      try {
        const envelope = JSON.parse(record.body) as { Message?: string } & SesBouncePayload;
        const msg = typeof envelope.Message === 'string' ? (JSON.parse(envelope.Message) as SesBouncePayload) : envelope;
        const emails: string[] = [];
        for (const r of msg.bounce?.bouncedRecipients || []) {
          if (r.emailAddress) emails.push(r.emailAddress.trim().toLowerCase());
        }
        for (const r of msg.complaint?.complainedRecipients || []) {
          if (r.emailAddress) emails.push(r.emailAddress.trim().toLowerCase());
        }
        if (emails.length > 0) {
          await pool.query(`UPDATE users SET email_bounced = TRUE, updated_at = NOW() WHERE LOWER(email) = ANY($1::text[])`, [emails]);
          logInfo('Marked bounced/complained emails', { count: emails.length });
        }
      } catch (err) {
        logError('Bounce handler failed', err, { messageId: record.messageId });
      }
    }
  };
}

export const handler = createBounceHandler();
