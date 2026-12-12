import React, { useState, useEffect, Suspense, lazy, useCallback } from 'react';
import { Header } from './components/Header.tsx';
import { L2Terminal } from './components/L2Terminal.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { NotificationCenter } from './components/NotificationCenter.tsx';
import {
  AuthLoginScreen,
  AuthSettingsModal,
  type OperatorProfile,
} from './components/AuthLoginModal.tsx';
import type { SystemHealth, ExecutionMode, ExchangeId } from './types.ts';
import { DEFAULT_SYSTEM_HEALTH } from './types.ts';

const RiskFirewallView = lazy(() =>
  import('./components/RiskFirewallView.tsx').then((m) => ({ default: m.RiskFirewallView }))
);
const IntelligenceView = lazy(() =>
  import('./components/IntelligenceView.tsx').then((m) => ({ default: m.IntelligenceView }))
);
const AiArenaView = lazy(() =>
  import('./components/AiArenaView.tsx').then((m) => ({ default: m.AiArenaView }))
);
const TopologyView = lazy(() =>
  import('./components/TopologyView.tsx').then((m) => ({ default: m.TopologyView }))
);
const SettingsConfigView = lazy(() =>
  import('./components/SettingsConfigView.tsx').then((m) => ({ default: m.SettingsConfigView }))
);
const UpdatesManagerView = lazy(() =>
  import('./components/UpdatesManagerView.tsx').then((m) => ({ default: m.UpdatesManagerView }))
);
const WalletPortfolioView = lazy(() =>
  import('./components/WalletPortfolioView.tsx').then((m) => ({ default: m.WalletPortfolioView }))
);

const AUTH_STORAGE_KEY = 'zima_auth_token';

