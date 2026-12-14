import React, { useState, useEffect } from 'react';
import { Outlet } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { processGatewaySync } from '../services/channels/gatewaySyncWorker';
import { MessengerService } from '../services/channels/messenger.service';
import { SlaMonitorService } from '../services/assignment/SlaMonitorService';
import { AutoAssignmentService } from '../services/assignment/AutoAssignmentService';

export const AppLayout: React.FC = () => {
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // Global background services: Inbound WhatsApp Sync, Messenger Sync, SLA Escalation, and Waiting Queue Processing
  useEffect(() => {
    // 1. Process WhatsApp Gateway Sync periodically
    processGatewaySync();
    const syncTimer = setInterval(() => {
      processGatewaySync();
    }, 4000);

    // 2. Sync Facebook Messenger Inbox periodically as a safety net (real-time delivery handled by Meta Webhook)
    const runMessengerSync = () => {
      MessengerService.syncPageInbox({
        limitConversations: 15,
        silentIfUnconfigured: true,
      }).catch((err) => {
        console.warn('Background Messenger sync warning:', err);
      });
    };
    const messengerInitialTimer = setTimeout(runMessengerSync, 2000);
    const messengerTimer = setInterval(runMessengerSync, 15000);

    // 3. First Response SLA Monitor & Waiting Queue Auto-Assignment periodically (every 30 seconds)
    const runSlaAndQueue = async () => {
      try {
        await SlaMonitorService.checkAndEscalateBreachedConversations();
        await AutoAssignmentService.processWaitingQueue();
      } catch (err) {
        console.warn('Background SLA/Queue check warning:', err);
      }
    };

    const slaInitialTimer = setTimeout(runSlaAndQueue, 5000);
    const slaTimer = setInterval(runSlaAndQueue, 30000);

    return () => {
      clearInterval(syncTimer);
      clearTimeout(messengerInitialTimer);
      clearInterval(messengerTimer);
      clearTimeout(slaInitialTimer);
      clearInterval(slaTimer);
    };
  }, []);

  return (
    <div className="flex h-screen bg-slate-50 overflow-hidden font-sans">
      {/* Sidebar (Desktop static, Mobile drawer) */}
      <Sidebar isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        <Topbar onMenuClick={() => setIsSidebarOpen(true)} />

        <main className="flex-1 overflow-y-auto bg-slate-50/70 p-4 sm:p-6 lg:p-8">
          <div className="max-w-7xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
};
