import React, { useState, useRef, useEffect } from 'react';
import {
  Menu,
  Search,
  Bell,
  BellRing,
  Database,
  Radio,
  Volume2,
  VolumeX,
  CheckCheck,
  Trash2,
  Sparkles,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useAgentPresence } from '../hooks/useAgentPresence';
import { InstallPwaButton } from '../components/pwa/InstallPwaButton';
import { useNotifications } from '../features/notifications/NotificationsContext';
import { ChannelIcon } from '../components/common/ChannelIcon';

interface TopbarProps {
  onMenuClick: () => void;
}

export const Topbar: React.FC<TopbarProps> = ({ onMenuClick }) => {
  const { isFirebaseReady, user } = useAuth();
  const { currentStatus, setPresenceStatus } = useAgentPresence();
  const {
    notifications,
    unreadAlertsCount,
    totalUnreadMessages,
    soundEnabled,
    browserPermission,
    hasRecentPulse,
    toggleSound,
    testNotification,
    requestBrowserNotifications,
    markAllAlertsRead,
    clearAllAlerts,
    openConversationFromAlert,
  } = useNotifications();

  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const notifDropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isNotifOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (notifDropdownRef.current && !notifDropdownRef.current.contains(e.target as Node)) {
        setIsNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isNotifOpen]);

  const badgeCount = Math.max(unreadAlertsCount, totalUnreadMessages);

  return (
    <header className="h-16 bg-white border-b border-slate-200/80 px-4 sm:px-6 flex items-center justify-between sticky top-0 z-30">
      {/* Right side: Mobile Menu + Search */}
      <div className="flex items-center gap-3 flex-1 max-w-lg">
        <button
          onClick={onMenuClick}
          className="lg:hidden p-2 rounded-lg text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus:outline-none"
          aria-label="فتح القائمة"
        >
          <Menu className="w-5 h-5" />
        </button>

        <div className="relative w-full">
          <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="بحث في المحادثات، العملاء، الرسائل..."
            className="w-full pl-4 pr-9 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand-500/20 focus:border-brand-500 transition-colors placeholder:text-slate-400"
          />
        </div>
      </div>

      {/* Left side: System status & Actions */}
      <div className="flex items-center gap-2 sm:gap-3">
        {/* PWA Mobile App Install Button */}
        <InstallPwaButton variant="topbar" />

        {/* Firebase Environment Status Indicator */}
        <div
          title={isFirebaseReady ? 'متصل بقاعدة بيانات Firebase المباشرة' : 'وضع التطوير التجريبي المبدئي (بانتظار مفاتيح .env)'}
          className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${
            isFirebaseReady
              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
              : 'bg-amber-50 text-amber-700 border-amber-200'
          }`}
        >
          <Database className="w-3.5 h-3.5" />
          <span>{isFirebaseReady ? 'Firebase متصل' : 'وضع التطوير'}</span>
        </div>

        {/* Channels Live Status Indicator */}
        <div className="hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-600 border border-slate-200">
          <Radio className="w-3 h-3 text-emerald-500 animate-pulse" />
          <span>القنوات: نشطة</span>
        </div>

        {/* Quick Sound Mute/Unmute Toggle */}
        <button
          type="button"
          onClick={toggleSound}
          className={`p-2 rounded-xl transition-colors cursor-pointer ${
            soundEnabled
              ? 'text-emerald-600 bg-emerald-50/70 hover:bg-emerald-100'
              : 'text-slate-400 bg-slate-100 hover:bg-slate-200'
          }`}
          title={soundEnabled ? 'صوت التنبيهات مفعّل (اضغط للكتم)' : 'صوت التنبيهات مكتوم (اضغط للتفعيل)'}
        >
          {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
        </button>

        {/* Notifications Bell & Live Dropdown */}
        <div className="relative" ref={notifDropdownRef}>
          <button
            type="button"
            onClick={() => {
              setIsNotifOpen((prev) => !prev);
              if (!isNotifOpen && unreadAlertsCount > 0) {
                markAllAlertsRead();
              }
            }}
            className={`relative p-2 rounded-xl transition-colors cursor-pointer ${
              isNotifOpen
                ? 'bg-brand-50 text-brand-700'
                : badgeCount > 0
                ? 'text-brand-700 bg-brand-50/60 hover:bg-brand-100/70'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
            title="مركز الإشعارات والتنبيهات"
          >
            {hasRecentPulse ? (
              <BellRing className="w-5 h-5 animate-bounce text-brand-600" />
            ) : (
              <Bell className="w-5 h-5" />
            )}
            {badgeCount > 0 && (
              <span className="absolute -top-0.5 -left-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold flex items-center justify-center ring-2 ring-white shadow-sm">
                {badgeCount > 99 ? '99+' : badgeCount}
              </span>
            )}
          </button>

          {isNotifOpen && (
            <div className="absolute left-0 mt-2 w-80 sm:w-96 bg-white border border-slate-200 rounded-2xl shadow-2xl shadow-slate-900/15 z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
              {/* Header */}
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                <div>
                  <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                    <BellRing className="w-3.5 h-3.5 text-brand-600" />
                    <span>التنبيهات والإشعارات الفورية</span>
                  </h3>
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    {totalUnreadMessages > 0
                      ? `لديك ${totalUnreadMessages} رسالة غير مقروءة حالياً`
                      : 'لا توجد رسائل غير مقروءة'}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={testNotification}
                    className="px-2 py-1 text-[10px] font-bold bg-white hover:bg-brand-50 text-brand-700 border border-slate-200 rounded-lg cursor-pointer flex items-center gap-1"
                    title="تجربة الصوت والإشعار الآن"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>تجربة</span>
                  </button>
                  {notifications.length > 0 && (
                    <button
                      type="button"
                      onClick={clearAllAlerts}
                      className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                      title="مسح سجل الإشعارات"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Desktop Notification Permission Prompt Banner */}
              {browserPermission === 'default' && (
                <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-2">
                  <p className="text-[11px] text-amber-900 font-medium leading-snug">
                    فعّل إشعارات سطح المكتب لتصلك التنبيهات حتى لو كان المتصفح مصغراً.
                  </p>
                  <button
                    type="button"
                    onClick={requestBrowserNotifications}
                    className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-bold shrink-0 cursor-pointer"
                  >
                    تفعيل الآن
                  </button>
                </div>
              )}

              {browserPermission === 'denied' && (
                <div className="px-4 py-2 bg-rose-50 border-b border-rose-200 text-[10px] text-rose-700">
                  إشعارات المتصفح محظورة من إعدادات Chrome — اضغط أيقونة القفل بجانب الرابط لتفعيلها (الصوت الداخلي والتنبيهات داخل الصفحة ما زالت تعمل).
                </div>
              )}

              {/* Notifications List */}
              <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {notifications.length === 0 ? (
                  <div className="py-10 px-4 text-center">
                    <Bell className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="text-xs font-semibold text-slate-600">لا توجد تنبيهات جديدة بعد</p>
                    <p className="text-[11px] text-slate-400 mt-1">
                      سيظهر هنا ويدق الجرس فور وصول أي رسالة جديدة من واتساب أو ماسنجر.
                    </p>
                  </div>
                ) : (
                  notifications.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setIsNotifOpen(false);
                        openConversationFromAlert(item);
                      }}
                      className={`w-full text-right px-4 py-3 flex items-start gap-3 hover:bg-slate-50 transition-colors cursor-pointer ${
                        !item.isRead ? 'bg-brand-50/40' : ''
                      }`}
                    >
                      <ChannelIcon channel={item.channel} className="w-8 h-8 shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-bold text-slate-900 truncate">{item.title}</p>
                          <span className="text-[10px] text-slate-400 shrink-0">
                            {new Date(item.timestamp).toLocaleTimeString('ar-SA', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-600 line-clamp-2 mt-0.5">{item.body}</p>
                      </div>
                    </button>
                  ))
                )}
              </div>

              {/* Footer */}
              <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-[11px]">
                <button
                  type="button"
                  onClick={toggleSound}
                  className="font-semibold text-slate-600 hover:text-slate-900 flex items-center gap-1.5 cursor-pointer"
                >
                  {soundEnabled ? (
                    <>
                      <Volume2 className="w-3.5 h-3.5 text-emerald-600" />
                      <span>الصوت مفعّل</span>
                    </>
                  ) : (
                    <>
                      <VolumeX className="w-3.5 h-3.5 text-slate-400" />
                      <span>الصوت مكتوم</span>
                    </>
                  )}
                </button>
                {notifications.length > 0 && (
                  <button
                    type="button"
                    onClick={markAllAlertsRead}
                    className="font-semibold text-brand-600 hover:text-brand-800 flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCheck className="w-3.5 h-3.5" />
                    <span>تحديد الكل كمقروء</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* User Presence & Avatar Chip */}
        <div className="flex items-center gap-2 pr-2 border-r border-slate-200">
          {/* Presence Status Selector */}
          <select
            value={currentStatus}
            onChange={(e) => setPresenceStatus(e.target.value as any)}
            title="حالة التواجد لاستقبال المحادثات"
            className={`text-xs font-bold rounded-full px-2 py-1 border transition-colors cursor-pointer focus:outline-none ${
              currentStatus === 'available'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                : currentStatus === 'busy'
                ? 'bg-amber-50 text-amber-700 border-amber-300'
                : currentStatus === 'away'
                ? 'bg-orange-50 text-orange-700 border-orange-300'
                : 'bg-slate-100 text-slate-600 border-slate-300'
            }`}
          >
            <option value="available">🟢 متاح</option>
            <option value="busy">🟡 مشغول</option>
            <option value="away">🟠 استراحة</option>
            <option value="offline">⚪ غير متصل</option>
          </select>

          <div className="w-8 h-8 rounded-full bg-brand-600 text-white flex items-center justify-center font-bold text-xs relative">
            {user?.displayName?.charAt(0) || 'U'}
            <span
              className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-white ${
                currentStatus === 'available'
                  ? 'bg-emerald-500'
                  : currentStatus === 'busy'
                  ? 'bg-amber-500'
                  : currentStatus === 'away'
                  ? 'bg-orange-500'
                  : 'bg-slate-400'
              }`}
            />
          </div>
          <span className="hidden sm:inline text-xs font-bold text-slate-700 max-w-[100px] truncate">
            {user?.displayName}
          </span>
        </div>
      </div>
    </header>
  );
};
