// wallet API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import { createPortfolioLedgerEntry, verifyPortfoliosReconcileWithAccount } from '../lib/portfolio-ledger.ts';
import { setRiskStressSimulation } from '../lib/risk-stress-state.ts';
import { lastSavedAtTs, savePersistedState, syncVirtualPortfolioAndOwnershipState, systemState } from '../lib/runtime-state.ts';
import { addBotLog } from '../lib/trade-recording.ts';
import { validatePortfolioAllocations } from '../lib/virtual-portfolio.ts';
import { calculatePortfolioSummary } from '../lib/wallet-math.ts';
import { buildWalletRiskTelemetry, computeTotalOpenStopRiskPct, getEntryBlockEvents } from '../lib/wallet-risk.ts';

import type * as ServerModule from '../../server.ts';

export interface WalletDeps {
  executeSystemFactoryReset: typeof ServerModule.executeSystemFactoryReset;
}

export function registerWalletRoutes(app: Express, deps: WalletDeps): void {
  const {
    executeSystemFactoryReset,
  } = deps;

app.get('/api/wallet', (_req: Request, res: Response) => {
  const syncedPortfolios = syncVirtualPortfolioAndOwnershipState();
  const summary = calculatePortfolioSummary(
    systemState.capitalUsdt,
    systemState.activePositions,
    systemState.closedTrades,
    systemState.totalRealizedPnlUsdt
  );
  const riskTelemetry = buildWalletRiskTelemetry(summary);
  const reconciliation = verifyPortfoliosReconcileWithAccount({
    portfolios: syncedPortfolios,
    totalAccountCapitalUsdt: systemState.capitalUsdt,
  });

  res.json({
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
    okxDemoTrading: systemState.okxDemoTrading !== false,
    okxExchangePositions: systemState.okxCachedOpenPositions || [],
    summary,
    riskTelemetry,
    closedTrades: systemState.closedTrades,
    ledger: systemState.walletLedger,
    activePositions: systemState.activePositions,
    agents: systemState.agents,
    virtualPortfolios: syncedPortfolios,
    portfolioLedger: systemState.portfolioLedger || [],
    positionOwnership: systemState.positionOwnership || [],
    riskEvents: systemState.riskEvents || [],
    entryBlockEvents: getEntryBlockEvents(),
    reconciliation,
    persistence: {
      enabled: true,
      storageFile: 'data/runtime_state.json',
      lastSavedAt: lastSavedAtTs,
      recordsCount: systemState.closedTrades.length + systemState.walletLedger.length,
    },
  });
});

app.post('/api/wallet/simulate-risk-stress', (req: Request, res: Response) => {
  const { scenario } = req.body;
  const validScenarios = ['NONE', 'SPREAD_SPIKE', 'DRAWDOWN_WARNING', 'MARGIN_PRESSURE', 'CRITICAL_BREACH'];
  const nextScenario = validScenarios.includes(scenario) ? scenario : 'NONE';

  setRiskStressSimulation({
    active: nextScenario !== 'NONE',
    scenario: nextScenario as any,
    activatedAt: Date.now(),
  });

  if (nextScenario !== 'NONE') {
    const labelMap: Record<string, string> = {
      SPREAD_SPIKE: 'Стресс-тест: Расширение спреда стакана L2 (DOGEUSDT 16.8 bps, SOLUSDT 14.2 bps)',
      DRAWDOWN_WARNING: 'Стресс-тест: Приближение к порогу MAX_DAILY_DRAWDOWN (-2.10% из -3.00%)',
      MARGIN_PRESSURE: 'Стресс-тест: Высокая нагрузка маржинального пула (64.5% из 80.0%)',
      CRITICAL_BREACH: 'Стресс-тест: Комбинированная перегрузка лимитов Риск-Файрвола',
    };
    addBotLog({
      botId: 'agent-risk-firewall',
      botName: 'Риск-Файрвол (Тест)',
      action: 'RISK_GUARD',
      symbol: nextScenario === 'SPREAD_SPIKE' ? 'DOGEUSDT' : 'PORTFOLIO',
      message: `${labelMap[nextScenario] || 'Активирован режим проверки лимитов'}. Система уведомлений переведена в режим повышенного внимания.`,
      rttMs: systemState.pings.bybit,
    });
  }

  const summary = calculatePortfolioSummary(
    systemState.capitalUsdt,
    systemState.activePositions,
    systemState.closedTrades,
    systemState.totalRealizedPnlUsdt
  );
  const riskTelemetry = buildWalletRiskTelemetry(summary);

  res.json({
    success: true,
    riskTelemetry,
  });
});

app.post('/api/wallet/snapshot', (_req: Request, res: Response) => {
  savePersistedState();
  res.json({
    success: true,
    persistence: {
      enabled: true,
      storageFile: 'data/runtime_state.json',
      lastSavedAt: lastSavedAtTs,
      recordsCount: systemState.closedTrades.length + systemState.walletLedger.length,
    },
  });
});

app.post('/api/wallet/adjust-balance', (req: Request, res: Response) => {
  const { action, amountUsdt } = req.body;
  const parsedAmount = parseFloat(amountUsdt);

  if (action === 'RESET' || action === 'FACTORY_RESET') {
    executeSystemFactoryReset();
  } else if (action === 'DEPOSIT' && !isNaN(parsedAmount) && parsedAmount > 0 && parsedAmount <= 1000000) {
    systemState.capitalUsdt = Number((systemState.capitalUsdt + parsedAmount).toFixed(2));
    const newWalletBal = Number((systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2));
    systemState.walletLedger.unshift({
      id: `led-${Date.now()}`,
      timestamp: Date.now(),
      type: 'DEPOSIT_RESET',
      amountUsdt: parsedAmount,
      balanceAfterUsdt: newWalletBal,
      description: `Пополнение виртуального маржинального пула на +$${parsedAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT`,
      mode: systemState.mode,
    });
    savePersistedState();
  } else {
    res.status(400).json({ error: 'Укажите корректную сумму пополнения (от $1 до $1,000,000 USDT)' });
    return;
  }

  const summary = calculatePortfolioSummary(
    systemState.capitalUsdt,
    systemState.activePositions,
    systemState.closedTrades
  );

  res.json({
    success: true,
    summary,
    ledger: systemState.walletLedger,
  });
});

app.get('/api/arena/agents', (_req: Request, res: Response) => {
  res.json({
    agents: systemState.agents,
    channels: systemState.channels,
    newsFeed: systemState.parsedNewsFeed.slice(0, 20),
  });
});

app.post('/api/arena/promote', (req: Request, res: Response) => {
  const { agentId } = req.body;
  const agent = systemState.agents.find((a) => a.agentId === agentId);
  if (!agent) {
    res.status(404).json({ error: 'Агент не найден' });
    return;
  }
  if (agent.tradesCount < 30 || agent.profitFactor < 1.5 || agent.maxDrawdownPct >= 5.0) {
    res.status(400).json({
      error: `Отказ карантинного шлюза. Требуется: >= 30 сделок (сейчас ${agent.tradesCount}), PF >= 1.5 (сейчас ${agent.profitFactor}), Макс. просадка < 5% (сейчас ${agent.maxDrawdownPct}%).`,
    });
    return;
  }
  agent.mode = 'LIVE';
  agent.liveAllocation = 2500.0;
  res.json({ success: true, agent });
});

app.get('/api/portfolios', (_req: Request, res: Response) => {
  const portfolios = syncVirtualPortfolioAndOwnershipState();
  const reconciliation = verifyPortfoliosReconcileWithAccount({
    portfolios,
    totalAccountCapitalUsdt: systemState.capitalUsdt,
  });
  res.json({
    ok: true,
    accountEquityUsdt: systemState.okxAccountEquityUsdt ?? systemState.capitalUsdt,
    workingCapitalUsdt: systemState.capitalUsdt,
    okxPosMode: systemState.okxPosMode || 'net_mode',
    killSwitchPolicy: systemState.killSwitchPolicy || 'BLOCK_NEW_ENTRIES_ONLY',
    totalOpenStopRiskPct: computeTotalOpenStopRiskPct(),
    portfolios,
    ledger: (systemState.portfolioLedger || []).slice(0, 80),
    exchangeFills: (systemState.exchangeFills || []).slice(0, 50),
    positionOwnership: systemState.positionOwnership || [],
    riskEvents: (systemState.riskEvents || []).slice(0, 50),
    entryBlockEvents: getEntryBlockEvents().slice(0, 50),
    reconciliation,
  });
});

app.post('/api/portfolios/allocations', (req: Request, res: Response) => {
  const incoming = Array.isArray(req.body?.allocations) ? req.body.allocations : [];
  const check = validatePortfolioAllocations(incoming);
  if (!check.valid) {
    res.status(400).json({ ok: false, error: check.error, totalPct: check.totalPct });
    return;
  }

  const patchMap = new Map<string, { allocationPct: number; isTradingEnabled?: boolean }>();
  for (const item of incoming) {
    patchMap.set(String(item.id), {
      allocationPct: Number(item.allocationPct),
      isTradingEnabled: typeof item.isTradingEnabled === 'boolean' ? item.isTradingEnabled : undefined,
    });
  }

  const current = syncVirtualPortfolioAndOwnershipState();
  systemState.virtualPortfolios = current.map((vp) => {
    const patch = patchMap.get(vp.id);
    if (!patch) return vp;
    return {
      ...vp,
      allocationPct: patch.allocationPct,
      isTradingEnabled: patch.isTradingEnabled ?? vp.isTradingEnabled,
    };
  });

  const portfolios = syncVirtualPortfolioAndOwnershipState();
  const reconciliation = verifyPortfoliosReconcileWithAccount({
    portfolios,
    totalAccountCapitalUsdt: systemState.capitalUsdt,
  });
  systemState.portfolioLedger = [
    createPortfolioLedgerEntry({
      virtualPortfolioId: 'vp-reserve',
      strategyId: 'operator',
      symbol: 'USDT',
      eventType: 'REBALANCE',
      amountUsdt: 0,
      balanceAfterUsdt: systemState.capitalUsdt,
      description: `Обновлены доли виртуальных портфелей (сумма: ${check.totalPct}%)`,
    }),
    ...(systemState.portfolioLedger || []),
  ].slice(0, 300);

  savePersistedState(true);
  res.json({ ok: true, totalPct: check.totalPct, portfolios, reconciliation });
});
}
