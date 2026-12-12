import React from 'react';
import {
  ShieldAlert,
  ShieldCheck,
  Activity,
  Zap,
  Radio,
  Server,
  RefreshCw,
  Key,
  Wallet,
  Power,
  Lock,
  Bell,
  Moon,
  Pause,
  LayoutDashboard,
} from 'lucide-react';
import { MetricTooltip } from './MetricTooltip.tsx';
import type { SystemHealth, ExecutionMode, ExchangeId } from '../types.ts';

interface HeaderProps {
  health: SystemHealth | null;
  onModeChange: (mode: ExecutionMode) => void;
  onExchangeChange?: (exchange: ExchangeId) => void;
  onKillSwitchTrigger: () => void;
  onKillSwitchReset: () => void;
  activeTab: string;
  onSelectTab: (tab: string) => void;
  operatorUsername?: string;
  onOpenAuthSettings?: () => void;
  unreadNotificationsCount?: number;
  onOpenNotifications?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  health,
  onModeChange,
  onExchangeChange,
  onKillSwitchTrigger,
  onKillSwitchReset,
  activeTab,
  onSelectTab,
  operatorUsername,
  onOpenAuthSettings,
  unreadNotificationsCount = 0,
  onOpenNotifications,
}) => {
  const isKillSwitch = health?.isKillSwitchActive ?? false;
  const activeExchange: ExchangeId = health?.activeExchange ?? 'OKX';
  const isOkxDemo = health?.okxDemoTrading !== false;
  const drawdown = health?.drawdownPct ?? -1.42;
  const walletBalance = (health?.capitalUsdt ?? 10) + (health?.totalRealizedPnlUsdt ?? 0.76);

  const tabs = [
    {
      id: 'dashboard',
      label: 'Главная',
      icon: LayoutDashboard,
      hint: 'Баланс, статистика, открытые позиции, новости и решения дирижёра',
    },
    {
      id: 'terminal',
      label: 'Терминал',
      icon: Activity,
      hint: 'График, биржевой стакан заявок (Bybit / OKX) и открытие сделок',
    },
    {
      id: 'wallet',
      label: 'Портфель',
      icon: Wallet,
      hint: 'Баланс, кривая капитала, PnL и контроль рисков',
    },
    {
      id: 'arena',
      label: 'Стратегии',
      icon: Zap,
      hint: 'Торговые боты, веса факторов и дирижёр нейросети',
    },
    {
      id: 'firewall',
      label: 'Риск-Контроль',
      icon: isKillSwitch ? ShieldAlert : ShieldCheck,
      hint: 'Защитные лимиты просадки и безопасности счета',
    },
    {
      id: 'intelligence',
      label: 'Сигналы TG',
      icon: Radio,
      hint: 'Анализ и фильтрация сигналов из Telegram-каналов',
    },
    {
      id: 'topology',
      label: 'Сеть',
      icon: Server,
      hint: 'Состояние узлов и задержки до биржевых шлюзов (Bybit / OKX)',
    },
    {
      id: 'settings',
      label: 'ТГ-Бот & API',
      icon: Key,
      hint: 'Уведомления в Telegram (@zimatradeai_bot) и ключи API бирж (Bybit / OKX)',
    },
    {
      id: 'updates',
      label: 'Система',
      icon: RefreshCw,
      hint: 'Резервные копии и версии модулей',
    },
  ];

  const exchangeBtn = (isActive: boolean) =>
    `px-2.5 py-1 rounded-md flex items-center gap-1.5 transition ${
      isActive ? 'bg-white/[0.07] text-slate-50 font-semibold' : 'text-slate-400 hover:text-slate-200'
    }`;

  return (
    <header className="sticky top-0 z-50 w-full bg-[#0A0A09]/90 backdrop-blur-xl border-b border-white/[0.07]">
      <div className="max-w-[1600px] mx-auto px-3 sm:px-5">
        <div className="min-h-14 py-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {/* Brand + exchange */}
          <div className="flex items-center gap-3 shrink-0">
            <div className="w-8 h-8 rounded-lg border border-white/[0.1] bg-slate-900 flex items-center justify-center text-cyan-400">
              <Activity className="w-4 h-4" />
            </div>
            <span className="font-bold tracking-tight text-[15px] text-slate-50 whitespace-nowrap">ZimaTrade</span>
            <div className="flex items-center bg-slate-900 p-0.5 rounded-lg border border-white/[0.08] text-[11px] font-mono">
              <button
                type="button"
                onClick={() => onExchangeChange?.('BYBIT')}
                title={`Активный поток биржи Bybit V5 (${health?.pings.bybit ?? 24} мс)`}
                className={exchangeBtn(activeExchange === 'BYBIT')}
              >
                <span>Bybit</span>
                <span className="hidden lg:inline text-[10px] text-slate-500">{health?.pings.bybit ?? 24}ms</span>
              </button>
              <button
                type="button"
                onClick={() => onExchangeChange?.('OKX')}
                title={`Активный поток биржи OKX V5 (${isOkxDemo ? 'OKX Demo Trading — виртуальный суб-счёт' : 'OKX Real — основной счёт'} · ${health?.pings.okx ?? 32} мс)`}
                className={exchangeBtn(activeExchange === 'OKX')}
              >
                <span>OKX</span>
                {activeExchange === 'OKX' && (
                  <span className="text-[9px] px-1 rounded bg-white/[0.08] text-slate-300 font-bold">
                    {isOkxDemo ? 'DEMO' : 'REAL'}
                  </span>
                )}
                <span className="hidden lg:inline text-[10px] text-slate-500">{health?.pings.okx ?? 32}ms</span>
              </button>
            </div>
          </div>

          {/* Live status + balance + actions */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={() => onModeChange('LIVE')}
              disabled={isKillSwitch}
              aria-pressed="true"
              title={
                activeExchange === 'OKX' && isOkxDemo
                  ? 'Торговля через API OKX в режиме OKX Demo Trading (виртуальный суб-счёт на бирже OKX)'
                  : `Торговля реальными средствами через подключенный биржевой API (${activeExchange})`
              }
              className={`px-3 py-1.5 rounded-full border border-white/[0.09] bg-slate-900/70 text-xs font-semibold text-slate-100 flex items-center gap-2 whitespace-nowrap transition ${
                isKillSwitch ? 'opacity-40 cursor-not-allowed' : 'hover:border-white/[0.18]'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isKillSwitch ? 'bg-slate-500' : 'bg-rose-400 animate-pulse'}`} />
              <span>{activeExchange === 'OKX' && isOkxDemo ? 'LIVE · OKX Demo' : 'Реальный LIVE'}</span>
            </button>

            <div className="hidden lg:flex items-center gap-3 text-xs font-mono tabular-nums pl-3 border-l border-white/[0.07]">
              <button
                type="button"
                onClick={() => onSelectTab('wallet')}
                title={
                  health?.mode === 'LIVE' &&
                  health?.tradingCapitalCapUsdt &&
                  health?.okxAccountEquityUsdt &&
                  health.okxAccountEquityUsdt > health.capitalUsdt
                    ? `Рабочий лимит: $${health.capitalUsdt.toFixed(2)} USDT (на счёте OKX: $${health.okxAccountEquityUsdt.toFixed(2)} USDT)`
                    : 'Открыть баланс и кривую капитала'
                }
                className="flex items-baseline gap-1.5 text-slate-300 hover:text-white transition"
              >
                <span className="text-slate-500 font-sans">
                  {health?.mode === 'LIVE' && health?.tradingCapitalCapUsdt ? 'Лимит' : 'Баланс'}
                </span>
                <span className="font-semibold text-slate-50">
                  ${walletBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
                {health?.mode === 'LIVE' &&
                  health?.tradingCapitalCapUsdt &&
                  typeof health?.okxAccountEquityUsdt === 'number' &&
                  health.okxAccountEquityUsdt > health.capitalUsdt && (
                    <span className="text-[10px] text-slate-500 hidden xl:inline">
                      / ${health.okxAccountEquityUsdt.toLocaleString('en-US', { maximumFractionDigits: 0 })}
                    </span>
                  )}
              </button>

              <MetricTooltip metric="DAILY_DRAWDOWN" value={Math.abs(drawdown)} showIcon={false}>
                <span className="text-slate-400">
                  Риск дня{' '}
                  <strong className={drawdown <= -4.0 ? 'text-rose-400' : 'text-slate-200'}>
                    {drawdown >= 0 ? '0.0%' : `${drawdown.toFixed(2)}%`}
                  </strong>
                </span>
              </MetricTooltip>

              {health?.nightModeEnabled !== false && health?.sessionProfile?.isNightSession && (
                <button
                  type="button"
                  onClick={() => onSelectTab('settings')}
                  title={`${health.sessionProfile.sessionLabel} · Риск ×${health.sessionProfile.riskMultiplier.toFixed(2)} · Спред ≤ ${health.sessionProfile.maxSpreadBpsLimit.toFixed(1)} bps`}
                  className="flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/[0.05] text-slate-300 border border-white/[0.09] hover:bg-white/[0.1] transition"
                >
                  <Moon className="w-3 h-3" />×{health.sessionProfile.riskMultiplier}
                </button>
              )}
              {health?.macroGuardEnabled !== false && health?.macroWindowStatus?.isBlocked && (
                <button
                  type="button"
                  onClick={() => onSelectTab('settings')}
                  title={health.macroWindowStatus.activeWindowLabel || 'Макро-пауза новых входов'}
                  className="flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-400/30 hover:bg-amber-500/25 transition"
                >
                  <Pause className="w-3 h-3" />
                  Макро-окно ({health.macroWindowStatus.minutesRemaining}м)
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onOpenNotifications}
              className="relative p-2 rounded-lg border border-white/[0.09] bg-transparent hover:bg-white/[0.05] text-slate-400 hover:text-slate-100 transition"
              title={
                unreadNotificationsCount > 0
                  ? `Центр уведомлений: ${unreadNotificationsCount} новых`
                  : 'Центр уведомлений & алерты'
              }
            >
              <Bell className="w-4 h-4" />
              {unreadNotificationsCount > 0 && (
                <span className="absolute -top-1 -right-1 flex h-4 min-w-4 px-1 items-center justify-center rounded-full bg-cyan-400 text-slate-950 font-mono font-bold text-[9px]">
                  {unreadNotificationsCount > 9 ? '9+' : unreadNotificationsCount}
                </span>
              )}
            </button>

            {onOpenAuthSettings && (
              <button
                type="button"
                onClick={onOpenAuthSettings}
                className="p-2 sm:px-2.5 rounded-lg border border-white/[0.09] bg-transparent hover:bg-white/[0.05] text-slate-300 text-xs font-medium transition flex items-center gap-1.5"
                title="Безопасность, смена пароля/PIN-кода и блокировка терминала"
              >
                <Lock className="w-3.5 h-3.5 text-slate-400" />
                <span className="hidden lg:inline">{operatorUsername || 'admin'}</span>
              </button>
            )}

            {isKillSwitch ? (
              <button
                type="button"
                onClick={onKillSwitchReset}
                className="px-3 py-2 rounded-lg bg-rose-500 hover:bg-rose-400 text-white text-xs font-semibold flex items-center gap-1.5 transition whitespace-nowrap"
                title="Снять аварийную блокировку и возобновить работу"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Разблокировать</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onKillSwitchTrigger}
                className="px-2.5 py-2 rounded-lg border border-white/[0.09] bg-transparent hover:border-rose-500/40 hover:bg-rose-500/10 text-slate-300 hover:text-rose-300 text-xs font-medium transition flex items-center gap-1.5"
                title="Экстренно закрыть все сделки и поставить ботов на паузу"
              >
                <Power className="w-3.5 h-3.5 text-rose-400" />
                <span className="hidden md:inline">Стоп</span>
              </button>
            )}
          </div>
        </div>

        <nav className="flex items-center gap-1 overflow-x-auto scrollbar-none -mb-px">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onSelectTab(tab.id)}
                title={tab.hint}
                className={`px-3 py-2.5 text-[13px] font-medium transition flex items-center gap-2 border-b-2 whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'border-cyan-400 text-slate-50'
                    : 'border-transparent text-slate-400 hover:text-slate-100'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-cyan-400' : 'text-slate-500'}`} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
};
