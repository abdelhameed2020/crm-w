import { auth } from '../firebase/config';
import { FirestoreService } from '../firebase/firestore.service';
import { COLLECTIONS } from '../firebase/collections';
import { AutoAssignmentService } from '../assignment/AutoAssignmentService';
import type { ChannelAccount, ChannelDeliveryResult } from '../../types/channel.types';
import type { Conversation } from '../../types/conversation.types';
import type { Customer } from '../../types/customer.types';
import type { Employee } from '../../types/employee.types';
import type { Message, MediaAttachment, MessageType } from '../../types/message.types';

const GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const CHANNEL_STORAGE_KEY = 'omnicrm_channel_configs';
const MESSENGER_CHANNEL_DOC_ID = 'messenger_default';

export interface MessengerLocalConfig {
  pageId: string;
  accessToken: string;
  pageName?: string;
}

export interface MessengerSyncResult {
  importedConversations: number;
  importedMessages: number;
  pageName: string;
}

function mapGraphError(errData: any, fallback: string): string {
  const rawMsg = errData?.error?.message || fallback;
  const code = errData?.error?.code;
  if (code === 190) {
    return 'رمز الوصول (Page Access Token) غير صالح أو منتهي الصلاحية. يرجى تجديده من Meta for Developers.';
  }
  if (code === 10 || code === 200 || code === 230) {
    return `صلاحيات التطبيق غير كافية (${rawMsg}). تأكد من تفعيل صلاحيات pages_messaging و pages_read_engagement و pages_manage_metadata.`;
  }
  if (code === 100) {
    return `معرف الصفحة (Page ID) أو المعاملات غير صحيحة: ${rawMsg}`;
  }
  return rawMsg;
}

function base64ToBlob(base64Data: string, mimeType = 'application/octet-stream'): Blob {
  const clean = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
  const byteChars = atob(clean);
  const byteNumbers = new Array(byteChars.length);
  for (let i = 0; i < byteChars.length; i++) {
    byteNumbers[i] = byteChars.charCodeAt(i);
  }
  return new Blob([new Uint8Array(byteNumbers)], { type: mimeType });
}

export class MessengerService {
  private static isSyncing = false;

