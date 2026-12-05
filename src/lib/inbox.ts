// Idempotent consumers. The message ID is recorded in the same transaction as the
// handler's changes, so a message delivered twice changes state only once.
import { processedMessages, type Db, type Tx } from './db';
import type { Message } from './message';

export async function handleOnce(
  db: Db,
  consumer: string,
  message: Message,
  handler: (tx: Tx) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(processedMessages)
      .values({ consumer, messageId: message.messageId })
      .onConflictDoNothing()
      .returning();
    if (inserted.length === 0) return false; // already processed
    await handler(tx);
    return true;
  });
}

