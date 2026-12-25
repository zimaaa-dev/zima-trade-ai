// Wallet risk & telemetry: real-time drawdown state, auto-recovery kill-switch,
// risk events, open stop-risk, and the wallet risk telemetry payload.
// Extracted verbatim from server.ts.
import { systemState, savePersistedState, recalculateRolling24hPnl } from './runtime-state.ts';
import { envPositiveNumber } from './runtime-config.ts';
import {
  getMskDayWindow,
  evaluateRealTimeDrawdownControl,
  evaluateAutoKillSwitchRecovery,
} from './engine-math.ts';
import { calculatePortfolioSummary } from './wallet-math.ts';
import { computePositionStopRiskUsdt } from './global-risk-manager.ts';
import { INSTITUTIONAL_WHITELIST_SET } from './symbol-whitelist.ts';
import { addBotLog } from './trade-recording.ts';
import { dispatchTelegramNotification, emitAppNotification, isProductionNode } from './telegram-bot.ts';
import { riskStressSimulation } from './risk-stress-state.ts';
import type { RiskEventRecord } from './portfolio-ledger.ts';

export function computeSystemRealTimeDrawdownState(nowTs: number = Date.now()) {
  const { mskDateKey, mskMidnightTs } = getMskDayWindow(nowTs);
  if (systemState.dailyPeakMskDate !== mskDateKey) {
    systemState.dailyPeakMskDate = mskDateKey;
    systemState.dailyPeakPnlUsdt = 0;
  }

  const cutoff = Math.max(mskMidnightTs, systemState.lastUnblockedAt || 0);
  const realizedDailyPnlUsdt = systemState.closedTrades
    .filter((t) => (t.closedAt || 0) >= cutoff)
    .reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0);

  let unrealizedPnlUsdt = 0;
  if (Array.isArray(systemState.activePositions) && systemState.activePositions.length > 0) {
    unrealizedPnlUsdt = systemState.activePositions.reduce(
      (acc, p) => acc + (Number(p?.unrealizedPnl) || 0),
      0
    );
  } else if (
    systemState.mode === 'LIVE' &&
    systemState.activeExchange === 'OKX' &&
    Array.isArray(systemState.okxCachedOpenPositions)
  ) {
    unrealizedPnlUsdt = systemState.okxCachedOpenPositions.reduce(
      (acc, p) => acc + (Number(p?.uplUsdt) || 0),
      0
    );
  }

  // Real-money sessions keep tight stop-cranks; the demo data-collection account
  // runs wide (yellow 10% / kill 20%) so a losing streak cannot freeze the day
  // before enough trades accumulate. Override: ZIMA_DD_YELLOW_PCT, ZIMA_DD_KILL_PCT.
  const isRealMoneySession = systemState.mode === 'LIVE' && systemState.okxDemoTrading === false;
  const killThresholdPct = envPositiveNumber('ZIMA_DD_KILL_PCT', isRealMoneySession ? 2.0 : 20.0);
  const yellowThresholdPct = Math.min(
    envPositiveNumber('ZIMA_DD_YELLOW_PCT', isRealMoneySession ? 1.8 : 10.0),
    killThresholdPct
  );

  const ddCtrl = evaluateRealTimeDrawdownControl({
    capitalUsdt: systemState.capitalUsdt,
    realizedDailyPnlUsdt,
    unrealizedPnlUsdt,
    dailyPeakPnlUsdt: systemState.dailyPeakPnlUsdt || 0,
    yellowThresholdPct,
    killThresholdPct,
  });

  systemState.dailyPeakPnlUsdt = ddCtrl.updatedDailyPeakPnlUsdt;
  systemState.drawdownThrottleLevel = ddCtrl.level;
  return ddCtrl;
}