  static getStoredConfig(): MessengerLocalConfig {
    try {
      const raw = localStorage.getItem(CHANNEL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          pageId: (parsed.messengerPageId || '').trim(),
          accessToken: (parsed.messengerToken || '').trim(),
          pageName: (parsed.messengerPageName || '').trim(),
        };
      }
    } catch {
      // Ignore parse error
    }
    return { pageId: '', accessToken: '' };
  }

  static saveLocalConfig(config: Partial<MessengerLocalConfig>): void {
    try {
      const raw = localStorage.getItem(CHANNEL_STORAGE_KEY);
      const existing = raw ? JSON.parse(raw) : {};
      const updated = {
        ...existing,
        ...(config.pageId !== undefined ? { messengerPageId: config.pageId.trim() } : {}),
        ...(config.accessToken !== undefined ? { messengerToken: config.accessToken.trim() } : {}),
        ...(config.pageName !== undefined ? { messengerPageName: config.pageName.trim() } : {}),
      };
      localStorage.setItem(CHANNEL_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // Ignore storage error
    }
  }

  static hasLocalCredentials(): boolean {
    const cfg = this.getStoredConfig();
    return Boolean(cfg.pageId && cfg.accessToken);
  }

  static async getChannelRecord(): Promise<ChannelAccount | null> {
    try {
      return await FirestoreService.getById<ChannelAccount>(COLLECTIONS.CHANNELS, MESSENGER_CHANNEL_DOC_ID);
    } catch {
      return null;
    }
  }

  /**
   * Verifies Page ID and Page Access Token against Meta Graph API and saves public channel metadata to Firestore.
   */
  static async verifyAndConnectPage(
    pageIdInput: string,
    accessTokenInput: string
  ): Promise<{ pageId: string; pageName: string; avatarUrl?: string }> {
    const pageId = pageIdInput.trim();
    const accessToken = accessTokenInput.trim();

    if (!pageId || !accessToken) {
      throw new Error('يرجى إدخال معرف الصفحة (Facebook Page ID) ورمز الوصول (Page Access Token).');
    }

    const url = `${GRAPH_BASE}/${encodeURIComponent(pageId)}?fields=id,name,picture&access_token=${encodeURIComponent(accessToken)}`;
    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || data.error) {
      throw new Error(mapGraphError(data, 'فشل التحقق من صفحة فيسبوك عبر Meta Graph API'));
    }

    const verifiedPageId = String(data.id || pageId);
    const pageName = String(data.name || `صفحة فيسبوك (${verifiedPageId})`);
    const avatarUrl = data.picture?.data?.url as string | undefined;

    this.saveLocalConfig({
      pageId: verifiedPageId,
      accessToken,
      pageName,
    });

    const now = Date.now();
    const existing = await this.getChannelRecord();
    const channelRecord: ChannelAccount = {
      id: MESSENGER_CHANNEL_DOC_ID,
      type: 'messenger',
      name: pageName,
      identifier: verifiedPageId,
      status: 'connected',
      isActive: true,
      webhookUrl: typeof window !== 'undefined' ? `${window.location.origin}/api/webhooks/messenger` : undefined,
      avatarUrl,
      metadata: {
        pageId: verifiedPageId,
        pageName,
      },
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    await FirestoreService.set<ChannelAccount>(COLLECTIONS.CHANNELS, MESSENGER_CHANNEL_DOC_ID, channelRecord);

    return { pageId: verifiedPageId, pageName, avatarUrl };
  }

  /**
   * Imports existing Facebook Page Messenger Inbox conversations and recent messages into Firestore.
   */
  static async syncPageInbox(options?: {
    pageId?: string;
    accessToken?: string;
    limitConversations?: number;
  }): Promise<MessengerSyncResult> {
    if (this.isSyncing) {
      return { importedConversations: 0, importedMessages: 0, pageName: '' };
    }

    const stored = this.getStoredConfig();
    const pageId = (options?.pageId || stored.pageId).trim();
    const accessToken = (options?.accessToken || stored.accessToken).trim();
    const limitCount = options?.limitConversations || 25;

    if (!pageId || !accessToken) {
      throw new Error('إعدادات فيسبوك ماسنجر غير مكتملة. يرجى إدخال Page ID و Page Access Token أولاً.');
    }

    this.isSyncing = true;
    try {
      const pageName = stored.pageName || 'صفحة أولاد يحيى';
      const fields = [
        'id',
        'updated_time',
        'snippet',
        'unread_count',
        'participants',
        'messages.limit(25){id,message,created_time,from,to,attachments}',
      ].join(',');

      const url = `${GRAPH_BASE}/${encodeURIComponent(pageId)}/conversations?platform=messenger&fields=${encodeURIComponent(fields)}&limit=${limitCount}&access_token=${encodeURIComponent(accessToken)}`;
      const response = await fetch(url);
      const data = await response.json();

      if (!response.ok || data.error) {
        throw new Error(mapGraphError(data, 'تعذر جلب محادثات الماسنجر من Meta Graph API'));
      }

      const threads: any[] = Array.isArray(data.data) ? data.data : [];
      let importedConversations = 0;
      let importedMessages = 0;

      for (const thread of threads) {
        const participants: any[] = thread.participants?.data || [];
        const customerParticipant =
          participants.find((p) => String(p.id) !== pageId) ||
          participants[0];

        if (!customerParticipant?.id) continue;

        const psid = String(customerParticipant.id);
        const customerName = String(customerParticipant.name || `عميل ماسنجر (${psid.slice(-4)})`);
        const customerId = `cust_fb_${psid}`;
        const convId = `conv_fb_${psid}`;

        const rawMessages: any[] = Array.isArray(thread.messages?.data)
          ? [...thread.messages.data].reverse() // Oldest first
          : [];

        const latestMsg = rawMessages[rawMessages.length - 1];
        const latestTs = latestMsg?.created_time
          ? new Date(latestMsg.created_time).getTime()
          : thread.updated_time
          ? new Date(thread.updated_time).getTime()
          : Date.now();
        const latestSenderIsCustomer = latestMsg
          ? String(latestMsg.from?.id || '') !== pageId
          : true;
        const latestSnippet =
          latestMsg?.message ||
          thread.snippet ||
          (latestMsg?.attachments?.data?.length ? '[مرفق من ماسنجر]' : 'محادثة ماسنجر');

        // 1. Ensure Customer exists in Firestore
        const existingCustomer = await FirestoreService.getById<Customer>(COLLECTIONS.CUSTOMERS, customerId);
        if (!existingCustomer) {
          const newCustomer: Customer = {
            id: customerId,
            name: customerName,
            leadStatus: 'new',
            tags: ['ماسنجر'],
            sourceChannel: 'messenger',
            notesCount: 0,
            dealsCount: 0,
            dealsTotalValue: 0,
            customFields: {
              messengerPsid: psid,
              pageId,
            },
            createdAt: latestTs,
            updatedAt: latestTs,
            lastContactedAt: latestTs,
          };
          await FirestoreService.set<Customer>(COLLECTIONS.CUSTOMERS, customerId, newCustomer);
        }

        // 2. Ensure or update Conversation in Firestore without overwriting agent assignment
        const existingConv = await FirestoreService.getById<Conversation>(COLLECTIONS.CONVERSATIONS, convId);
        if (!existingConv) {
          const now = Date.now();
          let decision: Awaited<ReturnType<typeof AutoAssignmentService.decideAssignment>> | null = null;
          try {
            decision = await AutoAssignmentService.decideAssignment(
              'messenger',
              existingCustomer?.assignedEmployeeId,
              null,
              pageId
            );
          } catch {
            decision = null;
          }

          const newConv: Conversation = {
            id: convId,
            customerId,
            customerName: existingCustomer?.name || customerName,
            channel: 'messenger',
            channelAccountId: pageId,
            status: 'open',
            priority: 'normal',
            unreadCount: typeof thread.unread_count === 'number' ? thread.unread_count : 1,
            lastMessageSnippet: latestSnippet,
            lastMessageTimestamp: latestTs,
            lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
            tags: ['messenger'],
            metadata: {
              messengerPsid: psid,
              fbThreadId: thread.id,
              pageId,
              pageName,
            },
            createdAt: latestTs,
            updatedAt: latestTs,
            ...(decision?.assigned && decision.agent
              ? {
                  assignedEmployeeId: decision.agent.id,
                  assignedEmployeeName: decision.agent.name,
                  firstResponseDueAt: now + 2 * 60 * 1000,
                  firstResponseSlaStatus: 'pending',
                  isFirstResponseDone: !latestSenderIsCustomer,
                  queueStatus: 'assigned',
                }
              : {
                  queueStatus: 'waiting_for_agent',
                }),
          };

          await FirestoreService.set<Conversation>(COLLECTIONS.CONVERSATIONS, convId, newConv);

          if (decision?.assigned && decision.agent) {
            await FirestoreService.update<Employee>(COLLECTIONS.EMPLOYEES, decision.agent.id, {
              activeConversationsCount: (decision.agent.activeConversationsCount || 0) + 1,
              activeUnrespondedChatsCount: (decision.agent.activeUnrespondedChatsCount || 0) + (latestSenderIsCustomer ? 1 : 0),
              lastAssignedAt: now,
            }).catch(() => {});
          }

          importedConversations += 1;
        } else {
          // Only update snippet/timestamp if newer
          const shouldUpdate = latestTs > (existingConv.lastMessageTimestamp || 0);
          if (shouldUpdate || !existingConv.metadata?.messengerPsid) {
            await FirestoreService.update<Conversation>(COLLECTIONS.CONVERSATIONS, convId, {
              ...(shouldUpdate
                ? {
                    lastMessageSnippet: latestSnippet,
                    lastMessageTimestamp: latestTs,
                    lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
                    unreadCount:
                      typeof thread.unread_count === 'number'
                        ? thread.unread_count
                        : existingConv.unreadCount,
                    updatedAt: Date.now(),
                  }
                : {}),
              metadata: {
                ...(existingConv.metadata || {}),
                messengerPsid: psid,
                fbThreadId: thread.id,
                pageId,
                pageName,
              },
            });
          }
        }

        // 3. Import messages idempotently using deterministic Meta mid
        for (const m of rawMessages) {
          if (!m.id) continue;
          const sanitizedMid = String(m.id).replace(/[^a-zA-Z0-9_-]/g, '_');
          const msgId = `msg_fb_${sanitizedMid}`;
          const isPageSender = String(m.from?.id || '') === pageId;
          const msgTs = m.created_time ? new Date(m.created_time).getTime() : latestTs;

          const attachmentsData: any[] = m.attachments?.data || [];
          const mediaList: MediaAttachment[] = [];
          let messageType: MessageType = 'text';

          for (const att of attachmentsData) {
            const mime = String(att.mime_type || '');
            const mediaUrl = att.image_data?.url || att.video_data?.url || att.file_url || '';
            if (!mediaUrl) continue;

            let mType: 'image' | 'video' | 'audio' | 'document' = 'document';
            if (mime.startsWith('image/') || att.image_data) mType = 'image';
            else if (mime.startsWith('video/') || att.video_data) mType = 'video';
            else if (mime.startsWith('audio/')) mType = 'audio';

            if (mediaList.length === 0) {
              messageType = mType;
            }
            mediaList.push({
              url: mediaUrl,
              type: mType,
              fileName: att.name,
              fileSize: att.size,
              mimeType: mime || undefined,
            });
          }

          const content =
            (m.message && String(m.message).trim()) ||
            (messageType === 'image'
              ? '[صورة]'
              : messageType === 'video'
              ? '[فيديو]'
              : messageType === 'audio'
              ? '[رسالة صوتية]'
              : mediaList.length > 0
              ? `[ملف ${mediaList[0].fileName || ''}]`.trim()
              : '[رسالة ماسنجر]');

          const messageDoc: Message = {
            id: msgId,
            conversationId: convId,
            customerId,
            channel: 'messenger',
            senderType: isPageSender ? 'employee' : 'customer',
            senderId: String(m.from?.id || (isPageSender ? pageId : psid)),
            senderName: String(m.from?.name || (isPageSender ? pageName : customerName)),
            content,
            messageType,
            ...(mediaList.length > 0
              ? {
                  media: mediaList,
                  mediaUrl: mediaList[0].url,
                }
              : {}),
            status: isPageSender ? 'sent' : 'delivered',
            timestamp: msgTs,
            externalMessageId: String(m.id),
          };

          await FirestoreService.set<Message>(COLLECTIONS.MESSAGES, msgId, messageDoc, true);
          importedMessages += 1;
        }
      }

      return {
        importedConversations,
        importedMessages,
        pageName,
      };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Sends an outbound message through Vercel Serverless API (/api/messenger/send) when available,
   * falling back to direct Meta Graph API when running locally with stored Page Access Token.
   */
  static async sendOutboundMessage(params: {
    recipientId: string;
    content: string;
    pageId?: string;
    mediaUrl?: string;
    mediaType?: 'image' | 'video' | 'audio' | 'document';
    mediaBase64?: string;
    fileName?: string;
    mimeType?: string;
  }): Promise<ChannelDeliveryResult> {
    const recipientId = (params.recipientId || '').trim();
    if (!recipientId) {
      return {
        success: false,
        error: 'معرف مستخدم ماسنجر (PSID) غير متوفر لهذه المحادثة.',
      };
    }

    // 1. Try Vercel Serverless Function (/api/messenger/send) first for production security
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (auth?.currentUser) {
        const token = await auth.currentUser.getIdToken();
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
      }

      const apiRes = await fetch('/api/messenger/send', {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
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
        // If server is configured and returned a real Meta error (not 503 missing server token), return it
        if (apiRes.status !== 503 && apiRes.status !== 404) {
          return {
            success: false,
            error: apiData.error || `HTTP ${apiRes.status}`,
          };
        }
      }
    } catch {
      // Fallback to direct client Graph API if /api/messenger/send isn't reachable
    }

    // 2. Fallback: Use stored Page Access Token directly against Meta Graph API
    const stored = this.getStoredConfig();
    if (!stored.accessToken) {
      return {
        success: false,
        error: 'لم يتم تهيئة رمز الوصول لماسنجر (Page Access Token) في الإعدادات أو في Vercel.',
      };
    }

    try {
      const endpoint = `${GRAPH_BASE}/me/messages?access_token=${encodeURIComponent(stored.accessToken)}`;

      // If uploading local base64 file/image
      if (params.mediaBase64) {
        const type =
          params.mediaType === 'image' ||
          params.mediaType === 'video' ||
          params.mediaType === 'audio'
            ? params.mediaType
            : 'file';

        const blob = base64ToBlob(params.mediaBase64, params.mimeType);
        const formData = new FormData();
        formData.append('recipient', JSON.stringify({ id: recipientId }));
        formData.append('messaging_type', 'RESPONSE');
        formData.append(
          'message',
          JSON.stringify({
            attachment: {
              type,
              payload: { is_reusable: true },
            },
          })
        );
        formData.append('filedata', blob, params.fileName || 'attachment');

        const uploadRes = await fetch(endpoint, {
          method: 'POST',
          body: formData,
        });
        const uploadData = await uploadRes.json();

        if (!uploadRes.ok || uploadData.error) {
          return {
            success: false,
            error: mapGraphError(uploadData, 'فشل إرسال المرفق عبر ماسنجر'),
          };
        }

        // Send caption as follow-up text if present
        if (params.content && params.content.trim() && !params.content.startsWith('[صورة]') && !params.content.startsWith('[ملف')) {
          await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recipient: { id: recipientId },
              messaging_type: 'RESPONSE',
              message: { text: params.content.trim() },
            }),
          });
        }

        return {
          success: true,
          externalMessageId: uploadData.message_id,
          deliveredAt: Date.now(),
        };
      }

      // If external media URL is provided
      if (params.mediaUrl && params.mediaType) {
        const type =
          params.mediaType === 'image' ||
          params.mediaType === 'video' ||
          params.mediaType === 'audio'
            ? params.mediaType
            : 'file';
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: { id: recipientId },
            messaging_type: 'RESPONSE',
            message: {
              attachment: {
                type,
                payload: {
                  url: params.mediaUrl,
                  is_reusable: true,
                },
              },
            },
          }),
        });
        const data = await res.json();
        if (!res.ok || data.error) {
          return {
            success: false,
            error: mapGraphError(data, 'فشل إرسال رابط المرفق عبر ماسنجر'),
          };
        }
        return {
          success: true,
          externalMessageId: data.message_id,
          deliveredAt: Date.now(),
        };
      }

      // Pure text message
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: { id: recipientId },
          messaging_type: 'RESPONSE',
          message: { text: params.content },
        }),
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        return {
          success: false,
          error: mapGraphError(data, 'فشل إرسال الرسالة عبر فيسبوك ماسنجر'),
        };
      }

      return {
        success: true,
        externalMessageId: data.message_id,
        deliveredAt: Date.now(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'تعذر الاتصال بخوادم فيسبوك ماسنجر',
      };
    }
  }
}
