import { auth } from '../firebase/config';
import { FirestoreService } from '../firebase/firestore.service';
import { COLLECTIONS } from '../firebase/collections';
import type { ChannelAccount, ChannelDeliveryResult } from '../../types/channel.types';
import type { WhatsAppAccount } from '../../types/whatsapp.types';

const CHANNEL_STORAGE_KEY = 'omnicrm_channel_configs';
const WAPILOT_CHANNEL_DOC_ID = 'wapilot_default';
const WAPILOT_BASE = 'https://api.wapilot.net/api/v2';

export interface WapilotLocalConfig {
  apiToken: string;
  instanceId: string;
  instanceName?: string;
  phoneNumber?: string;
  isDefaultWhatsApp?: boolean;
}

export interface WapilotInstanceItem {
  instanceId: string;
  name?: string;
  phone?: string;
  status?: string;
  type?: string;
}

function normalizePhoneForWapilot(rawPhone: string): string {
  const raw = String(rawPhone || '').trim();
  if (!raw) return '';
  if (raw.includes('@')) {
    const [left, domain] = raw.split('@');
    const d = left.replace(/[^\d]/g, '');
    return d ? `${d}@${domain.trim()}` : raw;
  }
  let digits = raw.replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('01')) digits = `2${digits}`;
  if (digits.length >= 14) return `${digits}@lid`;
  return digits;
}

export class WapilotService {
  private static serverConfigured: boolean | null = null;