export function syncDrawdownAndAutoRecovery(): void {
  try {
    recalculateRolling24hPnl();
  } catch {
    // protect against calculation errors
  }
  try {
    const ddCtrl = computeSystemRealTimeDrawdownState();
    if (systemState.isKillSwitchActive && systemState.killSwitchAutoTriggered) {
      const recovery = evaluateAutoKillSwitchRecovery({
        isKillSwitchActive: systemState.isKillSwitchActive,
        isAutoTriggered: Boolean(systemState.killSwitchAutoTriggered),
        triggeredAt: systemState.killSwitchTriggeredAt ?? null,
        nowTs: Date.now(),
        capitalUsdt: systemState.capitalUsdt,
        rolling24hPnlUsdt: ddCtrl.effectiveDailyPnlUsdt,
        safeRecoveryPct: -1.5,
      });
      if (recovery.shouldRecover) {
        systemState.isKillSwitchActive = false;
        systemState.killSwitchAutoTriggered = false;
        systemState.killSwitchTriggeredAt = null;
        systemState.killSwitchTriggerReason = null;
        systemState.lastUnblockedAt = Date.now();
        systemState.rolling24hPnlUsdt = 0.0;
        systemState.dailyPeakPnlUsdt = 0.0;
        systemState.drawdownThrottleLevel = 'NORMAL';
        emitAppNotification({
          category: 'KILL_SWITCH',
          severity: 'SUCCESS',
          title: '🟢 Авто-восстановление риск-файрвола',
          message: recovery.reason || 'Суточный лимит просадки остыл. Торговля ботов возобновлена.',
          isUrgent: true,
        });
        dispatchTelegramNotification({
          category: 'KILL_SWITCH',
          title: '🟢 АВТО-ВОССТАНОВЛЕНИЕ ТОРГОВЛИ',
          htmlBody: `${recovery.reason || 'Суточная просадка стабилизировалась.'}\n• Стоп-кран автоматически снят, боты возобновили сканирование рынка.`,
          plainPreview: recovery.reason || 'Авто-снятие стоп-крана после охлаждения лимита просадки',
          isManualOrUrgent: true,
        }).catch(() => {});
        savePersistedState(true);
      }
    }

    if (ddCtrl.shouldTriggerKillSwitch && !systemState.isKillSwitchActive) {
      systemState.isKillSwitchActive = true;
      systemState.killSwitchAutoTriggered = true;
      systemState.killSwitchTriggeredAt = Date.now();
      systemState.killSwitchTriggerReason = `Auto-triggered: ${
        ddCtrl.reason || `Real-time equity drawdown ${ddCtrl.worstDrawdownPct.toFixed(2)}% breached limit`
      }`;
      recordRiskEvent({
        severity: 'CRITICAL',
        code: 'REALTIME_DRAWDOWN_KILL_SWITCH',
        symbol: 'PORTFOLIO',
        reason: systemState.killSwitchTriggerReason,
        actionTaken: 'KILL_SWITCH_TRIGGERED',
      });
      addBotLog({
        botId: 'agent-risk-firewall',
        botName: 'Риск-Файрвол',
        action: 'RISK_GUARD',
        symbol: 'DRAWDOWN',
        message: `🚨 СТОП-КРАН: ${ddCtrl.reason || systemState.killSwitchTriggerReason}`,
        rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
      });
      emitAppNotification({
        category: 'KILL_SWITCH',
        severity: 'CRITICAL',
        title: '🚨 Авто-Стоп-Кран (просадка в реальном времени)',
        message: `${systemState.killSwitchTriggerReason}. Авто-восстановление после охлаждения (3–8 ч).`,
        isUrgent: true,
      });
      dispatchTelegramNotification({
        category: 'KILL_SWITCH',
        title: '🚨 АВТО-СТОП-КРАН (ПРОСАДКА ЭКВИТИ)',
        htmlBody: `${ddCtrl.reason || systemState.killSwitchTriggerReason}\n• Просадка от старта дня: <b>${ddCtrl.drawdownFromStartPct.toFixed(2)}%</b> · От пика дня: <b>${ddCtrl.drawdownFromPeakPct.toFixed(2)}%</b>\n• Новые входы остановлены, открытые позиции продолжают сопровождаться по SL/TP.`,
        plainPreview: systemState.killSwitchTriggerReason,
        isManualOrUrgent: true,
      }).catch(() => {});
      savePersistedState(true);
    }
  } catch {
    // protect against drawdown calculation errors
  }
}

// Stage 2, 4, 5 Helpers: Virtual Portfolios, Position Ownership, Stop-Risk, MTF Context
// Screen-level skips (ownership / MTF conflict while scanning candidates) are routine
// filtering, not risk. Keeping them out of systemState.riskEvents stops them from
// flushing real WARNING/CRITICAL events out of the 150-slot ring.
export const ENTRY_BLOCK_RING_MAX = 150;
const entryBlockRing: RiskEventRecord[] = [];

export function getEntryBlockEvents(): RiskEventRecord[] {
  return entryBlockRing;
}

