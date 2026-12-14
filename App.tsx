import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  Bell,
  ClipboardCheck,
  ClipboardList,
  Gauge,
  LogOut,
  Moon,
  Package,
  Sun,
  Truck,
  Users,
  X,
} from 'lucide-react';
import { EquipmentView } from './components/EquipmentView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LogMaintenanceModal } from './components/LogMaintenanceModal';
import { NotificationsView } from './components/NotificationsView';
import { PartsInventoryView } from './components/PartsInventoryView';
import { PhotoLightbox } from './components/PhotoLightbox';
import { PinLoginScreen } from './components/PinLoginScreen';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ReportIssueModal } from './components/ReportIssueModal';
import { TeamAdminView } from './components/TeamAdminView';
import { TicketDetailModal } from './components/TicketDetailModal';
import { WorkQueueView } from './components/WorkQueueView';
import { FleetProvider, useFleet } from './context/FleetContext';
import type { AppNotification, IssueTicket, MaintenanceLog, PhotoAttachment } from './types/domain';
import { canManageUsers, formatShortTime, getRoleLabel } from './utils/fleetLogic';

type NavTab = 'queue' | 'equipment' | 'parts' | 'notifications' | 'team';

const TAB_TITLES: Record<NavTab, string> = {
  queue: 'Work Queue',
  equipment: 'Equipment & Specs',
  parts: 'Parts Inventory',
  notifications: 'Notifications',
  team: 'Team & PINs',
};

