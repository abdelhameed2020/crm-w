import { where } from 'firebase/firestore';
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
  totalThreadsChecked: number;
  pageName: string;
  skipped?: boolean;
  serverWarning?: string;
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
  private static syncStartedAt = 0;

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

    if (!accessToken) {
      throw new Error('يرجى إدخال رمز الوصول (Page Access Token أو System User Token).');
    }

    let verifiedPageId = '';
    let pageName = '';
    let avatarUrl: string | undefined;
    let effectivePageToken = accessToken;

    // 1. Try direct lookup by provided Page ID first
    let directError: any = null;
    if (pageId) {
      const url = `${GRAPH_BASE}/${encodeURIComponent(pageId)}?fields=id,name,picture&access_token=${encodeURIComponent(accessToken)}`;
      const response = await fetch(url);
      const data = await response.json();

      if (response.ok && !data.error && data.id) {
        verifiedPageId = String(data.id);
        pageName = String(data.name || `صفحة فيسبوك (${verifiedPageId})`);
        avatarUrl = data.picture?.data?.url as string | undefined;

        // If the user provided a System User / User token, extract the dedicated Page Access Token
        try {
          const pageTokenRes = await fetch(
            `${GRAPH_BASE}/${encodeURIComponent(verifiedPageId)}?fields=access_token&access_token=${encodeURIComponent(accessToken)}`
          );
          const pageTokenData = await pageTokenRes.json();
          if (
            pageTokenRes.ok &&
            typeof pageTokenData?.access_token === 'string' &&
            pageTokenData.access_token.trim()
          ) {
            effectivePageToken = pageTokenData.access_token.trim();
          }
        } catch {
          // Keep original token if direct Page Access Token was already provided
        }
      } else {
        directError = data;
      }
    }

    // 2. If direct Page ID lookup failed (or Page ID was empty), diagnose & auto-discover via /me/accounts and /me
    if (!verifiedPageId) {
      // 2a. Check if token is a User / System User token with accessible pages via /me/accounts
      let accountsErrMsg = '';
      let discoveredPages: any[] | null = null;
      try {
        const accRes = await fetch(
          `${GRAPH_BASE}/me/accounts?fields=id,name,access_token,picture&limit=25&access_token=${encodeURIComponent(accessToken)}`
        );
        const accData = await accRes.json();
        if (accRes.ok && Array.isArray(accData.data)) {
          discoveredPages = accData.data;
        } else if (accData?.error?.message) {
          accountsErrMsg = String(accData.error.message);
        }
      } catch {
        // Ignore network error here and continue checking /me
      }

      if (discoveredPages && discoveredPages.length > 0) {
        const matched =
          discoveredPages.find((p) => String(p.id) === pageId) ||
          (discoveredPages.length === 1 ? discoveredPages[0] : null);

        if (matched && matched.id) {
          verifiedPageId = String(matched.id);
          pageName = String(matched.name || `صفحة فيسبوك (${verifiedPageId})`);
          avatarUrl = matched.picture?.data?.url as string | undefined;
          if (typeof matched.access_token === 'string' && matched.access_token.trim()) {
            effectivePageToken = matched.access_token.trim();
          }
        } else {
          const pagesList = discoveredPages
            .map((p) => `"${p.name}" (ID: ${p.id})`)
            .join(' ، ');
          throw new Error(
            `الرمز يعمل ولكن معرف الصفحة المدخل (${pageId}) غير موجود ضمن الصفحات المرتبطة بهذا الرمز. الصفحات المتاحة لك هي: ${pagesList} — يرجى نسخ أحد هذه المعرفات.`
          );
        }
      }

      // 2b. Check /me to see whether the token is ALREADY a Page Access Token OR a System User with 0 pages assigned
      if (!verifiedPageId) {
        try {
          const meRes = await fetch(
            `${GRAPH_BASE}/me?fields=id,name,picture,category&access_token=${encodeURIComponent(accessToken)}`
          );
          const meData = await meRes.json();
          const isPageToken =
            meRes.ok &&
            meData?.id &&
            (Boolean(meData.category) || accountsErrMsg.includes('node type (Page)'));

          if (isPageToken) {
            verifiedPageId = String(meData.id);
            pageName = String(meData.name || `صفحة فيسبوك (${verifiedPageId})`);
            avatarUrl = meData.picture?.data?.url as string | undefined;
            effectivePageToken = accessToken;
          } else if (meRes.ok && meData?.id && discoveredPages && discoveredPages.length === 0) {
            throw new Error(
              `الرمز صالح (تابع لـ "${meData.name || meData.id}") ولكن لا توجد أي صفحة فيسبوك معيّنة له! افتح Meta Business Settings ← Users ← System Users ← Assign Assets ← Pages، واختر صفحتك مع تفعيل "التحكم الكامل (Full Control)"، ثم أعد إنشاء الرمز مع صلاحيات pages_messaging و pages_read_engagement و pages_show_list.`
            );
          }
        } catch (diagErr) {
          if (diagErr instanceof Error && diagErr.message.includes('الرمز صالح')) {
            throw diagErr;
          }
        }
      }

      if (!verifiedPageId) {
        throw new Error(
          mapGraphError(
            directError,
            'تعذر الوصول لصفحة فيسبوك. تأكد من صحة Page ID وتعيين الصفحة للـ System User بصلاحية التحكم الكامل (Full Control).'
          )
        );
      }
    }

    this.saveLocalConfig({
      pageId: verifiedPageId,
      accessToken: effectivePageToken,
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

    // Best-effort: subscribe page to app webhook so real-time incoming messages are forwarded by Meta
    try {
      const subUrl = `${GRAPH_BASE}/${encodeURIComponent(verifiedPageId)}/subscribed_apps?subscribed_fields=${encodeURIComponent('messages,messaging_postbacks,message_deliveries,message_reads')}&access_token=${encodeURIComponent(effectivePageToken)}`;
      await fetch(subUrl, { method: 'POST' });
    } catch {
      // Non-fatal: subscription may also be managed manually in Meta App Dashboard
    }

    return { pageId: verifiedPageId, pageName, avatarUrl };
  }

  /**
   * Fetches Messenger conversations from Meta Graph API v21.0 using supported fields
   * with automatic fallback if optional subfields are rejected.
   */
  private static async fetchGraphThreads(
    pageIdInput: string,
    accessToken: string,
    limitCount: number
  ): Promise<{ pageId: string; pageName: string; threads: any[] }> {
    let resolvedPageId = pageIdInput.trim();
    let resolvedPageName = this.getStoredConfig().pageName || 'صفحة أولاد يحيى';

    // Ensure canonical numeric page ID using token's /me endpoint if pageId is missing or non-numeric
    if (!resolvedPageId || !/^\d+$/.test(resolvedPageId)) {
      try {
        const meRes = await fetch(
          `${GRAPH_BASE}/me?fields=id,name&access_token=${encodeURIComponent(accessToken)}`
        );
        const meData = await meRes.json();
        if (meRes.ok && meData?.id) {
          resolvedPageId = String(meData.id);
          if (meData.name) resolvedPageName = String(meData.name);
        }
      } catch {
        // Keep provided pageId
      }
    }

    const richFields = [
      'id',
      'updated_time',
      'participants',
      'messages.limit(25){id,message,created_time,from,to,attachments{id,mime_type,name,size,image_data,video_data,file_url},sticker,shares}',
    ].join(',');

    const minimalFields = [
      'id',
      'updated_time',
      'participants',
      'messages.limit(25){id,message,created_time,from}',
    ].join(',');

    const buildUrl = (fields: string) =>
      `${GRAPH_BASE}/${encodeURIComponent(resolvedPageId)}/conversations?platform=messenger&fields=${encodeURIComponent(fields)}&limit=${limitCount}&access_token=${encodeURIComponent(accessToken)}`;

    let response = await fetch(buildUrl(richFields));
    let data = await response.json();

    // Retry with minimal fields if Graph API rejects any optional subfield (code 100)
    if ((!response.ok || data.error) && data?.error?.code === 100) {
      response = await fetch(buildUrl(minimalFields));
      data = await response.json();
    }

    if (!response.ok || data.error) {
      throw new Error(mapGraphError(data, 'تعذر جلب محادثات الماسنجر من Meta Graph API'));
    }

    const threads: any[] = Array.isArray(data.data) ? data.data : [];

    // If any thread came back without embedded messages, fetch its messages edge directly
    for (const thread of threads) {
      if (!Array.isArray(thread.messages?.data) || thread.messages.data.length === 0) {
        if (!thread.id) continue;
        try {
          const msgUrl = `${GRAPH_BASE}/${encodeURIComponent(thread.id)}/messages?fields=${encodeURIComponent('id,message,created_time,from,attachments{id,mime_type,name,size,image_data,video_data,file_url},sticker')}&limit=25&access_token=${encodeURIComponent(accessToken)}`;
          const mRes = await fetch(msgUrl);
          const mData = await mRes.json();
          if (mRes.ok && Array.isArray(mData.data)) {
            thread.messages = { data: mData.data };
          }
        } catch {
          // Ignore single thread message fetch error
        }
      }
    }

    return { pageId: resolvedPageId, pageName: resolvedPageName, threads };
  }

  /**
   * Persists normalized Meta Messenger threads into Firestore idempotently without duplicate writes.
   */
  private static async persistThreadsToFirestore(
    threads: any[],
    pageId: string,
    pageName: string
  ): Promise<MessengerSyncResult> {
    let importedConversations = 0;
    let importedMessages = 0;

    for (const thread of threads) {
      try {
        const participants: any[] = thread.participants?.data || [];
        const customerParticipant =
          participants.find((p) => String(p.id) !== pageId) ||
          participants[0];

        if (!customerParticipant?.id || String(customerParticipant.id) === pageId) continue;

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
          (latestMsg?.message && String(latestMsg.message).trim()) ||
          (latestMsg?.sticker ? '[ملصق]' : '') ||
          (latestMsg?.attachments?.data?.length ? '[مرفق من ماسنجر]' : '') ||
          (latestMsg?.shares?.data?.length ? '[منشور مشارك]' : '') ||
          thread.snippet ||
          'محادثة ماسنجر';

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

        // 2. Load existing messages for this conversation ONCE to prevent duplicates & update permission errors
        let existingMsgIds = new Set<string>();
        let existingExternalIds = new Set<string>();
        try {
          const existingMessages = await FirestoreService.list<Message>(
            COLLECTIONS.MESSAGES,
            where('conversationId', '==', convId)
          );
          existingMsgIds = new Set(existingMessages.map((m) => m.id));
          existingExternalIds = new Set(
            existingMessages.map((m) => m.externalMessageId).filter((id): id is string => Boolean(id))
          );
        } catch {
          // Proceed safely if list fails
        }

        // 3. Import ONLY genuinely new messages idempotently
        let newMessagesInThread = 0;
        let newCustomerMessagesInThread = 0;

        for (const m of rawMessages) {
          if (!m.id) continue;
          const rawMid = String(m.id);
          const sanitizedMid = rawMid.replace(/[^a-zA-Z0-9_-]/g, '_');
          const msgId = `msg_fb_${sanitizedMid}`;

          if (existingMsgIds.has(msgId) || existingExternalIds.has(rawMid)) {
            continue;
          }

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

          // Handle sticker as image if no other attachment
          if (mediaList.length === 0 && typeof m.sticker === 'string' && m.sticker.startsWith('http')) {
            messageType = 'image';
            mediaList.push({ url: m.sticker, type: 'image', fileName: 'sticker.png' });
          }

          const shareText = m.shares?.data?.[0]?.link || m.shares?.data?.[0]?.name || '';
          const content =
            (m.message && String(m.message).trim()) ||
            (shareText ? `[مشاركة] ${shareText}` : '') ||
            (messageType === 'image'
              ? m.sticker
                ? '[ملصق]'
                : '[صورة]'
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
            externalMessageId: rawMid,
          };

          await FirestoreService.set<Message>(COLLECTIONS.MESSAGES, msgId, messageDoc, true);
          existingMsgIds.add(msgId);
          existingExternalIds.add(rawMid);
          importedMessages += 1;
          newMessagesInThread += 1;
          if (!isPageSender) {
            newCustomerMessagesInThread += 1;
          }
        }

        // 4. Ensure or update Conversation in Firestore without overwriting agent assignment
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
            unreadCount: latestSenderIsCustomer ? Math.max(1, newCustomerMessagesInThread) : 0,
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
              activeUnrespondedChatsCount:
                (decision.agent.activeUnrespondedChatsCount || 0) + (latestSenderIsCustomer ? 1 : 0),
              lastAssignedAt: now,
            }).catch(() => {});
          }

          importedConversations += 1;
        } else {
          const hasNewerTimestamp = latestTs > (existingConv.lastMessageTimestamp || 0);
          const hasNewActivity = hasNewerTimestamp || newMessagesInThread > 0;
          if (hasNewActivity || !existingConv.metadata?.messengerPsid) {
            await FirestoreService.update<Conversation>(COLLECTIONS.CONVERSATIONS, convId, {
              ...(hasNewActivity
                ? {
                    lastMessageSnippet: latestSnippet,
                    lastMessageTimestamp: Math.max(latestTs, existingConv.lastMessageTimestamp || 0),
                    lastMessageSenderType: latestSenderIsCustomer ? 'customer' : 'employee',
                    ...(newCustomerMessagesInThread > 0
                      ? {
                          status: 'open' as const,
                          unreadCount: (existingConv.unreadCount || 0) + newCustomerMessagesInThread,
                        }
                      : {}),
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
      } catch (threadErr) {
        console.warn('[MessengerSync] Failed syncing single thread, continuing:', threadErr);
      }
    }

    return {
      importedConversations,
      importedMessages,
      totalThreadsChecked: threads.length,
      pageName,
    };
  }

  /**
   * Imports Facebook Page Messenger Inbox conversations and recent messages into Firestore.
   * Uses server-side /api/messenger/sync when available, falling back to local stored Page Access Token.
   */
  static async syncPageInbox(options?: {
    pageId?: string;
    accessToken?: string;
    limitConversations?: number;
    silentIfUnconfigured?: boolean;
  }): Promise<MessengerSyncResult> {
    // Prevent permanent lock if a previous sync timed out or hung on Firestore retry
    if (this.isSyncing && Date.now() - this.syncStartedAt < 25_000) {
      return { importedConversations: 0, importedMessages: 0, totalThreadsChecked: 0, pageName: '', skipped: true };
    }

    const stored = this.getStoredConfig();
    const explicitPageId = (options?.pageId || '').trim();
    const explicitToken = (options?.accessToken || '').trim();
    const limitCount = options?.limitConversations || 25;

    this.isSyncing = true;
    this.syncStartedAt = Date.now();
    try {
      // 1. If explicit credentials were NOT passed, try Vercel Serverless API (/api/messenger/sync) first
      if (!explicitPageId && !explicitToken) {
        try {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
          };
          if (auth?.currentUser) {
            const idToken = await auth.currentUser.getIdToken();
            if (idToken) {
              headers['Authorization'] = `Bearer ${idToken}`;
            }
          }

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 20_000);
          let apiRes: Response;
          try {
            apiRes = await fetch('/api/messenger/sync', {
              method: 'POST',
              headers,
              body: JSON.stringify({ limitConversations: limitCount }),
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }

          const contentType = apiRes.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const apiData = await apiRes.json();
            if (apiRes.status === 429) {
              throw new Error(
                apiData.error ||
                  'تم الوصول للحد اليومي المجاني لقاعدة بيانات Firebase Firestore (Quota Exceeded). يرجى الترقية لخطة Blaze في Firebase Console أو انتظار تصفير الحصة.'
              );
            }
            if (apiRes.ok && apiData.success) {
              if (apiData.syncedOnServer) {
                return {
                  importedConversations: apiData.importedConversations || 0,
                  importedMessages: apiData.importedMessages || 0,
                  totalThreadsChecked: apiData.totalThreadsChecked || 0,
                  pageName: apiData.pageName || stored.pageName || 'صفحة فيسبوك',
                  ...(apiData.serverWarning ? { serverWarning: String(apiData.serverWarning) } : {}),
                };
              }
              if (Array.isArray(apiData.threads) && apiData.pageId) {
                if (apiData.serverWarning) {
                  console.warn('[MessengerSync] Falling back to client Firestore sync:', apiData.serverWarning);
                }
                const clientRes = await this.persistThreadsToFirestore(
                  apiData.threads,
                  String(apiData.pageId),
                  String(apiData.pageName || stored.pageName || 'صفحة فيسبوك')
                );
                return {
                  ...clientRes,
                  ...(apiData.serverWarning ? { serverWarning: String(apiData.serverWarning) } : {}),
                };
              }
            }
            // If server is configured and returned a real Meta Graph API error (not 404/503), surface it
            if (apiRes.status !== 404 && apiRes.status !== 503 && apiRes.status !== 401) {
              if (!stored.accessToken) {
                throw new Error(apiData.error || `HTTP ${apiRes.status}`);
              }
            }
          }
        } catch (serverErr) {
          if (serverErr instanceof Error && serverErr.message.includes('Firebase Firestore')) {
            throw serverErr;
          }
          // Fall through to local token if available; otherwise rethrow real errors
          if (!stored.accessToken && !(serverErr instanceof TypeError)) {
            if (options?.silentIfUnconfigured) {
              return { importedConversations: 0, importedMessages: 0, totalThreadsChecked: 0, pageName: '', skipped: true };
            }
            throw serverErr;
          }
        }
      }

      // 2. Fallback / explicit: direct Meta Graph API using local credentials
      const pageId = (explicitPageId || stored.pageId).trim();
      const accessToken = (explicitToken || stored.accessToken).trim();

      if (!pageId || !accessToken) {
        if (options?.silentIfUnconfigured) {
          return { importedConversations: 0, importedMessages: 0, totalThreadsChecked: 0, pageName: '', skipped: true };
        }
        throw new Error(
          'إعدادات فيسبوك ماسنجر غير مكتملة على هذا المتصفح أو الخادم. يرجى إدخال Page ID و Page Access Token من صفحة الإعدادات.'
        );
      }

      const fetched = await this.fetchGraphThreads(pageId, accessToken, limitCount);
      return await this.persistThreadsToFirestore(fetched.threads, fetched.pageId, fetched.pageName);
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
