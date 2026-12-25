// bots API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import { resolveDefaultDirectionModeForEvent } from '../lib/ai-strategy-conductor.ts';
import { hourlyUniverse, runBotEngineCycle } from '../lib/bot-engine-cycle.ts';
import { createDefaultBotBrain, normalizeWeights } from '../lib/bot-learning-math.ts';
import { summarizeConductorJournal, summarizeConductorPolicyLab } from '../lib/conductor-decider.ts';
import { loadAiTradeKnowledgeStore } from '../lib/ai-trade-knowledge.ts';
import { KRONOS_PRED_LEN, KRONOS_SAMPLES, analyzeMarketTrendsAndRetrainingNeeds, buildAiConductorStatusPayload, computeLiveMarketSnapshotForAi, kronosForecastCache, kronosRefreshBusy, kronosRefreshQueue, kronosStatus, lastSyncedMarketEvent, resetRetrainingAlertThrottle, runAiConductorCycle } from '../lib/conductor-runtime.ts';
import { getMskSessionRiskProfile } from '../lib/engine-math.ts';
import { closeRealOkxLivePosition } from '../lib/okx-live-execution.ts';
import { enforceDcaDisabledPatch, envPositiveNumber, resolveBaseMaxOpenSlots } from '../lib/runtime-config.ts';
import { savePersistedState, systemState } from '../lib/runtime-state.ts';
import { computeLiveNewsContext, computeRecalibrationStats } from '../lib/system-stats.ts';
import { addBotLog, recordClosedPosition } from '../lib/trade-recording.ts';
import type { AiAllowedDirectionMode } from '../lib/ai-strategy-conductor.ts';
import type { ClosedTradeRecord } from '../lib/wallet-math.ts';
import type { MarketEventKey } from '../lib/ai-strategy-conductor.ts';

