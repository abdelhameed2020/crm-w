import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { ConversationsService } from '../../services/firebase/conversations.service';
import {
  NotificationService,
  registerAudioAutoUnlock,
} from '../../services/notifications/NotificationService';
import { useAuth } from '../../hooks/useAuth';
import type { ChannelType } from '../../types/channel.types';
import type { Conversation } from '../../types/conversation.types';

export interface AppNotificationItem {
  id: string;
  conversationId: string;
  title: string;
  body: string;
  channel: ChannelType;
  kind: 'message' | 'assigned' | 'urgent';
  timestamp: number;
  isRead: boolean;
}

interface NotificationsContextValue {
  notifications: AppNotificationItem[];
  activeToasts: AppNotificationItem[];
  unreadAlertsCount: number;
  totalUnreadMessages: number;
  soundEnabled: boolean;
  browserPermission: NotificationPermission | 'unsupported';
  hasRecentPulse: boolean;
  toggleSound: () => void;
  testNotification: () => void;
  requestBrowserNotifications: () => Promise<void>;
  dismissToast: (id: string) => void;
  markAllAlertsRead: () => void;
  clearAllAlerts: () => void;
  openConversationFromAlert: (item: AppNotificationItem) => void;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

const CHANNEL_LABELS: Record<ChannelType, string> = {
  whatsapp: 'واتساب',
  messenger: 'ماسنجر',
  instagram: 'إنستغرام',
  website: 'شات الموقع',
};

export const NotificationsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [notifications, setNotifications] = useState<AppNotificationItem[]>([]);
  const [activeToasts, setActiveToasts] = useState<AppNotificationItem[]>([]);
  const [totalUnreadMessages, setTotalUnreadMessages] = useState(0);
  const [soundEnabled, setSoundEnabled] = useState(() => NotificationService.getPreferences().soundEnabled);
  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    NotificationService.getBrowserPermission()
  );
  const [hasRecentPulse, setHasRecentPulse] = useState(false);

  const baselineLoadedRef = useRef(false);
  const prevConvMapRef = useRef<
    Map<
      string,
      {
        lastMessageTimestamp: number;
        unreadCount: number;
        assignedEmployeeId?: string | null;
        lastMessageSnippet?: string;
      }
    >
  >(new Map());
  const soundEnabledRef = useRef(soundEnabled);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  // Unlock browser AudioContext on first user interaction
  useEffect(() => {
    return registerAudioAutoUnlock();
  }, []);

  // Keep browser tab title synced with live unread count
  useEffect(() => {
    NotificationService.updateDocumentTitle(totalUnreadMessages);
    return () => {
      NotificationService.updateDocumentTitle(0);
    };
  }, [totalUnreadMessages]);

  const dismissToast = useCallback((id: string) => {
    setActiveToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushAlert = useCallback(
    (item: AppNotificationItem) => {
      const prefs = NotificationService.getPreferences();

      setNotifications((prev) => [item, ...prev].slice(0, 40));
      setActiveToasts((prev) => [item, ...prev].slice(0, 4));
      setHasRecentPulse(true);
      setTimeout(() => setHasRecentPulse(false), 3000);

      // Auto-dismiss toast after 8 seconds
      setTimeout(() => {
        setActiveToasts((prev) => prev.filter((t) => t.id !== item.id));
      }, 8000);

      const targetUrl = item.conversationId
        ? `/inbox?conv=${encodeURIComponent(item.conversationId)}`
        : '/inbox';

      const isMobile = NotificationService.isMobileDevice();
      const canUseNativeOsAlert =
        prefs.browserPush && NotificationService.getBrowserPermission() === 'granted';

      // Show native OS/Mobile notification via Service Worker (uses phone's Notification Volume stream + vibrate!)
      if (canUseNativeOsAlert) {
        NotificationService.showDesktopNotification({
          title: item.title,
          body: item.body,
          tag: `crm_${item.conversationId || item.id}`,
          url: targetUrl,
          onClick: () => {
            navigate(targetUrl);
          },
        }).then((shown) => {
          // On Desktop (or if native OS notification failed on mobile), also play Web Audio chime
          if ((!isMobile || !shown) && soundEnabledRef.current && prefs.soundEnabled) {
            NotificationService.playSound(item.kind);
          }
        });
      } else if (soundEnabledRef.current && prefs.soundEnabled) {
        // Fallback when OS notification permission is not yet granted: Web Audio chime + mobile vibrate
        NotificationService.playSound(item.kind);
        if (isMobile && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          try {
            navigator.vibrate([200, 100, 200]);
          } catch {
            // Ignore vibrate error
          }
        }
      }
    },
    [navigate]
  );

  // Single lightweight real-time Firestore subscription across the entire app
  useEffect(() => {
    if (!user?.id) {
      baselineLoadedRef.current = false;
      prevConvMapRef.current.clear();
      setTotalUnreadMessages(0);
      return;
    }

    const filter = user.role === 'employee' ? { assignedEmployeeId: user.id } : undefined;

    const unsubscribe = ConversationsService.subscribeToConversations(
      filter,
      (convs: Conversation[]) => {
        // Calculate total unread messages across open conversations
        const unreadTotal = convs.reduce((sum, c) => {
          if (c.status === 'closed') return sum;
          return sum + Math.max(0, Number(c.unreadCount) || 0);
        }, 0);
        setTotalUnreadMessages(unreadTotal);

        const prevMap = prevConvMapRef.current;

        // On first snapshot, record baseline without ringing for historical conversations
        if (!baselineLoadedRef.current) {
          baselineLoadedRef.current = true;
          const nextMap = new Map<
            string,
            {
              lastMessageTimestamp: number;
              unreadCount: number;
              assignedEmployeeId?: string | null;
              lastMessageSnippet?: string;
            }
          >();
          for (const c of convs) {
            nextMap.set(c.id, {
              lastMessageTimestamp: c.lastMessageTimestamp || 0,
              unreadCount: Number(c.unreadCount) || 0,
              assignedEmployeeId: c.assignedEmployeeId,
              lastMessageSnippet: c.lastMessageSnippet,
            });
          }
          prevConvMapRef.current = nextMap;
          return;
        }

        const prefs = NotificationService.getPreferences();

        for (const c of convs) {
          const prev = prevMap.get(c.id);
          const currentTs = c.lastMessageTimestamp || 0;
          const currentUnread = Number(c.unreadCount) || 0;
          const channelLabel = CHANNEL_LABELS[c.channel] || c.channel;

          // Case 1: New incoming customer message (either brand new conversation or newer customer message)
          const isNewCustomerMessage =
            c.lastMessageSenderType === 'customer' &&
            (!prev ||
              currentTs > prev.lastMessageTimestamp ||
              currentUnread > prev.unreadCount);

          // Case 2: Conversation newly assigned to the current user
          const isNewlyAssignedToMe =
            prefs.assignedAlert &&
            Boolean(c.assignedEmployeeId) &&
            c.assignedEmployeeId === user.id &&
            prev?.assignedEmployeeId !== user.id;

          if (isNewCustomerMessage) {
            pushAlert({
              id: `notif_${c.id}_${currentTs}_${Date.now()}`,
              conversationId: c.id,
              title: `رسالة جديدة من ${c.customerName} (${channelLabel})`,
              body: c.lastMessageSnippet || 'أرسل العميل رسالة جديدة',
              channel: c.channel,
              kind: 'message',
              timestamp: Date.now(),
              isRead: false,
            });
          } else if (isNewlyAssignedToMe) {
            pushAlert({
              id: `notif_asgn_${c.id}_${Date.now()}`,
              conversationId: c.id,
              title: `تم تعيين محادثة جديدة لك (${channelLabel})`,
              body: `${c.customerName}: ${c.lastMessageSnippet || 'محادثة جديدة بانتظار الرد'}`,
              channel: c.channel,
              kind: 'assigned',
              timestamp: Date.now(),
              isRead: false,
            });
          }

          prevMap.set(c.id, {
            lastMessageTimestamp: currentTs,
            unreadCount: currentUnread,
            assignedEmployeeId: c.assignedEmployeeId,
            lastMessageSnippet: c.lastMessageSnippet,
          });
        }
      },
      (err) => {
        console.warn('[Notifications] Realtime listener warning:', err?.message);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [user?.id, user?.role, pushAlert]);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      NotificationService.savePreferences({ soundEnabled: next });
      if (next) {
        NotificationService.playSound('message');
      }
      return next;
    });
  }, []);

  const requestBrowserNotifications = useCallback(async () => {
    const result = await NotificationService.requestBrowserPermission();
    setBrowserPermission(result);
    if (result === 'granted') {
      NotificationService.savePreferences({ browserPush: true });
      NotificationService.playSound('assigned');
      NotificationService.showDesktopNotification({
        title: 'تم تفعيل إشعارات النظام بنجاح',
        body: 'ستصلك الآن تنبيهات فورية مسموعة ومرئية عند وصول أي رسالة جديدة.',
        tag: 'crm_permission_test',
      });
    }
  }, []);

  const testNotification = useCallback(() => {
    const sample: AppNotificationItem = {
      id: `test_${Date.now()}`,
      conversationId: '',
      title: 'تجربة التنبيه الصوتي والمرئي',
      body: 'هكذا ستظهر وتُسمع إشعارات الرسائل الجديدة لفريق العمل فوراً.',
      channel: 'whatsapp',
      kind: 'message',
      timestamp: Date.now(),
      isRead: false,
    };
    setActiveToasts((prev) => [sample, ...prev].slice(0, 4));
    setTimeout(() => {
      setActiveToasts((prev) => prev.filter((t) => t.id !== sample.id));
    }, 6000);

    const isMobile = NotificationService.isMobileDevice();
    if (NotificationService.getBrowserPermission() === 'granted') {
      NotificationService.showDesktopNotification({
        title: sample.title,
        body: sample.body,
        tag: `crm_test_alert_${Date.now()}`,
        url: '/inbox',
      }).then((shown) => {
        if (!isMobile || !shown) {
          NotificationService.playSound('message');
        }
      });
    } else {
      NotificationService.playSound('message');
    }
  }, []);

  const markAllAlertsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
  }, []);

  const clearAllAlerts = useCallback(() => {
    setNotifications([]);
  }, []);

  const openConversationFromAlert = useCallback(
    (item: AppNotificationItem) => {
      setNotifications((prev) =>
        prev.map((n) => (n.id === item.id ? { ...n, isRead: true } : n))
      );
      dismissToast(item.id);
      if (item.conversationId) {
        navigate(`/inbox?conv=${encodeURIComponent(item.conversationId)}`);
      } else {
        navigate('/inbox');
      }
    },
    [dismissToast, navigate]
  );

  const unreadAlertsCount = notifications.filter((n) => !n.isRead).length;

  return (
    <NotificationsContext.Provider
      value={{
        notifications,
        activeToasts,
        unreadAlertsCount,
        totalUnreadMessages,
        soundEnabled,
        browserPermission,
        hasRecentPulse,
        toggleSound,
        testNotification,
        requestBrowserNotifications,
        dismissToast,
        markAllAlertsRead,
        clearAllAlerts,
        openConversationFromAlert,
      }}
    >
      {children}
    </NotificationsContext.Provider>
  );
};

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) {
    throw new Error('useNotifications must be used within NotificationsProvider');
  }
  return ctx;
}