export default function App() {
  const [activeTab, setActiveTab] = useState<string>('dashboard');
  const [health, setHealth] = useState<SystemHealth>(DEFAULT_SYSTEM_HEALTH);
  const [isNotificationCenterOpen, setIsNotificationCenterOpen] = useState<boolean>(false);
  const [unreadNotifCount, setUnreadNotifCount] = useState<number>(0);
  const [modeSwitchError, setModeSwitchError] = useState<string | null>(null);

  // Authentication state
  const [authChecking, setAuthChecking] = useState<boolean>(true);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [requireAuth, setRequireAuth] = useState<boolean>(true);
  const [hasCustomPassword, setHasCustomPassword] = useState<boolean>(false);
  const [sessionToken, setSessionToken] = useState<string | null>(() => {
    try {
      return localStorage.getItem(AUTH_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [operator, setOperator] = useState<OperatorProfile | null>(null);
  const [isAuthSettingsOpen, setIsAuthSettingsOpen] = useState<boolean>(false);

  const checkAuthStatus = async (tokenOverride?: string | null) => {
    const tok = tokenOverride !== undefined ? tokenOverride : sessionToken;
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (tok) {
        headers['x-zima-session'] = tok;
      }
      const res = await fetch('/api/auth/status', { headers }).catch(() => null);
      if (res && res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
        const data = await res.json();
        setIsAuthenticated(Boolean(data.authenticated));
        setRequireAuth(Boolean(data.requireAuth));
        setHasCustomPassword(Boolean(data.hasCustomPassword));
        if (data.operator) {
          setOperator(data.operator);
        }
      } else if (res && res.status === 401) {
        setIsAuthenticated(false);
      }
    } catch {
      // Graceful offline fallback
    } finally {
      setAuthChecking(false);
    }
  };

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/system/health', {
        headers: { Accept: 'application/json' },
      }).catch(() => null);

      if (!res || !res.ok) {
        return;
      }

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = await res.json();
        if (data && typeof data === 'object') {
          setHealth((prev) => ({
            ...prev,
            ...data,
            nodes: {
              ...prev.nodes,
              ...(data.nodes || {}),
            },
            activeBotProfile: data.activeBotProfile || prev.activeBotProfile,
          }));
        }
      }
    } catch {
      // Graceful degradation
    }
  }, []);

  useEffect(() => {
    checkAuthStatus();
    fetchHealth();
    const timer = setInterval(fetchHealth, 4000);
    return () => clearInterval(timer);
  }, [fetchHealth]);

  const handleLoginSuccess = (token: string, op: OperatorProfile) => {
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, token);
    } catch {
      // ignore storage error
    }
    setSessionToken(token);
    setOperator(op);
    setHasCustomPassword(true);
    setIsAuthenticated(true);
    fetchHealth();
  };

  const handleLogout = async () => {
    try {
      const headers: Record<string, string> = {};
      if (sessionToken) {
        headers['x-zima-session'] = sessionToken;
      }
      await fetch('/api/auth/logout', { method: 'POST', headers });
    } catch {
      // ignore
    }
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // ignore
    }
    setSessionToken(null);
    setIsAuthSettingsOpen(false);
    setIsAuthenticated(false);
    setRequireAuth(true);
  };

  const handleModeChange = async (newMode: ExecutionMode) => {
    setModeSwitchError(null);
    try {
      const res = await fetch('/api/system/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ mode: newMode }),
      }).catch(() => null);
      if (res && res.ok) {
        fetchHealth();
      } else if (res) {
        const errData = await res.json().catch(() => null);
        setModeSwitchError(errData?.error || `Не удалось переключить режим (HTTP ${res.status})`);
      }
    } catch {
      // safe fallback
    }
  };

  const handleExchangeChange = async (exchange: ExchangeId) => {
    try {
      setHealth((prev) => ({ ...prev, activeExchange: exchange }));
      const res = await fetch('/api/exchange/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ exchange }),
      }).catch(() => null);
      if (res && res.ok) {
        fetchHealth();
      }
    } catch {
      // safe fallback
    }
  };

  const handleKillSwitchTrigger = async () => {
    try {
      const res = await fetch('/api/kill-switch/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ reason: 'Ручная аварийная активация из веб-терминала' }),
      }).catch(() => null);
      if (res && res.ok) {
        fetchHealth();
      }
    } catch {
      // safe fallback
    }
  };

  const handleKillSwitchReset = async () => {
    try {
      const res = await fetch('/api/kill-switch/reset', {
        method: 'POST',
        headers: { Accept: 'application/json' },
      }).catch(() => null);
      if (res && res.ok) {
        fetchHealth();
      }
    } catch {
      // safe fallback
    }
  };

  if (!authChecking && !isAuthenticated) {
    return (
      <AuthLoginScreen
        hasCustomPassword={hasCustomPassword}
        defaultUsername={operator?.username || 'admin'}
        onLoginSuccess={handleLoginSuccess}
      />
    );
  }

  return (
    <div className="min-h-screen w-full max-w-[100vw] overflow-x-hidden bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-cyan-500 selection:text-slate-100">
      <Header
        health={health}
        onModeChange={handleModeChange}
        onExchangeChange={handleExchangeChange}
        onKillSwitchTrigger={handleKillSwitchTrigger}
        onKillSwitchReset={handleKillSwitchReset}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        operatorUsername={operator?.username || 'admin'}
        onOpenAuthSettings={() => setIsAuthSettingsOpen(true)}
        unreadNotificationsCount={unreadNotifCount}
        onOpenNotifications={() => setIsNotificationCenterOpen(true)}
      />

      <main className="flex-1 w-full max-w-[100vw] overflow-x-hidden pb-12">
        {modeSwitchError && (
          <div className="max-w-[1600px] mx-auto px-3 sm:px-4 pt-3">
            <div className="bg-amber-950/80 border border-amber-500/40 rounded-xl px-4 py-2.5 text-xs font-mono text-amber-200 flex flex-wrap items-center justify-between gap-3">
              <span>{modeSwitchError}</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setModeSwitchError(null);
                    setActiveTab('settings');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/40 text-cyan-200 font-bold transition"
                >
                  Настроить ключи OKX / Bybit
                </button>
                <button
                  type="button"
                  onClick={() => setModeSwitchError(null)}
                  className="px-2 py-1 text-slate-400 hover:text-slate-900 transition"
                >
                  Закрыть
                </button>
              </div>
            </div>
          </div>
        )}
        {activeTab === 'dashboard' && (
          <DashboardView
            mode={health?.mode ?? 'LIVE'}
            okxDemoTrading={health?.okxDemoTrading !== false}
          />
        )}

        {activeTab === 'terminal' && (
          <L2Terminal
            mode={health?.mode ?? 'LIVE'}
            isKillSwitchActive={health?.isKillSwitchActive ?? false}
            activeExchange={health?.activeExchange ?? 'OKX'}
            okxDemoTrading={health?.okxDemoTrading !== false}
            onRefreshHealth={fetchHealth}
          />
        )}

        <Suspense
          fallback={
            <div className="max-w-[1600px] mx-auto px-4 py-12 flex items-center justify-center text-xs font-mono text-slate-400">
              Загрузка модуля терминала...
            </div>
          }
        >
          {activeTab === 'wallet' && (
            <WalletPortfolioView
              mode={health?.mode ?? 'LIVE'}
              activeExchange={health?.activeExchange ?? 'OKX'}
              okxDemoTrading={health?.okxDemoTrading !== false}
              onRefreshHealth={fetchHealth}
            />
          )}

          {activeTab === 'firewall' && (
            <RiskFirewallView
              health={health}
              onKillSwitchTrigger={handleKillSwitchTrigger}
              onKillSwitchReset={handleKillSwitchReset}
            />
          )}

          {activeTab === 'intelligence' && <IntelligenceView />}

          {activeTab === 'arena' && <AiArenaView />}

          {activeTab === 'topology' && <TopologyView health={health} />}

          {activeTab === 'settings' && <SettingsConfigView />}

          {activeTab === 'updates' && <UpdatesManagerView />}
        </Suspense>
      </main>

      {/* Global Notification Center & Floating Toasts */}
      <NotificationCenter
        isOpen={isNotificationCenterOpen}
        onClose={() => setIsNotificationCenterOpen(false)}
        onUnreadCountChange={setUnreadNotifCount}
      />

      {/* Operator Security & Credentials Modal */}
      <AuthSettingsModal
        isOpen={isAuthSettingsOpen}
        onClose={() => setIsAuthSettingsOpen(false)}
        operator={operator}
        requireAuth={requireAuth}
        hasCustomPassword={hasCustomPassword}
        sessionToken={sessionToken}
        onUpdated={(newOp, newReq, newHasCustom) => {
          setOperator(newOp);
          setRequireAuth(newReq);
          setHasCustomPassword(newHasCustom);
        }}
        onLogout={handleLogout}
      />

      {/* Minimalist Footer */}
      <footer className="border-t border-slate-800] bg-slate-950 px-4 py-3 text-slate-500 text-xs">
        <div className="max-w-[1600px] mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="text-slate-400 font-medium">ZimaTrade</span>
            <span aria-hidden="true">·</span>
            <span>
              Мультибиржевой поток L2 ({health?.activeExchange === 'OKX' ? 'OKX V5' : 'Bybit V5'})
            </span>
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px]">
            <span>
              {health?.mode === 'LIVE'
                ? health?.activeExchange === 'OKX' && health?.okxDemoTrading !== false
                  ? 'Режим: LIVE · OKX DEMO'
                  : `Режим: LIVE · ${health?.activeExchange ?? 'OKX'}`
                : `Режим LIVE · OKX · вход только по решению нейросети-дирижёра`}
            </span>
            <span aria-hidden="true">·</span>
            <span className={health?.isKillSwitchActive ? 'text-rose-400' : 'text-emerald-400'}>
              {health?.isKillSwitchActive
                ? 'Kill-Switch Активен'
                : `Риск-Контроль 0.9–1.0% / ${health?.mode === 'LIVE' && health?.okxDemoTrading === false ? '2.0%' : '3.0%'}`}
            </span>
          </div>
        </div>
      </footer>
    </div>
  );
}