export function registerBotsRoutes(app: Express, deps: Record<string, never>): void {

app.get('/api/bots/state', (_req: Request, res: Response) => {
  const conductor = systemState.currentAiConductorDecision;
  const liveNews = computeLiveNewsContext(Date.now());
  const syncedPrimaryEvent: MarketEventKey =
    (lastSyncedMarketEvent && Date.now() - lastSyncedMarketEvent.updatedAt < 5 * 60 * 1000
      ? lastSyncedMarketEvent.primaryEvent
      : conductor?.primaryEvent) || 'LOW_VOL_RANGE';
  const syncedDirectionMode: AiAllowedDirectionMode =
    conductor && conductor.primaryEvent === syncedPrimaryEvent && conductor.allowedDirectionMode
      ? conductor.allowedDirectionMode
      : resolveDefaultDirectionModeForEvent(syncedPrimaryEvent);
  res.json({
    isRunning: systemState.botTradingEnabled && !systemState.isKillSwitchActive,
    mode: systemState.mode,
    speedMs: systemState.botEngineSpeedMs,
    bots: systemState.agents,
    recentLogs: systemState.botTradeLogs.slice(0, 35),
    xaiDecisions: systemState.xaiDecisions.slice(0, 40),
    activePositionsCount: systemState.activePositions.length,
    policyStats: systemState.policyStats,
    conductorJournal: summarizeConductorJournal(systemState.conductorJournal || []),
    conductorJournalRecent: (systemState.conductorJournal || []).slice(0, 20),
    conductorPolicyLab: summarizeConductorPolicyLab(systemState.conductorJournal || []),
    // AI trade knowledge base: closed real trades + the conductor context they were opened with.
    aiKnowledge: (() => {
      const store = loadAiTradeKnowledgeStore();
      const cases = store.cases;
      const wins = cases.filter((c) => c.outcome === 'WIN').length;
      return {
        total: cases.length,
        wins,
        losses: cases.length - wins,
        insightsComputedAt: store.insightsComputedAt,
        insights: store.insights,
        recent: cases.slice(0, 12),
      };
    })(),
    kronos: {
      ...kronosStatus,
      cachedForecasts: kronosForecastCache.size,
      queuedForecasts: kronosRefreshQueue.length + (kronosRefreshBusy ? 1 : 0),
      ttlMin: envPositiveNumber('ZIMA_KRONOS_TTL_MIN', 10),
      predLenBars: KRONOS_PRED_LEN,
      samples: KRONOS_SAMPLES,
    },
    maxOpenSlots: (() => {
      const effCap = Math.max(1, systemState.capitalUsdt + systemState.totalRealizedPnlUsdt);
      const base = resolveBaseMaxOpenSlots(effCap);
      const session = getMskSessionRiskProfile({
        nowTs: Date.now(),
        nightModeEnabled: systemState.nightModeEnabled !== false,
        baseMaxSpreadBps: 8.0,
      });
      const ddCap = systemState.drawdownThrottleLevel === 'YELLOW_THROTTLE' ? 2 : base;
      return Math.min(base, session.maxConcurrentPositionsCap ?? base, ddCap);
    })(),
    hourlyUniverse: hourlyUniverse
      ? { symbols: hourlyUniverse.symbols, minutesLeft: Math.max(0, Math.round((hourlyUniverse.expiresAt - Date.now()) / 60000)) }
      : null,
    recalibrationStats: computeRecalibrationStats(),
    aiPolicySummary: {
      primaryEvent: syncedPrimaryEvent,
      allowedDirectionMode: syncedDirectionMode,
      blockedSymbols: conductor?.blockedSymbols || [],
      marketNewsScore: liveNews.marketNewsScore,
      freshCount6h: liveNews.freshCount6h,
    },
    stats: {
      capitalUsdt: systemState.capitalUsdt,
      totalRealizedPnlUsdt: systemState.totalRealizedPnlUsdt,
      rolling24hPnlUsdt: systemState.rolling24hPnlUsdt,
    },
  });
});

app.get('/api/bots/xai', (_req: Request, res: Response) => {
  res.json({
    xaiDecisions: systemState.xaiDecisions,
    agents: systemState.agents,
  });
});

app.post('/api/bots/toggle', (_req: Request, res: Response) => {
  systemState.botTradingEnabled = !systemState.botTradingEnabled;
  addBotLog({
    botId: 'system',
    botName: 'Ядро управления',
    action: 'SCAN_PASS',
    symbol: 'SYSTEM',
    message: systemState.botTradingEnabled
      ? 'Автономная торговля ботов в Режиме 1 (Shadow Forward-Test) ВКЛЮЧЕНА.'
      : 'Автономная торговля ботов в Режиме 1 ПРИОСТАНОВЛЕНА оператором.',
    rttMs: systemState.pings.bybit,
  });
  res.json({
    success: true,
    isRunning: systemState.botTradingEnabled && !systemState.isKillSwitchActive,
  });
});

app.post('/api/bots/tick', async (_req: Request, res: Response) => {
  await runBotEngineCycle();
  res.json({
    success: true,
    activePositionsCount: systemState.activePositions.length,
    recentLogs: systemState.botTradeLogs.slice(0, 10),
    xaiDecisions: systemState.xaiDecisions.slice(0, 15),
  });
});

app.get('/api/bots/logs', (_req: Request, res: Response) => {
  res.json({ logs: systemState.botTradeLogs });
});

app.get('/api/ai/conductor', async (_req: Request, res: Response) => {
  try {
    const snap = await computeLiveMarketSnapshotForAi().catch(() => undefined);
    res.json(buildAiConductorStatusPayload(snap));
  } catch (err: any) {
    res.status(500).json({ error: `AI Conductor status error: ${err.message}` });
  }
});

app.post('/api/ai/conductor/run', async (_req: Request, res: Response) => {
  try {
    const decision = await runAiConductorCycle({ force: true, manualTrigger: true });
    const snap = await computeLiveMarketSnapshotForAi().catch(() => undefined);
    res.json({
      success: true,
      decision,
      status: buildAiConductorStatusPayload(snap),
      agents: systemState.agents,
    });
  } catch (err: any) {
    res.status(500).json({ error: `AI Conductor run error: ${err.message}` });
  }
});

app.post('/api/ai/conductor/toggle', async (req: Request, res: Response) => {
  const nextVal =
    typeof req.body?.enabled === 'boolean'
      ? req.body.enabled
      : !(systemState.aiConductorEnabled !== false);
  systemState.aiConductorEnabled = nextVal;
  savePersistedState(true);
  const snap = await computeLiveMarketSnapshotForAi().catch(() => undefined);
  res.json({
    success: true,
    enabled: systemState.aiConductorEnabled,
    status: buildAiConductorStatusPayload(snap),
  });
});

app.get(['/api/ai/trend-audit', '/api/market/trend-audit'], async (_req: Request, res: Response) => {
  try {
    const audit = await analyzeMarketTrendsAndRetrainingNeeds(false, false);
    res.json(audit);
  } catch (err: any) {
    res.status(500).json({ error: `Trend audit error: ${err.message}` });
  }
});

app.get('/api/bots/auto-adapt', (_req: Request, res: Response) => {
  res.json({
    enabled: systemState.autoMarketAdaptationEnabled !== false,
    lastAutoAdaptedAt: systemState.lastAutoAdaptedAt || Date.now(),
    currentMarketRegime: systemState.currentMarketRegime || '🔄 Боковой диапазон (Range / Choppy)',
    bots: systemState.agents.map((a) => ({
      agentId: a.agentId,
      name: a.name,
      atrMultiplier: a.brain?.atrMultiplier,
      confidenceThreshold: a.brain?.confidenceThreshold,
      tpSlRatio: a.tpSlRatio,
      weights: a.brain?.weights,
    })),
  });
});

app.post('/api/bots/auto-adapt', async (req: Request, res: Response) => {
  const { enabled, syncNow } = req.body || {};
  if (typeof enabled === 'boolean') {
    systemState.autoMarketAdaptationEnabled = enabled;
  }
  let audit: any = null;
  if (syncNow || systemState.autoMarketAdaptationEnabled !== false) {
    audit = await analyzeMarketTrendsAndRetrainingNeeds(false, true);
  }
  savePersistedState();
  res.json({
    success: true,
    enabled: systemState.autoMarketAdaptationEnabled !== false,
    lastAutoAdaptedAt: systemState.lastAutoAdaptedAt || Date.now(),
    currentMarketRegime: systemState.currentMarketRegime,
    audit,
    message: systemState.autoMarketAdaptationEnabled !== false
      ? 'Автоматическая адаптация к рынку активна. Боты синхронизированы без задержек.'
      : 'Автоматическая адаптация отключена.',
  });
});

app.post(['/api/ai/trend-audit/check-now', '/api/market/trend-audit/check-now'], async (_req: Request, res: Response) => {
  try {
    resetRetrainingAlertThrottle(); // force notification dispatch
    const audit = await analyzeMarketTrendsAndRetrainingNeeds(true, true);
    res.json({ success: true, audit });
  } catch (err: any) {
    res.status(500).json({ error: `Trend check error: ${err.message}` });
  }
});

app.post('/api/bots/reset-brain', (req: Request, res: Response) => {
  const { agentId } = req.body;
  const bot = systemState.agents.find((a) => a.agentId === agentId);
  if (!bot) {
    res.status(404).json({ error: 'Стратегия не найдена' });
    return;
  }

  bot.brain = createDefaultBotBrain(bot.engineType, bot.agentId);
  addBotLog({
    botId: bot.agentId,
    botName: bot.name,
    action: 'SCAN_PASS',
    symbol: 'BRAIN_RESET',
    message: `Веса факторов стратегии «${bot.name}» сброшены к заводскому профилю.`,
    rttMs: systemState.pings.bybit,
  });

  savePersistedState();
  res.json({ success: true, bot, agents: systemState.agents });
});

app.post('/api/bots/config', (req: Request, res: Response) => {
  const { sanitized, rejectedDcaAttempt } = enforceDcaDisabledPatch(req.body || {});
  if (rejectedDcaAttempt) {
    res.status(400).json({
      error: 'DCA / усреднение (SO1/SO2) системно отключено на Stage 1/3 и не может быть включено через API.',
      dcaEnabled: false,
    });
    return;
  }
  const {
    agentId,
    isEnabled,
    mode,
    riskPerTradePct,
    leverage,
    allowedSymbols,
    dynamicScreenerScan,
    tpSlRatio,
    maxConcurrentPositions,
    confidenceThreshold,
    learningRate,
    atrMultiplier,
    weights,
  } = sanitized as any;

  const bot = systemState.agents.find((a) => a.agentId === agentId);
  if (!bot) {
    res.status(404).json({ error: 'Стратегия не найдена' });
    return;
  }

  if (!bot.brain) {
    bot.brain = createDefaultBotBrain(bot.engineType, bot.agentId);
  }

  if (typeof isEnabled === 'boolean') {
    bot.isEnabled = isEnabled;
  }
  if (mode === 'LIVE' || mode === 'SHADOW' || mode === 'QUARANTINE') {
    bot.mode = mode;
  }
  if (typeof dynamicScreenerScan === 'boolean') {
    bot.dynamicScreenerScan = dynamicScreenerScan;
  }
  if (riskPerTradePct !== undefined) {
    const r = parseFloat(riskPerTradePct);
    if (!isNaN(r) && r >= 0.2 && r <= 5.0) {
      bot.riskPerTradePct = Number(r.toFixed(2));
    }
  }
  if (leverage !== undefined) {
    const lev = parseInt(leverage, 10);
    if (!isNaN(lev) && lev >= 1 && lev <= 20) {
      bot.leverage = lev;
    }
  }
  if (Array.isArray(allowedSymbols) && allowedSymbols.length > 0) {
    bot.allowedSymbols = allowedSymbols.filter((s: string) => typeof s === 'string' && s.endsWith('USDT'));
  }
  if (tpSlRatio !== undefined) {
    const ratio = parseFloat(tpSlRatio);
    if (!isNaN(ratio) && ratio >= 1.2 && ratio <= 4.0) {
      bot.tpSlRatio = Number(ratio.toFixed(1));
    }
  }
  if (maxConcurrentPositions !== undefined) {
    const maxPos = parseInt(maxConcurrentPositions, 10);
    if (!isNaN(maxPos) && maxPos >= 1 && maxPos <= 4) {
      bot.maxConcurrentPositions = maxPos;
    }
  }
  if (confidenceThreshold !== undefined) {
    const ct = parseFloat(confidenceThreshold);
    if (!isNaN(ct) && ct >= 0.1 && ct <= 0.6) {
      bot.brain.confidenceThreshold = Number(ct.toFixed(2));
    }
  }
  if (learningRate !== undefined) {
    const lr = parseFloat(learningRate);
    if (!isNaN(lr) && lr >= 0.01 && lr <= 0.2) {
      bot.brain.learningRate = Number(lr.toFixed(3));
    }
  }
  if (atrMultiplier !== undefined) {
    const atrM = parseFloat(atrMultiplier);
    if (!isNaN(atrM) && atrM >= 0.8 && atrM <= 3.0) {
      bot.brain.atrMultiplier = Number(atrM.toFixed(2));
    }
  }
  if (weights && typeof weights === 'object') {
    bot.brain.weights = normalizeWeights({
      obiWeight: parseFloat(weights.obiWeight) || bot.brain.weights.obiWeight,
      momentumWeight: parseFloat(weights.momentumWeight) || bot.brain.weights.momentumWeight,
      vwapWeight: parseFloat(weights.vwapWeight) || bot.brain.weights.vwapWeight,
      sentimentWeight: parseFloat(weights.sentimentWeight) || bot.brain.weights.sentimentWeight,
    });
  }

  addBotLog({
    botId: bot.agentId,
    botName: bot.name,
    action: 'SCAN_PASS',
    symbol: 'CONFIG',
    message: `Обновлены параметры стратегии ${bot.name}: Статус=${bot.isEnabled ? 'АКТИВЕН' : 'ПАУЗА'}, Риск=${bot.riskPerTradePct}%, Плечо=${bot.leverage}x, RR=1:${bot.tpSlRatio}, Порог=${bot.brain.confidenceThreshold}, ATRx=${bot.brain.atrMultiplier} (DCA=OFF).`,
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState();

  res.json({
    success: true,
    dcaEnabled: false,
    bot,
    bots: systemState.agents,
  });
});

app.post('/api/bots/close-all', async (req: Request, res: Response) => {
  const { agentId } = req.body;
  const closedList: ClosedTradeRecord[] = [];
  const errors: string[] = [];

  for (let i = systemState.activePositions.length - 1; i >= 0; i--) {
    const pos = systemState.activePositions[i];
    if (!agentId || agentId === 'ALL' || pos.botId === agentId) {
      if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
        const closeRes = await closeRealOkxLivePosition({
          symbol: pos.symbol,
          side: pos.side,
          baseQty: pos.qty,
          algoId: pos.exchangeAlgoId,
        });
        if (!closeRes.ok) {
          errors.push(`${pos.symbol}: ${closeRes.retMsg}`);
          continue;
        }
      }
      systemState.activePositions.splice(i, 1);
      const trade = recordClosedPosition(pos, pos.currentPrice, 'MANUAL_CLOSE');
      closedList.push(trade);
    }
  }

  if (closedList.length > 0) {
    const totalNet = closedList.reduce((acc, t) => acc + t.netPnlUsdt, 0);
    const botObj = systemState.agents.find((a) => a.agentId === agentId);
    addBotLog({
      botId: agentId || 'manual',
      botName: botObj?.name || 'Оператор',
      action: 'MANUAL_CLOSE',
      symbol: 'MULTI',
      pnl: Number(totalNet.toFixed(2)),
      message: `Закрыто позиций (${closedList.length} шт.) по запросу оператора. Суммарный чистый результат: ${totalNet >= 0 ? '+' : ''}$${totalNet.toFixed(2)} USDT.`,
      rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
    });
  }

  savePersistedState();

  res.json({
    success: errors.length === 0,
    closedCount: closedList.length,
    closedTrades: closedList,
    activePositions: systemState.activePositions,
    errors: errors.length > 0 ? errors : undefined,
  });
});

app.get('/api/ai/quick-prompts', (_req: Request, res: Response) => {
  const prompts = [
    {
      id: 'audit-portfolio',
      category: 'Аналитика',
      icon: 'PieChart',
      title: 'Полный аудит портфеля',
      prompt: 'Проведи детальный аудит текущего баланса, открытых позиций, нагрузки на маржу и соотношения риск/прибыль.',
      description: 'Анализ текущего состояния счета, PnL и запаса прочности',
    },
    {
      id: 'market-trends',
      category: 'Рынок и Тренды',
      icon: 'TrendingUp',
      title: 'Горячие тренды Bybit',
      prompt: 'Какие криптовалютные пары сейчас показывают максимальный импульс и объем в скринере Bybit? Где лучшие сетапы?',
      description: 'Скан 40 пар Bybit, волатильность, фандинг и объемы',
    },
    {
      id: 'bots-diagnostics',
      category: 'Нейро-Боты',
      icon: 'Bot',
      title: 'Диагностика ИИ-ботов',
      prompt: 'Как сейчас распределены веса признаков (OBI, Momentum, VWAP, Sentiment) у ботов и какая стратегия наиболее эффективна?',
      description: 'Разбор весов ONNX RL, LightGBM и LLM Sentiment',
    },
    {
      id: 'risk-firewall-check',
      category: 'Риск-Контроль',
      icon: 'ShieldCheck',
      title: 'Стресс-тест Риск-Файрвола',
      prompt: 'Оцени текущий уровень риска депозита. Безопасен ли размер плеча, защита от проскальзывания и статус Kill-Switch?',
      description: 'Проверка лимитов просадки, спреда и риск-файрвола',
    },
    {
      id: 'deploy-guide',
      category: 'Архитектура',
      icon: 'Server',
      title: 'Инструкция по Cloud.ru',
      prompt: 'Объясни пошагово, как запустить и настроить ZimaTrade AI на сервере Ubuntu в Cloud.ru, подключить Docker и Bybit API.',
      description: 'Пошаговый гайд по серверному деплою и автозапуску',
    },
    {
      id: 'how-math-works',
      category: 'Архитектура',
      icon: 'Cpu',
      title: 'Математика L2 VWAP и RL',
      prompt: 'Как в системе работает исполнение по стакану L2-50 VWAP, расчет лота от риска 1.5% и онлайн-обучение с подкреплением?',
      description: 'Формулы сведения ордеров, slippage и функции награды RL',
    },
  ];
  res.json({ prompts });
});
}
