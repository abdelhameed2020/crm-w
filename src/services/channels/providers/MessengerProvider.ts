import type { IChannelProvider } from '../ChannelProvider.interface';
import type {
  ChannelType,
  ChannelAccount,
  ChannelMessagePayload,
  ChannelDeliveryResult,
} from '../../../types/channel.types';
import { MessengerService } from '../messenger.service';

/**
 * Facebook Messenger Provider via Meta Graph API & Vercel Serverless Webhook.
 */
export class MessengerProvider implements IChannelProvider {
  readonly channelType: ChannelType = 'messenger';

  async initialize(account: ChannelAccount): Promise<void> {
    if (!account.identifier) {
      throw new Error('Facebook Page ID is required.');
    }
  }

  async checkHealth(account: ChannelAccount): Promise<{ isHealthy: boolean; details?: string }> {
    const hasLocal = MessengerService.hasLocalCredentials();
    const isConnected = account.status === 'connected' || hasLocal;
    return {
      isHealthy: isConnected,
      details: isConnected ? 'صفحة فيسبوك ماسنجر متصلة وجاهزة' : 'غير متصل - يرجى ربط الصفحة من الإعدادات',
    };
  }

  async sendMessage(
    account: ChannelAccount,
    payload: ChannelMessagePayload
  ): Promise<ChannelDeliveryResult> {
    return MessengerService.sendOutboundMessage({
      recipientId: payload.recipientId,
      content: payload.content,
      pageId: account.identifier,
      mediaUrl: payload.mediaUrl,
      mediaType: payload.mediaType,
      mediaBase64: payload.mediaBase64,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
    });
  }

  async parseWebhookPayload(rawPayload: unknown): Promise<{
    externalMessageId: string;
    senderIdentifier: string;
    senderName?: string;
    content: string;
    messageType: string;
    timestamp: number;
    rawMetadata?: Record<string, unknown>;
  } | null> {
    const body = rawPayload as any;
    const entry = body?.entry?.[0];
    const event = entry?.messaging?.[0];
    if (!event?.sender?.id || !event?.message) return null;

    return {
      externalMessageId: event.message.mid || `mid_${Date.now()}`,
      senderIdentifier: String(event.sender.id),
      content: event.message.text || '[مرفق من ماسنجر]',
      messageType: event.message.attachments?.[0]?.type || 'text',
      timestamp: Number(event.timestamp) || Date.now(),
      rawMetadata: { pageId: entry.id },
    };
  }
}
