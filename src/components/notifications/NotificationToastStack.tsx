import React from 'react';
import { BellRing, X } from 'lucide-react';
import { useNotifications } from '../../features/notifications/NotificationsContext';
import { ChannelIcon } from '../common/ChannelIcon';

export const NotificationToastStack: React.FC = () => {
  const { activeToasts, dismissToast, openConversationFromAlert } = useNotifications();

  if (activeToasts.length === 0) return null;

  return (
    <div
      className="fixed bottom-5 left-5 z-[60] flex flex-col gap-2.5 w-80 sm:w-96 max-w-[calc(100vw-2.5rem)] pointer-events-none"
      dir="rtl"
    >
      {activeToasts.map((toast) => (
        <div
          key={toast.id}
          onClick={() => openConversationFromAlert(toast)}
          className="pointer-events-auto group bg-white border border-brand-200 shadow-2xl shadow-slate-900/15 rounded-2xl p-3.5 flex items-start gap-3 cursor-pointer hover:border-brand-400 hover:bg-brand-50/30 transition-all animate-in slide-in-from-bottom-4 fade-in"
        >
          <div className="relative shrink-0 mt-0.5">
            <ChannelIcon channel={toast.channel} className="w-9 h-9" />
            <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-brand-600 text-white flex items-center justify-center ring-2 ring-white">
              <BellRing className="w-2.5 h-2.5" />
            </span>
          </div>

          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-slate-900 truncate">{toast.title}</p>
              <span className="text-[10px] text-slate-400 shrink-0">الآن</span>
            </div>
            <p className="text-xs text-slate-600 line-clamp-2 mt-0.5 leading-relaxed">
              {toast.body}
            </p>
            <p className="text-[10px] font-semibold text-brand-600 mt-1.5 group-hover:underline">
              اضغط لفتح المحادثة والرد فوراً ←
            </p>
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              dismissToast(toast.id);
            }}
            className="p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
            title="إغلاق الإشعار"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
};
