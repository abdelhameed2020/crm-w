import {
  where,
  orderBy,
  limit,
  type Unsubscribe,
} from 'firebase/firestore';
import { FirestoreService } from './firestore.service';
import { COLLECTIONS } from './collections';
import type { Message, MessageStatus } from '../../types/message.types';

export class MessagesService {
  /**
   * Subscribe in real-time to messages belonging to a conversation.
   * Queries newest messages first and sorts ascending for display, with safe fallback if index is missing.
   */
  static subscribeToMessages(
    conversationId: string,
    callback: (messages: Message[]) => void,
    onError?: (error: Error) => void
  ): Unsubscribe {
    const handleItems = (items: Message[]) => {
      const sorted = [...items].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      callback(sorted);
    };

    let activeUnsub: Unsubscribe = () => {};
    let hasFallenBack = false;

    const start = (ordered: boolean) => {
      const constraints = ordered
        ? [where('conversationId', '==', conversationId), orderBy('timestamp', 'desc'), limit(200)]
        : [where('conversationId', '==', conversationId), limit(300)];

      activeUnsub = FirestoreService.subscribe<Message>(
        COLLECTIONS.MESSAGES,
        constraints,
        handleItems,
        (err) => {
          const code = (err as any)?.code || '';
          const msg = err?.message || '';
          const isIndexError =
            code === 'failed-precondition' ||
            msg.toLowerCase().includes('index') ||
            msg.toLowerCase().includes('failed-precondition');

          if (ordered && isIndexError && !hasFallenBack) {
            hasFallenBack = true;
            activeUnsub();
            start(false);
            return;
          }
          if (onError) onError(err);
        }
      );
    };

    start(true);

    return () => {
      activeUnsub();
    };
  }

  /**
   * Send a new message record into Firestore (writes message & conversation snippet in parallel)
   */
  static async createMessage(message: Message): Promise<void> {
    await Promise.all([
      FirestoreService.set<Message>(COLLECTIONS.MESSAGES, message.id, message),
      FirestoreService.update(COLLECTIONS.CONVERSATIONS, message.conversationId, {
        lastMessageSnippet: message.content,
        lastMessageTimestamp: message.timestamp,
        lastMessageSenderType: message.senderType,
        updatedAt: Date.now(),
      }),
    ]);
  }

  /**
   * Update message delivery status and optional external ID
   */
  static async updateMessageStatus(
    messageId: string,
    status: MessageStatus,
    externalMessageId?: string
  ): Promise<void> {
    const updatePayload: Partial<Message> = { status };
    if (externalMessageId) {
      updatePayload.externalMessageId = externalMessageId;
    }
    await FirestoreService.update<Message>(COLLECTIONS.MESSAGES, messageId, updatePayload);
  }
}