  static async probeServerConfig(): Promise<boolean> {
    if (this.serverConfigured !== null) return this.serverConfigured;
    try {
      const res = await fetch('/api/webhooks/wapilot');
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        this.serverConfigured = Boolean(data?.hasWapilotToken);
        return this.serverConfigured;
      }
    } catch {
      // Ignore probe error on local Vite dev server
    }
    this.serverConfigured = false;
    return false;
  }

  static getStoredConfig(): WapilotLocalConfig {
    try {
      const raw = localStorage.getItem(CHANNEL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          apiToken: (parsed.wapilotToken || '').trim(),
          instanceId: (parsed.wapilotInstanceId || '').trim(),
          instanceName: (parsed.wapilotInstanceName || '').trim(),
          phoneNumber: (parsed.wapilotPhone || '').trim(),
          isDefaultWhatsApp: parsed.wapilotDefaultEnabled !== false,
        };
      }
    } catch {
      // Ignore parse error
    }
    return { apiToken: '', instanceId: '', isDefaultWhatsApp: true };
  }

  static saveLocalConfig(config: Partial<WapilotLocalConfig>): void {
    try {
      const raw = localStorage.getItem(CHANNEL_STORAGE_KEY);
      const existing = raw ? JSON.parse(raw) : {};
      const updated = {
        ...existing,
        ...(config.apiToken !== undefined ? { wapilotToken: config.apiToken.trim() } : {}),
        ...(config.instanceId !== undefined ? { wapilotInstanceId: config.instanceId.trim() } : {}),
        ...(config.instanceName !== undefined ? { wapilotInstanceName: config.instanceName.trim() } : {}),
        ...(config.phoneNumber !== undefined ? { wapilotPhone: config.phoneNumber.trim() } : {}),
        ...(config.isDefaultWhatsApp !== undefined ? { wapilotDefaultEnabled: config.isDefaultWhatsApp } : {}),
      };
      localStorage.setItem(CHANNEL_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Ignore storage error
    }
  }

  static hasLocalCredentials(): boolean {
    const cfg = this.getStoredConfig();
    return Boolean(cfg.apiToken);
  }

  static isActiveForOutbound(): boolean {
    const cfg = this.getStoredConfig();
    if (cfg.isDefaultWhatsApp === false) return false;
    return Boolean(cfg.apiToken || this.serverConfigured === true);
  }

  static async getChannelRecord(): Promise<ChannelAccount | null> {
    try {
      return await FirestoreService.getById<ChannelAccount>(COLLECTIONS.CHANNELS, WAPILOT_CHANNEL_DOC_ID);
    } catch {
      return null;
    }
  }

  private static async getAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    try {
      if (auth?.currentUser) {
        const token = await auth.currentUser.getIdToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
      }
    } catch {
      // Ignore token lookup error
    }
    return headers;
  }

  /**
   * Verifies WAPilot API token via Vercel proxy (/api/whatsapp/wapilot/verify),
   * auto-discovers instance_uniquename, and registers the channel & WhatsAppAccount in Firestore.
   */
  static async verifyAndConnect(
    apiTokenInput: string,
    instanceIdInput?: string,
    isDefaultWhatsApp = true
  ): Promise<{ selectedInstance: WapilotInstanceItem; instances: WapilotInstanceItem[] }> {
    const apiToken = apiTokenInput.trim();
    const preferredInstanceId = (instanceIdInput || '').trim();

    if (!apiToken) {
      throw new Error('يرجى إدخال رمز WAPilot API Token.');
    }

    let selectedInstance: WapilotInstanceItem | null = null;
    let instances: WapilotInstanceItem[] = [];

    // 1. Try Vercel Serverless proxy first (avoids browser CORS issues)
    let proxyHandled = false;
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/whatsapp/wapilot/verify', {
        method: 'POST',
        headers,
        body: JSON.stringify({ apiToken, instanceId: preferredInstanceId }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        proxyHandled = true;
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || `فشل التحقق من WAPilot (HTTP ${res.status})`);
        }
        selectedInstance = data.selectedInstance;
        instances = Array.isArray(data.instances) ? data.instances : [];
      }
    } catch (err) {
      if (proxyHandled) throw err;
    }

    // 2. Local dev fallback (direct fetch to api.wapilot.net if Vite dev server returned HTML)
    if (!selectedInstance) {
      const res = await fetch(`${WAPILOT_BASE}/instances`, {
        method: 'GET',
        headers: {
          token: apiToken,
          Accept: 'application/json',
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || data?.error || `فشل التحقق من WAPilot (HTTP ${res.status})`);
      }

      const rawList = Array.isArray(data)
        ? data
        : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.instances)
        ? data.instances
        : [];

      instances = rawList
        .map((item: any): WapilotInstanceItem | null => {
          const id = String(item?.instance_uniquename || item?.instance_id || item?.unique_name || '').trim();
          if (!id) return null;
          return {
            instanceId: id,
            name: String(item?.name || item?.instance_name || id),
            phone: String(item?.phone || item?.phone_number || item?.wid || '').replace(/@.*/, '') || undefined,
            status: String(item?.status || item?.connection_status || 'connected'),
            type: String(item?.type || 'qr'),
          };
        })
        .filter((x: WapilotInstanceItem | null): x is WapilotInstanceItem => x !== null);

      if (instances.length === 0) {
        if (preferredInstanceId) {
          selectedInstance = {
            instanceId: preferredInstanceId,
            name: preferredInstanceId,
            status: 'connected',
          };
        } else {
          throw new Error('تم قبول التوكن ولكن لا توجد جلسة واتساب (Instance) مربوطة في حساب WAPilot.');
        }
      } else {
        selectedInstance =
          (preferredInstanceId ? instances.find((i) => i.instanceId === preferredInstanceId) : undefined) ||
          instances.find((i) => /connect|open|active|ready|online/i.test(i.status || '')) ||
          instances[0];
      }
    }

    this.saveLocalConfig({
      apiToken,
      instanceId: selectedInstance.instanceId,
      instanceName: selectedInstance.name || selectedInstance.instanceId,
      phoneNumber: selectedInstance.phone || '',
      isDefaultWhatsApp,
    });

    const now = Date.now();
    const webhookUrl =
      typeof window !== 'undefined' && window.location.origin.startsWith('https://')
        ? `${window.location.origin}/api/webhooks/wapilot`
        : 'https://crm-awladyahia.vercel.app/api/webhooks/wapilot';

    // Save channel & WhatsAppAccount metadata cleanly (non-fatal if Firestore quota is temporarily paused)
    try {
      const existingChannel = await this.getChannelRecord();
      const channelRecord: ChannelAccount = {
        id: WAPILOT_CHANNEL_DOC_ID,
        type: 'whatsapp',
        name: `WAPilot (${selectedInstance.name || selectedInstance.instanceId})`,
        identifier: selectedInstance.instanceId,
        status: 'connected',
        isActive: true,
        webhookUrl,
        metadata: {
          provider: 'wapilot',
          wapilotInstanceId: selectedInstance.instanceId,
          ...(selectedInstance.phone ? { phoneNumber: selectedInstance.phone } : {}),
        },
        createdAt: existingChannel?.createdAt || now,
        updatedAt: now,
      };
      await FirestoreService.set<ChannelAccount>(COLLECTIONS.CHANNELS, WAPILOT_CHANNEL_DOC_ID, channelRecord);

      const waAccountId = `wa_wapilot_${selectedInstance.instanceId}`;
      const waAccount: WhatsAppAccount = {
        id: waAccountId,
        displayName: `WAPilot - ${selectedInstance.name || selectedInstance.instanceId}`,
        phoneNumber: selectedInstance.phone ? `+${selectedInstance.phone.replace(/[^\d]/g, '')}` : undefined,
        status: 'connected',
        provider: 'wapilot',
        wapilotInstanceId: selectedInstance.instanceId,
        assignedEmployees: [],
        lastConnectedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      await FirestoreService.set<WhatsAppAccount>(COLLECTIONS.WHATSAPP_ACCOUNTS, waAccountId, waAccount, true);
    } catch (fsErr) {
      console.warn('[WapilotService] Saved local config, Firestore metadata sync skipped:', fsErr);
    }

    return { selectedInstance, instances };
  }

  /**
   * Sends an outbound WhatsApp message via Vercel /api/whatsapp/wapilot/send,
   * falling back to direct WAPilot v2 API when running locally.
   */
  static async sendOutboundMessage(params: {
    recipientPhone: string;
    content: string;
    instanceId?: string;
    mediaUrl?: string;
    mediaType?: 'image' | 'video' | 'audio' | 'document';
    mediaBase64?: string;
    fileName?: string;
    mimeType?: string;
  }): Promise<ChannelDeliveryResult> {
    const stored = this.getStoredConfig();
    const targetInstanceId = (params.instanceId || stored.instanceId || '').trim();
    const idempotencyKey = `crm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // 1. Try Vercel Serverless Function (/api/whatsapp/wapilot/send) first
    try {
      const headers = await this.getAuthHeaders();
      const apiRes = await fetch('/api/whatsapp/wapilot/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          recipientPhone: params.recipientPhone,
          content: params.content,
          mediaUrl: params.mediaUrl,
          mediaType: params.mediaType,
          mediaBase64: params.mediaBase64,
          fileName: params.fileName,
          mimeType: params.mimeType,
          instanceId: targetInstanceId || undefined,
          apiToken: stored.apiToken || undefined,
          idempotencyKey,
        }),
      });

      const contentType = apiRes.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const apiData = await apiRes.json();
        if (apiRes.ok && apiData.success) {
          return {
            success: true,
            externalMessageId: apiData.externalMessageId,
            deliveredAt: apiData.deliveredAt || Date.now(),
          };
        }
        if (apiRes.status !== 404) {
          return {
            success: false,
            error: apiData.error || `فشل الإرسال عبر WAPilot (HTTP ${apiRes.status})`,
          };
        }
      }
    } catch {
      // Fall through to direct API call when running locally on Vite
    }

    // 2. Direct fallback for local Vite dev server
    if (!stored.apiToken || !targetInstanceId) {
      return {
        success: false,
        error: 'لم يتم تهيئة WAPilot API Token أو Instance ID في الإعدادات أو في Vercel.',
      };
    }

    try {
      const chatId = normalizePhoneForWapilot(params.recipientPhone);
      const endpoint = `${WAPILOT_BASE}/${encodeURIComponent(targetInstanceId)}/send-message`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          token: stored.apiToken,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: params.content,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.error || data?.success === false) {
        return {
          success: false,
          error: data?.message || data?.error || `فشل الإرسال عبر WAPilot (HTTP ${res.status})`,
        };
      }

      return {
        success: true,
        externalMessageId: String(data?.message_id || data?.id || `wp_${Date.now()}`),
        deliveredAt: Date.now(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'تعذر الاتصال بخوادم WAPilot',
      };
    }
  }
}
