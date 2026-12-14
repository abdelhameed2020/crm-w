import type { IChannelProvider } from '../ChannelProvider.interface';
import type {
  ChannelType,
  ChannelAccount,
  ChannelMessagePayload,
  ChannelDeliveryResult,
} from '../../../types/channel.types';
import { WapilotService } from '../wapilot.service';

/**
 * WAPilot WhatsApp API v2 Provider (api.wapilot.net/api/v2).
 * Routes outbound messages through Vercel Serverless API (/api/whatsapp/wapilot/send).
 */
export class WhatsAppWapilotProvider implements IChannelProvider {
  readonly channelType: ChannelType = 'whatsapp';

  async initialize(_account: ChannelAccount): Promise<void> {
    // Verified via WapilotService.verifyAndConnect or Vercel env vars
  }

  async checkHealth(account: ChannelAccount): Promise<{ isHealthy: boolean; details?: string }> {
    const isConnected = account.status === 'connected' || WapilotService.hasLocalCredentials();
    return {
      isHealthy: isConnected,
      details: isConnected ? 'WAPilot API متصل وجاهز' : 'بانتظار إدخال WAPilot API Token',
    };
  }

  async sendMessage(
    account: ChannelAccount,
    payload: ChannelMessagePayload
  ): Promise<ChannelDeliveryResult> {
    const instanceId =
      (account.metadata?.wapilotInstanceId as string) ||
      (account.id?.startsWith('wa_wapilot_') ? account.id.replace('wa_wapilot_', '') : undefined);

    return WapilotService.sendOutboundMessage({
      recipientPhone: payload.recipientId,
      content: payload.content,
      instanceId,
      mediaUrl: payload.mediaUrl,
      mediaType: payload.mediaType,
      mediaBase64: payload.mediaBase64,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
    });
  }

  async parseWebhookPayload(_rawPayload: unknown): Promise<{
    externalMessageId: string;
    senderIdentifier: string;
    senderName?: string;
    content: string;
    messageType: string;
    timestamp: number;
    rawMetadata?: Record<string, unknown>;
  } | null> {
    return null;
  }
}
