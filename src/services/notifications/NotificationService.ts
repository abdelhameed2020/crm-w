export interface NotificationPreferences {
  soundEnabled: boolean;
  browserPush: boolean;
  assignedAlert: boolean;
  delayedAlert: boolean;
  delayedMinutes: string;
}

const STORAGE_KEY = 'omnicrm_notification_settings';
const DEFAULT_TITLE = 'CRM أولاد يحيى | إدارة المحادثات الموحدة';

export const DEFAULT_NOTIFICATION_PREFS: NotificationPreferences = {
  soundEnabled: true,
  browserPush: true,
  assignedAlert: true,
  delayedAlert: true,
  delayedMinutes: '15',
};

let sharedAudioCtx: AudioContext | null = null;
let audioUnlocked = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtx();
  }
  return sharedAudioCtx;
}

/**
 * Unlocks Web Audio API on the first user gesture (required by Chrome/Edge autoplay policies)
 * so incoming message chimes always play reliably.
 */
export function registerAudioAutoUnlock(): () => void {
  if (typeof window === 'undefined') return () => {};
  const unlock = () => {
    if (audioUnlocked) return;
    try {
      const ctx = getAudioContext();
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().then(() => {
          audioUnlocked = true;
        }).catch(() => {});
      } else if (ctx) {
        audioUnlocked = true;
      }
    } catch {
      // Ignore audio init errors
    }
  };

  const events = ['click', 'keydown', 'touchstart', 'pointerdown'] as const;
  events.forEach((evt) => window.addEventListener(evt, unlock, { passive: true }));
  return () => {
    events.forEach((evt) => window.removeEventListener(evt, unlock));
  };
}

export class NotificationService {
  static getPreferences(): NotificationPreferences {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        return { ...DEFAULT_NOTIFICATION_PREFS, ...JSON.parse(raw) };
      }
    } catch {
      // Ignore storage error
    }
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }

  static savePreferences(prefs: Partial<NotificationPreferences>): NotificationPreferences {
    const merged = { ...this.getPreferences(), ...prefs };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // Ignore storage error
    }
    return merged;
  }

  /**
   * Plays a pleasant, clearly audible notification chime using Web Audio API (no external mp3 required).
   */
  static playSound(kind: 'message' | 'assigned' | 'urgent' = 'message'): boolean {
    try {
      const ctx = getAudioContext();
      if (!ctx) return false;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime;
      const notes =
        kind === 'urgent'
          ? [
              { freq: 880, start: 0, dur: 0.14 },
              { freq: 659.25, start: 0.16, dur: 0.14 },
              { freq: 880, start: 0.32, dur: 0.22 },
            ]
          : kind === 'assigned'
          ? [
              { freq: 523.25, start: 0, dur: 0.12 },
              { freq: 659.25, start: 0.11, dur: 0.12 },
              { freq: 783.99, start: 0.22, dur: 0.24 },
            ]
          : [
              { freq: 587.33, start: 0, dur: 0.13 }, // D5
              { freq: 880.0, start: 0.12, dur: 0.26 }, // A5
            ];

      for (const note of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(note.freq, now + note.start);

        gain.gain.setValueAtTime(0.001, now + note.start);
        gain.gain.exponentialRampToValueAtTime(0.28, now + note.start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + note.start + note.dur);

        osc.connect(gain);
        gain.connect(ctx.destination);

        osc.start(now + note.start);
        osc.stop(now + note.start + note.dur + 0.02);
      }

      return true;
    } catch {
      return false;
    }
  }

  static getBrowserPermission(): NotificationPermission | 'unsupported' {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    return Notification.permission;
  }

  static async requestBrowserPermission(): Promise<NotificationPermission | 'unsupported'> {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    if (Notification.permission === 'granted') {
      return 'granted';
    }
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission;
    }
  }

  static isMobileDevice(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  }

  /**
   * Dispatches a native OS / Mobile Notification.
   * Uses ServiceWorkerRegistration.showNotification() when available (required on Android Chrome/PWA)
   * so the phone plays its native notification tone using the phone's Notification Volume stream
   * (مستوى صوت الإشعارات) + vibration, independent of Media Volume!
   */
  static async showDesktopNotification(params: {
    title: string;
    body: string;
    tag?: string;
    url?: string;
    onClick?: () => void;
  }): Promise<boolean> {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    if (Notification.permission !== 'granted') return false;

    const targetUrl = params.url || '/inbox';

    // 1. Prefer Service Worker showNotification (uses native Android/OS Notification Volume stream + vibrate)
    if ('serviceWorker' in navigator) {
      try {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(params.title, {
            body: params.body,
            icon: '/icons/icon-192x192.png',
            badge: '/icons/icon-192x192.png',
            tag: params.tag,
            dir: 'rtl',
            lang: 'ar',
            silent: false,
            renotify: true,
            vibrate: [200, 100, 200],
            data: { url: targetUrl },
          } as NotificationOptions);
          return true;
        }
      } catch {
        // Fall through to standard window.Notification on desktop if SW not ready
      }
    }

    // 2. Desktop fallback: standard Notification constructor
    try {
      const notif = new Notification(params.title, {
        body: params.body,
        icon: '/icons/icon-192x192.png',
        badge: '/icons/icon-192x192.png',
        tag: params.tag,
        dir: 'rtl',
        lang: 'ar',
        silent: false,
      });

      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus error
        }
        if (params.onClick) params.onClick();
        notif.close();
      };

      setTimeout(() => {
        try {
          notif.close();
        } catch {
          // Ignore close error
        }
      }, 9000);
      return true;
    } catch {
      // Fallback safely if OS blocks notification constructor
      return false;
    }
  }

  static updateDocumentTitle(unreadCount: number): void {
    if (typeof document === 'undefined') return;
    document.title =
      unreadCount > 0
        ? `(${unreadCount}) رسالة جديدة — ${DEFAULT_TITLE}`
        : DEFAULT_TITLE;
  }
}
