import type { ChannelType, ChannelAccount, ChannelMessagePayload, ChannelDeliveryResult } from '../../types/channel.types';
import type { IChannelProvider } from './ChannelProvider.interface';
import { WhatsAppWebProvider } from './providers/WhatsAppWebProvider';
import { WhatsAppCloudProvider } from './providers/WhatsAppCloudProvider';
import { WhatsAppWapilotProvider } from './providers/WhatsAppWapilotProvider';
import { MessengerProvider } from './providers/MessengerProvider';
import { InstagramProvider } from './providers/InstagramProvider';
import { WebsiteChatProvider } from './providers/WebsiteChatProvider';
import { WapilotService } from './wapilot.service';

/**
 * Central Channel Manager with Strategy Pattern.
 * Supports swappable WhatsApp providers (Web, Cloud, WAPilot) without modifying Core CRM.
 */
export class ChannelManager {
  private static instance: ChannelManager;
  private webProvider: WhatsAppWebProvider;
  private cloudProvider: WhatsAppCloudProvider;
  private wapilotProvider: WhatsAppWapilotProvider;
  private providers: Map<ChannelType, IChannelProvider> = new Map();

  private constructor() {
    this.webProvider = new WhatsAppWebProvider();
    this.cloudProvider = new WhatsAppCloudProvider();
    this.wapilotProvider = new WhatsAppWapilotProvider();

    this.registerProvider(this.webProvider);
    this.registerProvider(new MessengerProvider());
    this.registerProvider(new InstagramProvider());
    this.registerProvider(new WebsiteChatProvider());
  }

  public static getInstance(): ChannelManager {
    if (!ChannelManager.instance) {
      ChannelManager.instance = new ChannelManager();
    }
    return ChannelManager.instance;
  }

  /**
   * Retrieves specific WhatsApp provider: 'web' (Baileys), 'cloud' (Meta Cloud API), or 'wapilot' (WAPilot API v2)
   */
  public getWhatsAppProvider(providerType?: 'web' | 'cloud' | 'wapilot'): IChannelProvider {
    if (providerType === 'wapilot') return this.wapilotProvider;
    if (providerType === 'cloud') return this.cloudProvider;
    return this.webProvider;
  }

  private resolveWhatsAppProviderType(account: ChannelAccount): 'web' | 'cloud' | 'wapilot' {
    const explicit = (account.metadata?.provider as string) || (account as any).provider;
    if (explicit === 'wapilot' || account.id?.startsWith('wa_wapilot_')) return 'wapilot';
    if (explicit === 'cloud' || account.id?.startsWith('wa_cloud_')) return 'cloud';
    if (explicit === 'web') return 'web';
    if (WapilotService.isActiveForOutbound()) return 'wapilot';
    return 'web';
  }

  public registerProvider(provider: IChannelProvider): void {
    this.providers.set(provider.channelType, provider);
  }

  public getProvider(type: ChannelType): IChannelProvider {
    const provider = this.providers.get(type);
    if (!provider) {
      throw new Error(`Channel provider for '${type}' is not registered.`);
    }
    return provider;
  }

  public async sendMessage(
    account: ChannelAccount,
    payload: ChannelMessagePayload
  ): Promise<ChannelDeliveryResult> {
    if (account.type === 'whatsapp') {
      const provider = this.getWhatsAppProvider(this.resolveWhatsAppProviderType(account));
      return provider.sendMessage(account, payload);
    }
    const provider = this.getProvider(account.type);
    return provider.sendMessage(account, payload);
  }

  public async checkHealth(account: ChannelAccount): Promise<{ isHealthy: boolean; details?: string }> {
    if (account.type === 'whatsapp') {
      const provider = this.getWhatsAppProvider(this.resolveWhatsAppProviderType(account));
      return provider.checkHealth(account);
    }
    const provider = this.getProvider(account.type);
    return provider.checkHealth(account);
  }
}

export const channelManager = ChannelManager.getInstance();