export function recordRiskEvent(params: Omit<RiskEventRecord, 'id' | 'timestamp'>): void {
  const evt: RiskEventRecord = {
    id: `risk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    ...params,
  };
  if (params.severity === 'INFO' && params.actionTaken === 'SKIP_CANDIDATE') {
    entryBlockRing.unshift(evt);
    if (entryBlockRing.length > ENTRY_BLOCK_RING_MAX) entryBlockRing.pop();
    return;
  }
  systemState.riskEvents = [evt, ...(systemState.riskEvents || [])].slice(0, 150);
}

export function computeTotalOpenStopRiskPct(): number {
  const effectiveCap = Math.max(1, Number(systemState.capitalUsdt) || 1);
  const totalRiskUsdt = (systemState.activePositions || []).reduce((acc: number, pos: any) => {
    const entry = Number(pos?.entryVwap) || 0;
    const sl = Number(pos?.slPrice) || entry;
    const qty = Number(pos?.qty) || 0;
    return acc + computePositionStopRiskUsdt({ entryPrice: entry, stopLossPrice: sl, qty });
  }, 0);
  return Number(((totalRiskUsdt / effectiveCap) * 100).toFixed(2));
}

export function buildWalletRiskTelemetry(summary: ReturnType<typeof calculatePortfolioSummary>) {
  recalculateRolling24hPnl();

  // Compute minutes to next 8h Bybit funding window (00:00, 08:00, 16:00 UTC)
  const now = new Date();
  const utcHours = now.getUTCHours();
  const utcMinutes = now.getUTCMinutes();
  const nextWindowHour = Math.ceil((utcHours + 0.001) / 8) * 8;
  let minutesToNextFunding = Math.max(1, (nextWindowHour - utcHours) * 60 - utcMinutes);

  // Effective daily PnL (MSK day + live uPnL + intraday peak HWM)
  const rtDdCtrl = computeSystemRealTimeDrawdownState();
  const maxDailyDrawdownLimitPct =
    systemState.mode === 'LIVE' && systemState.okxDemoTrading === false ? 2.0 : 3.0;
  const warningDrawdownPct = 1.8;

  let effective24hPnlUsdt = rtDdCtrl.effectiveDailyPnlUsdt;
  let rawDrawdownPct = rtDdCtrl.worstDrawdownPct < 0 ? Number(Math.abs(rtDdCtrl.worstDrawdownPct).toFixed(2)) : 0.0;
  if (riskStressSimulation.active && (riskStressSimulation.scenario === 'DRAWDOWN_WARNING' || riskStressSimulation.scenario === 'CRITICAL_BREACH')) {
    effective24hPnlUsdt =
      riskStressSimulation.scenario === 'CRITICAL_BREACH'
        ? Number((-systemState.capitalUsdt * 0.029).toFixed(2))
        : Number((-systemState.capitalUsdt * 0.021).toFixed(2));
    rawDrawdownPct = Number(((Math.abs(effective24hPnlUsdt) / Math.max(1, systemState.capitalUsdt)) * 100).toFixed(2));
  }

  const maxAllowedLossUsdt = Number((systemState.capitalUsdt * (maxDailyDrawdownLimitPct / 100)).toFixed(2));
  const currentLossUsdt = effective24hPnlUsdt < 0 ? Math.abs(effective24hPnlUsdt) : 0;
  const remainingDrawdownBufferUsdt = Number(Math.max(0, maxAllowedLossUsdt - (systemState.capitalUsdt * rawDrawdownPct) / 100).toFixed(2));
  const drawdownProximityPct = Number(Math.min(100, (rawDrawdownPct / maxDailyDrawdownLimitPct) * 100).toFixed(1));

  // Market spreads across whitelisted institutional pairs
  const warningSpreadBps = 10.0;
  const limitSpreadBps = 15.0;
  const whitelistedScreenerItems = systemState.screenerSymbols.filter((item) =>
    INSTITUTIONAL_WHITELIST_SET.has(item.symbol)
  );
  const marketSpreads = (whitelistedScreenerItems.length > 0 ? whitelistedScreenerItems : systemState.screenerSymbols.slice(0, 10)).map((item) => {
    const jitter = Math.sin(Date.now() / 12000 + item.symbol.length) * 0.35;
    let liveSpreadBps = Number(Math.max(0.5, item.spreadBps + jitter).toFixed(1));

    if (riskStressSimulation.active) {
      if (riskStressSimulation.scenario === 'SPREAD_SPIKE') {
        if (item.symbol === 'SOLUSDT') liveSpreadBps = 14.2;
        if (item.symbol === 'DOGEUSDT') liveSpreadBps = 16.8;
        if (item.symbol === 'NEARUSDT') liveSpreadBps = 11.6;
      } else if (riskStressSimulation.scenario === 'CRITICAL_BREACH') {
        if (item.symbol === 'BTCUSDT') liveSpreadBps = 12.4;
        if (item.symbol === 'SOLUSDT') liveSpreadBps = 18.5;
        if (item.symbol === 'DOGEUSDT') liveSpreadBps = 19.2;
      }
    }

    const spreadState: 'OK' | 'WARNING' | 'CRITICAL' =
      liveSpreadBps >= limitSpreadBps
        ? 'CRITICAL'
        : liveSpreadBps >= warningSpreadBps
        ? 'WARNING'
        : 'OK';

    return {
      symbol: item.symbol,
      price: item.price,
      spreadBps: liveSpreadBps,
      atrPct: item.atrPct,
      status: item.status,
      spreadState,
      proximityPct: Number(Math.min(100, (liveSpreadBps / limitSpreadBps) * 100).toFixed(1)),
    };
  });

  const sortedBySpread = [...marketSpreads].sort((a, b) => b.spreadBps - a.spreadBps);
  const maxObservedSpreadBps = sortedBySpread[0]?.spreadBps || 1.0;
  const maxSpreadSymbol = sortedBySpread[0]?.symbol || 'BTCUSDT';
  const spreadProximityPct = Number(Math.min(100, (maxObservedSpreadBps / limitSpreadBps) * 100).toFixed(1));

  // Margin utilization & single-position concentration
  const warningMarginPct = 55.0;
  const limitMarginPct = 80.0;
  let portfolioMarginUsedPct = summary.marginUtilizationPct;
  if (riskStressSimulation.active && (riskStressSimulation.scenario === 'MARGIN_PRESSURE' || riskStressSimulation.scenario === 'CRITICAL_BREACH')) {
    portfolioMarginUsedPct = riskStressSimulation.scenario === 'CRITICAL_BREACH' ? 78.4 : 64.5;
  }
  const marginProximityPct = Number(Math.min(100, (portfolioMarginUsedPct / limitMarginPct) * 100).toFixed(1));

  let maxSinglePosMarginUsdt = 0;
  let maxSinglePositionSymbol = '—';
  for (const pos of systemState.activePositions) {
    const notional = pos.qty * (pos.currentPrice || pos.entryVwap);
    const posMargin = notional / (pos.leverage || 10);
    if (posMargin > maxSinglePosMarginUsdt) {
      maxSinglePosMarginUsdt = posMargin;
      maxSinglePositionSymbol = pos.symbol;
    }
  }
  let maxSinglePositionMarginPct =
    summary.walletBalanceUsdt > 0
      ? Number(((maxSinglePosMarginUsdt / summary.walletBalanceUsdt) * 100).toFixed(1))
      : 0;
  if (riskStressSimulation.active && riskStressSimulation.scenario === 'MARGIN_PRESSURE') {
    maxSinglePositionMarginPct = 31.8;
    maxSinglePositionSymbol = 'BTCUSDT';
  }
  const limitSinglePositionPct = 35.0;

  if (riskStressSimulation.active && riskStressSimulation.scenario === 'CRITICAL_BREACH') {
    minutesToNextFunding = 7;
  }

  // Synthesize real-time active alerts
  const notifications: Array<{
    id: string;
    timestamp: number;
    severity: 'CRITICAL' | 'WARNING' | 'INFO';
    category: 'DRAWDOWN' | 'SPREAD' | 'MARGIN' | 'FUNDING' | 'GUARD_LOG';
    title: string;
    message: string;
    symbol?: string;
    currentValue: string;
    limitValue: string;
    proximityPct: number;
  }> = [];

  // 1. Kill-Switch / Daily Drawdown checks
  if (systemState.isKillSwitchActive || rawDrawdownPct >= maxDailyDrawdownLimitPct) {
    notifications.push({
      id: 'alert-drawdown-critical',
      timestamp: Date.now(),
      severity: 'CRITICAL',
      category: 'DRAWDOWN',
      title: 'АВАРИЙНЫЙ ПОРОГ MAX_DAILY_DRAWDOWN ДОСТИГНУТ',
      message:
        systemState.killSwitchTriggerReason ||
        `Суточная просадка достигла -${rawDrawdownPct.toFixed(2)}% (лимит -${maxDailyDrawdownLimitPct.toFixed(1)}%). Открытие новых позиций заблокировано Риск-Файрволом.`,
      currentValue: `-${rawDrawdownPct.toFixed(2)}%`,
      limitValue: `-${maxDailyDrawdownLimitPct.toFixed(1)}%`,
      proximityPct: 100,
    });
  } else if (rawDrawdownPct >= warningDrawdownPct) {
    const isNearKill = rawDrawdownPct >= maxDailyDrawdownLimitPct * 0.85;
    notifications.push({
      id: 'alert-drawdown-warning',
      timestamp: Date.now(),
      severity: isNearKill ? 'CRITICAL' : 'WARNING',
      category: 'DRAWDOWN',
      title: isNearKill
        ? `Критическое приближение к MAX_DAILY_DRAWDOWN (-${rawDrawdownPct.toFixed(2)}%)`
        : `Повышенная суточная просадка (-${rawDrawdownPct.toFixed(2)}% из -${maxDailyDrawdownLimitPct.toFixed(1)}%)`,
      message: `Текущий 24ч баланс с учетом плавающего PnL составляет -$${currentLossUsdt.toFixed(2)} USDT. До срабатывания жесткого Kill-Switch осталось $${remainingDrawdownBufferUsdt.toFixed(2)} USDT.`,
      currentValue: `-${rawDrawdownPct.toFixed(2)}%`,
      limitValue: `-${maxDailyDrawdownLimitPct.toFixed(1)}%`,
      proximityPct: drawdownProximityPct,
    });
  }

  // 2. Spread checks across pairs
  for (const pair of marketSpreads) {
    if (pair.spreadBps >= limitSpreadBps) {
      notifications.push({
        id: `alert-spread-crit-${pair.symbol}`,
        timestamp: Date.now(),
        severity: 'CRITICAL',
        category: 'SPREAD',
        symbol: pair.symbol,
        title: `Блокировка входа: Превышен допустимый спред L2 по ${pair.symbol}`,
        message: `Текущий спред стакана ${pair.symbol} составляет ${pair.spreadBps.toFixed(1)} bps, что превышает порог безопасности Риск-Файрвола (${limitSpreadBps.toFixed(1)} bps). Рыночные ордера по паре временно отклоняются.`,
        currentValue: `${pair.spreadBps.toFixed(1)} bps`,
        limitValue: `${limitSpreadBps.toFixed(1)} bps`,
        proximityPct: 100,
      });
    } else if (pair.spreadBps >= warningSpreadBps) {
      notifications.push({
        id: `alert-spread-warn-${pair.symbol}`,
        timestamp: Date.now(),
        severity: 'WARNING',
        category: 'SPREAD',
        symbol: pair.symbol,
        title: `Расширение спреда L2 по ${pair.symbol} (${pair.spreadBps.toFixed(1)} bps)`,
        message: `Спред в стакане Bybit приближается к защитному лимиту ${limitSpreadBps.toFixed(1)} bps (${pair.proximityPct}% от порога). Рекомендуется исполнение через лимитные ордера.`,
        currentValue: `${pair.spreadBps.toFixed(1)} bps`,
        limitValue: `${limitSpreadBps.toFixed(1)} bps`,
        proximityPct: pair.proximityPct,
      });
    }
  }

  // 3. Margin utilization & concentration checks
  if (portfolioMarginUsedPct >= limitMarginPct) {
    notifications.push({
      id: 'alert-margin-critical',
      timestamp: Date.now(),
      severity: 'CRITICAL',
      category: 'MARGIN',
      title: `Превышен лимит маржинальной загрузки портфеля (${portfolioMarginUsedPct.toFixed(1)}%)`,
      message: `Задействованная маржа превысила верхний барьер Риск-Файрвола (${limitMarginPct.toFixed(0)}%). Новые ордера заблокированы для предотвращения каскадной ликвидации.`,
      currentValue: `${portfolioMarginUsedPct.toFixed(1)}%`,
      limitValue: `${limitMarginPct.toFixed(0)}%`,
      proximityPct: 100,
    });
  } else if (portfolioMarginUsedPct >= warningMarginPct) {
    notifications.push({
      id: 'alert-margin-warning',
      timestamp: Date.now(),
      severity: 'WARNING',
      category: 'MARGIN',
      title: `Высокая загрузка маржинального пула (${portfolioMarginUsedPct.toFixed(1)}%)`,
      message: `Портфель приближается к лимиту загрузки маржи ${limitMarginPct.toFixed(0)}% (доступно $${summary.availableMarginUsdt.toFixed(2)} USDT).`,
      currentValue: `${portfolioMarginUsedPct.toFixed(1)}%`,
      limitValue: `${limitMarginPct.toFixed(0)}%`,
      proximityPct: marginProximityPct,
    });
  }

  if (maxSinglePositionMarginPct >= 28.0) {
    notifications.push({
      id: 'alert-single-pos-margin',
      timestamp: Date.now(),
      severity: maxSinglePositionMarginPct >= limitSinglePositionPct ? 'CRITICAL' : 'WARNING',
      category: 'MARGIN',
      symbol: maxSinglePositionSymbol,
      title: `Концентрация маржи в одной позиции (${maxSinglePositionSymbol}: ${maxSinglePositionMarginPct.toFixed(1)}%)`,
      message: `Аллокация маржи в ${maxSinglePositionSymbol} приближается к лимиту одиночной позиции (${limitSinglePositionPct.toFixed(0)}% от депозита).`,
      currentValue: `${maxSinglePositionMarginPct.toFixed(1)}%`,
      limitValue: `${limitSinglePositionPct.toFixed(0)}%`,
      proximityPct: Number(Math.min(100, (maxSinglePositionMarginPct / limitSinglePositionPct) * 100).toFixed(1)),
    });
  }

  // 4. Funding window proximity check
  if (minutesToNextFunding <= 15) {
    notifications.push({
      id: 'alert-funding-window',
      timestamp: Date.now(),
      severity: 'WARNING',
      category: 'FUNDING',
      title: `Близость клиринга ставки финансирования (${minutesToNextFunding} мин)`,
      message: `До расчетного окна фандинга Bybit осталось менее 15 минут. Риск-Файрвол блокирует входы против повышенной ставки финансирования.`,
      currentValue: `${minutesToNextFunding} мин`,
      limitValue: `15 мин`,
      proximityPct: Number(Math.min(100, ((15 - minutesToNextFunding) / 15) * 100 + 60).toFixed(1)),
    });
  }

  // 5. Append recent RISK_GUARD and SL_HIT interceptions from botTradeLogs
  const guardLogs = systemState.botTradeLogs
    .filter((l) => l.action === 'RISK_GUARD' || l.action === 'SL_HIT')
    .slice(0, 8);

  for (const log of guardLogs) {
    notifications.push({
      id: `guard-${log.id}`,
      timestamp: log.timestamp,
      severity: log.action === 'SL_HIT' ? 'WARNING' : 'INFO',
      category: 'GUARD_LOG',
      symbol: log.symbol,
      title:
        log.action === 'SL_HIT'
          ? `Срабатывание защитного Stop-Loss (${log.symbol})`
          : `Перехват Риск-Файрвола (${log.symbol})`,
      message: log.message,
      currentValue: log.action === 'SL_HIT' ? 'SL_HIT' : 'BLOCKED',
      limitValue: '1.5% R-Cap',
      proximityPct: log.action === 'SL_HIT' ? 85 : 70,
    });
  }

  const hasCritical = notifications.some((n) => n.severity === 'CRITICAL');
  const hasWarning = notifications.some((n) => n.severity === 'WARNING');
  const overallStatus: 'OK' | 'WARNING' | 'CRITICAL' = hasCritical
    ? 'CRITICAL'
    : hasWarning
    ? 'WARNING'
    : 'OK';

  return {
    overallStatus,
    stressSimulation: riskStressSimulation,
    drawdown: {
      rolling24hPnlUsdt: effective24hPnlUsdt,
      dailyDrawdownPct: rawDrawdownPct,
      warningDrawdownPct,
      maxDailyDrawdownLimitPct,
      remainingDrawdownBufferUsdt,
      proximityPct: drawdownProximityPct,
      isKillSwitchActive: systemState.isKillSwitchActive,
      killSwitchTriggerReason: systemState.killSwitchTriggerReason,
    },
    spread: {
      maxObservedSpreadBps,
      maxSpreadSymbol,
      warningSpreadBps,
      limitSpreadBps,
      proximityPct: spreadProximityPct,
      pairs: marketSpreads,
    },
    margin: {
      portfolioMarginUsedPct,
      warningMarginPct,
      limitMarginPct,
      proximityPct: marginProximityPct,
      maxSinglePositionMarginPct,
      maxSinglePositionSymbol,
      limitSinglePositionPct,
    },
    funding: {
      minutesToNextFunding,
      warningFundingMinutes: 15,
      maxAtrPct: Math.max(...marketSpreads.map((m) => m.atrPct), 2.5),
    },
    notifications,
  };
}