const FleetShell: React.FC = () => {
  const {
    loading,
    currentUser,
    tickets,
    maintenanceLogs,
    unreadCount,
    theme,
    toggleTheme,
    logout,
    liveBanner,
    dismissLiveBanner,
    markNotificationRead,
  } = useFleet();

  const [activeTab, setActiveTab] = useState<NavTab>('queue');
  const [selectedEquipmentId, setSelectedEquipmentId] = useState<string | null>(null);
  const [activeTicketId, setActiveTicketId] = useState<string | null>(null);
  const [reportModalEquipmentId, setReportModalEquipmentId] = useState<string | null | undefined>(
    undefined
  );
  const [logMaintEquipmentId, setLogMaintEquipmentId] = useState<string | null | undefined>(
    undefined
  );
  const [editingMaintLogId, setEditingMaintLogId] = useState<string | null>(null);
  const [lightboxPhoto, setLightboxPhoto] = useState<PhotoAttachment | null>(null);

  const activeTicket: IssueTicket | null = useMemo(
    () => (activeTicketId ? tickets.find((t) => t.id === activeTicketId) ?? null : null),
    [tickets, activeTicketId]
  );

  const editingMaintenanceLog: MaintenanceLog | null = useMemo(
    () =>
      editingMaintLogId ? maintenanceLogs.find((l) => l.id === editingMaintLogId) ?? null : null,
    [maintenanceLogs, editingMaintLogId]
  );

  const handleLogout = () => {
    setActiveTab('queue');
    setSelectedEquipmentId(null);
    setActiveTicketId(null);
    setReportModalEquipmentId(undefined);
    setLogMaintEquipmentId(undefined);
    setEditingMaintLogId(null);
    setLightboxPhoto(null);
    logout();
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-zinc-950">
        <div className="text-sm font-semibold text-slate-600 dark:text-zinc-400">
          Loading local fleet database...
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <>
        <PinLoginScreen />
        <OfflineIndicator />
      </>
    );
  }

  const isAdmin = canManageUsers(currentUser.role);

  const navItems: Array<{
    id: NavTab;
    label: string;
    shortLabel: string;
    icon: React.FC<{ className?: string }>;
    badge?: number;
  }> = [
    { id: 'queue', label: 'Work Queue', shortLabel: 'Queue', icon: ClipboardList },
    { id: 'equipment', label: 'Equipment', shortLabel: 'Fleet', icon: Truck },
    { id: 'parts', label: 'Parts Inventory', shortLabel: 'Parts', icon: Package },
    {
      id: 'notifications',
      label: 'Notifications',
      shortLabel: 'Alerts',
      icon: Bell,
      badge: unreadCount,
    },
    ...(isAdmin
      ? [{ id: 'team' as NavTab, label: 'Team & PINs', shortLabel: 'Team', icon: Users }]
      : []),
  ];

  // Fallback if switched from admin to non-admin while on team tab
  const resolvedTab: NavTab = !isAdmin && activeTab === 'team' ? 'queue' : activeTab;

  const handleOpenNotificationTarget = (notification: AppNotification) => {
    if (notification.ticketId) {
      const exists = tickets.some((t) => t.id === notification.ticketId);
      if (exists) {
        setActiveTab('queue');
        setActiveTicketId(notification.ticketId);
        return;
      }
    }
    setActiveTab('equipment');
    setSelectedEquipmentId(notification.equipmentId);
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-50">
      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:flex lg:w-60 lg:flex-col lg:fixed lg:inset-y-0 border-r border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-4 dark:border-zinc-800">
          <img
            src="/icon.svg"
            alt="CPO Maintenance logo"
            className="h-8 w-8 rounded-md shrink-0"
          />
          <span className="font-display text-base font-bold tracking-tight whitespace-nowrap">
            CPO Maintenance
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = resolvedTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  if (item.id !== 'equipment') setSelectedEquipmentId(null);
                }}
                aria-current={active ? 'page' : undefined}
                className={`flex min-h-[44px] w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-semibold transition-colors duration-75 ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-zinc-300 dark:hover:bg-zinc-800'
                }`}
              >
                <span className="flex items-center gap-2.5 whitespace-nowrap">
                  <Icon className="h-4 w-4 shrink-0" />
                  {item.label}
                </span>
                {typeof item.badge === 'number' && item.badge > 0 && (
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums ${
                      active
                        ? 'bg-red-500 text-white'
                        : 'bg-red-600 text-white'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Sidebar Footer: Install, Theme, Active Session & 1-tap Switch User */}
        <div className="space-y-2.5 border-t border-slate-200 p-3 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              className="flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="h-4 w-4" aria-hidden="true" />
                  <span>Light Mode</span>
                </>
              ) : (
                <>
                  <Moon className="h-4 w-4" aria-hidden="true" />
                  <span>Dark Mode</span>
                </>
              )}
            </button>
            <PWAInstallButton compact />
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
            <div className="truncate text-sm font-bold text-slate-900 dark:text-zinc-50">
              {currentUser.name}
            </div>
            <div className="truncate text-xs text-slate-500 dark:text-zinc-400">
              {getRoleLabel(currentUser.role)}
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="mt-2.5 flex min-h-[40px] w-full items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              Switch User / Logout
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col lg:pl-60">
        {/* Compact Sticky Top Header (Mobile: 52px / Desktop: 56px) */}
        <header className="sticky top-0 z-30 grid h-[52px] lg:h-14 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-slate-200 bg-white/95 px-3 sm:px-4 lg:px-6 backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-900/95">
          <div className="flex min-w-0 items-center gap-2.5">
            <h1 className="truncate text-base lg:text-lg font-bold tracking-tight text-slate-900 dark:text-zinc-50">
              {TAB_TITLES[resolvedTab]}
            </h1>
          </div>

          <div className="flex items-center justify-center">
            <img
              src="/icon.svg"
              alt="CPO Maintenance logo"
              className="h-8 w-8 lg:h-9 lg:w-9 rounded-md shrink-0"
            />
          </div>

          {/* Mobile Active Session + Theme + Switch Controls */}
          <div className="flex items-center justify-end gap-1.5 lg:gap-2.5 shrink-0">
            <div className="hidden sm:flex lg:hidden items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-400">
              <span className="font-semibold text-slate-900 dark:text-zinc-100">
                {currentUser.name}
              </span>
            </div>

            <div className="lg:hidden flex items-center gap-1">
              <PWAInstallButton compact />
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-700 hover:bg-slate-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                aria-label={`Switch user (signed in as ${currentUser.name})`}
                className="flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap"
              >
                <span className="max-w-[84px] truncate">{currentUser.name.split(' ')[0]}</span>
                <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </button>
            </div>

            {/* Desktop active session compact indicator in header */}
            <div className="hidden lg:flex items-center gap-3 text-xs text-slate-600 dark:text-zinc-400">
              <span>
                Active: <strong className="text-slate-900 dark:text-zinc-100">{currentUser.name}</strong>
                {' · '}
                {getRoleLabel(currentUser.role)}
              </span>
            </div>
          </div>
        </header>

        {/* Live In-App Alert Banner */}
        {liveBanner && (
          <div
            role="status"
            aria-live="polite"
            className={`border-b px-4 lg:px-6 py-2.5 ${
              liveBanner.urgency === 'URGENT'
                ? 'border-red-500/30 bg-red-600 text-white'
                : liveBanner.kind === 'maintenance_review_needed' ||
                    liveBanner.kind === 'pm_interval_due'
                  ? 'border-amber-500/30 bg-amber-600 text-white'
                  : 'border-blue-500/30 bg-slate-900 text-white dark:bg-zinc-800'
            }`}
          >
            <div className="mx-auto flex max-w-6xl items-center justify-between gap-2">
              <button
                type="button"
                onClick={async () => {
                  await markNotificationRead(liveBanner.id);
                  handleOpenNotificationTarget(liveBanner);
                }}
                className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden text-left"
              >
                {liveBanner.kind === 'pm_interval_due' ? (
                  <Gauge className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : liveBanner.urgency === 'URGENT' ? (
                  <AlertOctagon className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : liveBanner.kind === 'maintenance_review_needed' ? (
                  <ClipboardCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <Bell className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
                <div className="min-w-0 flex-1 overflow-hidden">
                  <div className="flex items-baseline gap-1.5 text-xs sm:text-sm">
                    <span className="font-bold whitespace-nowrap shrink-0">{liveBanner.title}</span>
                    <span className="truncate opacity-95">{liveBanner.message}</span>
                    <span className="hidden lg:inline font-mono text-xs opacity-75 whitespace-nowrap shrink-0">
                      ({liveBanner.actorName} · {formatShortTime(liveBanner.createdAt)})
                    </span>
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={dismissLiveBanner}
                aria-label="Dismiss alert banner"
                className="flex h-9 w-9 items-center justify-center rounded hover:bg-white/15 shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        {/* Workspace Content */}
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-5 pb-24 lg:px-6 lg:py-6 lg:pb-8">
          {resolvedTab === 'queue' && (
            <WorkQueueView
              onOpenReportIssue={(eqId) => setReportModalEquipmentId(eqId ?? null)}
              onOpenLogMaintenance={(eqId) => setLogMaintEquipmentId(eqId ?? null)}
              onEditMaintenanceLog={(log) => setEditingMaintLogId(log.id)}
              onSelectTicket={(t) => setActiveTicketId(t.id)}
              onOpenEquipment={(eqId) => {
                setActiveTab('equipment');
                setSelectedEquipmentId(eqId);
              }}
              onPreviewPhoto={setLightboxPhoto}
            />
          )}

          {resolvedTab === 'equipment' && (
            <EquipmentView
              selectedEquipmentId={selectedEquipmentId}
              onSelectEquipment={setSelectedEquipmentId}
              onReportIssueForUnit={(eqId) => setReportModalEquipmentId(eqId)}
              onLogMaintenanceForUnit={(eqId) => setLogMaintEquipmentId(eqId)}
              onEditMaintenanceLog={(log) => setEditingMaintLogId(log.id)}
              onPreviewPhoto={setLightboxPhoto}
            />
          )}

          {resolvedTab === 'parts' && <PartsInventoryView />}

          {resolvedTab === 'notifications' && (
            <NotificationsView onOpenNotificationTarget={handleOpenNotificationTarget} />
          )}

          {resolvedTab === 'team' && isAdmin && <TeamAdminView />}
        </main>
      </div>

      {/* Mobile Fixed Bottom Tab Bar (60px height; combined with 52px header = 112px / 844px = 13.2% <= 15% cap) */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-40 border-t border-slate-200 bg-white/95 backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-900/95 lg:hidden pb-safe"
      >
        <div
          className={`grid h-[60px] items-center ${
            navItems.length === 5 ? 'grid-cols-5' : 'grid-cols-4'
          }`}
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = resolvedTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  if (item.id !== 'equipment') setSelectedEquipmentId(null);
                }}
                aria-current={active ? 'page' : undefined}
                className={`relative flex h-full flex-col items-center justify-center gap-0.5 transition-colors ${
                  active
                    ? 'text-blue-600 dark:text-blue-400'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                <span className="relative">
                  <Icon className="h-5 w-5" />
                  {typeof item.badge === 'number' && item.badge > 0 && (
                    <span className="absolute -right-2.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded bg-red-600 px-1 font-mono text-[10px] font-bold text-white tabular-nums">
                      {item.badge}
                    </span>
                  )}
                </span>
                <span className="text-[11px] font-semibold leading-tight">{item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Modals & Lightbox */}
      {reportModalEquipmentId !== undefined && (
        <ReportIssueModal
          initialEquipmentId={reportModalEquipmentId ?? undefined}
          onClose={() => setReportModalEquipmentId(undefined)}
          onPreviewPhoto={setLightboxPhoto}
        />
      )}

      {logMaintEquipmentId !== undefined && (
        <LogMaintenanceModal
          initialEquipmentId={logMaintEquipmentId ?? undefined}
          onClose={() => setLogMaintEquipmentId(undefined)}
          onPreviewPhoto={setLightboxPhoto}
        />
      )}

      {editingMaintenanceLog && (
        <LogMaintenanceModal
          existingLog={editingMaintenanceLog}
          onClose={() => setEditingMaintLogId(null)}
          onPreviewPhoto={setLightboxPhoto}
        />
      )}

      {activeTicket && (
        <TicketDetailModal
          ticket={activeTicket}
          onClose={() => setActiveTicketId(null)}
          onPreviewPhoto={setLightboxPhoto}
          onOpenEquipment={(eqId) => {
            setActiveTab('equipment');
            setSelectedEquipmentId(eqId);
          }}
        />
      )}

      <PhotoLightbox photo={lightboxPhoto} onClose={() => setLightboxPhoto(null)} />
      <OfflineIndicator />
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <FleetProvider>
        <FleetShell />
      </FleetProvider>
    </ErrorBoundary>
  );
}
