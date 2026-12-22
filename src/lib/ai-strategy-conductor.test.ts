import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STRATEGY_CATALOG_14,
  NEXT_GEN_ALPHA_STRATEGIES_3,
  FULL_STRATEGY_CATALOG,
  isRetiredStrategyId,
  detectActiveMarketEvents,
  computeLiveBtcImpulseMetrics,
  formatBtcDumpGuardMessage,
  evaluateBtcBounceShortVeto,
  evaluateConsecutiveLossGuard,
  evaluateSameDirectionCorrelationCap,
  evaluateStrategyDirectionBias,
  evaluateStalePositionExit,
  evaluateUnifiedTradePolicy,
  evaluateCounterTrendDefenseExit,
  rankStrategiesForSnapshot,
  resolveCorrelationCapBySlots,
  buildAiConductorPrompt,
  parseAiConductorResponse,
  applyDeterministicEvolutionFallback,
  applyConductorDecisionToAgents,
  type MarketSnapshotForAi,
  type StrategyPerformanceInput,
} from './ai-strategy-conductor.ts';
import { createDefaultBotBrain } from './bot-learning-math.ts';

test('STRATEGY_CATALOG_14 defines 3 distinct strategies with disciplined risk and realistic TP', () => {
  assert.equal(STRATEGY_CATALOG_14.length, 3);
  const ids = new Set(STRATEGY_CATALOG_14.map((s) => s.agentId));
  assert.equal(ids.size, 3);

  for (const s of STRATEGY_CATALOG_14) {
    assert.ok(s.riskPerTradePct >= 0.8 && s.riskPerTradePct <= 1.5, `${s.agentId} risk must stay <= 1.5%`);
    assert.ok(s.targetTpPct >= 2.2 && s.targetTpPct <= 3.3, `${s.agentId} TP must target 2.2–3.3% (+8.8%..+13.2% ROE at 4x)`);
    assert.ok(s.preferredEvents.length >= 1);
  }
});

test('detectActiveMarketEvents accurately classifies BTC bounce, market flush, macro defense, and range', () => {
  const bounce = detectActiveMarketEvents({
    btcChange24hPct: -3.2,
    btcEmaTrendBps: 8.5,
    btcVwapDevPct: 0.42,
    marketBreadthPct: 42,
    avgAtrPct: 5.1,
    maxCrowdSharePct: 72,
    isMacroBlocked: false,
    isNightSession: false,
  });
  assert.equal(bounce.primaryEvent, 'BTC_BOUNCE_REVERSAL');

  const flush = detectActiveMarketEvents({
    btcChange24hPct: -5.5,
    btcEmaTrendBps: -12,
    btcVwapDevPct: -0.65,
    marketBreadthPct: 18,
    avgAtrPct: 7.4,
    maxCrowdSharePct: 73,
    isMacroBlocked: false,
    isNightSession: false,
  });
  assert.equal(flush.primaryEvent, 'MARKET_FLUSH_SHORT');

  const macro = detectActiveMarketEvents({
    btcChange24hPct: 0.5,
    btcEmaTrendBps: 1.0,
    btcVwapDevPct: 0.05,
    marketBreadthPct: 52,
    avgAtrPct: 3.1,
    maxCrowdSharePct: 68,
    isMacroBlocked: true,
    isNightSession: false,
  });
  assert.equal(macro.primaryEvent, 'MACRO_DEFENSE');

  // Even if 24h change is still green (+2.8%), intraday BTC rollover must NOT stay locked in BULL_EXPANSION
  const intradayRollover = detectActiveMarketEvents({
    btcChange24hPct: 2.8,
    btcEmaTrendBps: -5.4,
    btcVwapDevPct: -0.48,
    marketBreadthPct: 48,
    avgAtrPct: 4.9,
    maxCrowdSharePct: 74,
    isMacroBlocked: false,
    isNightSession: false,
  });
  assert.equal(intradayRollover.primaryEvent, 'MARKET_FLUSH_SHORT');
});

test('evaluateBtcBounceShortVeto blocks altcoin SHORT during BTC recovery while permitting LONG and XAU', () => {
  const vetoSui = evaluateBtcBounceShortVeto({
    symbol: 'SUIUSDT',
    side: 'SHORT',
    btcEmaTrendBps: 6.2,
    btcVwapDevPct: 0.45,
  });
  assert.equal(vetoSui.allowed, false);
  assert.match(vetoSui.reason!, /BTC Bounce Veto/);

  const allowLong = evaluateBtcBounceShortVeto({
    symbol: 'SUIUSDT',
    side: 'LONG',
    btcEmaTrendBps: 6.2,
    btcVwapDevPct: 0.45,
  });
  assert.equal(allowLong.allowed, true);

  const allowGold = evaluateBtcBounceShortVeto({
    symbol: 'XAUUSDT',
    side: 'SHORT',
    btcEmaTrendBps: 6.2,
    btcVwapDevPct: 0.45,
  });
  assert.equal(allowGold.allowed, true);
});

test('evaluateSameDirectionCorrelationCap prevents >2 correlated altcoin positions in one direction', () => {
  const open = [
    { symbol: 'NEARUSDT', side: 'SHORT' as const },
    { symbol: 'SUIUSDT', side: 'SHORT' as const },
    { symbol: 'XAUUSDT', side: 'SHORT' as const },
  ];

  const thirdAltShort = evaluateSameDirectionCorrelationCap({
    symbol: 'SOLUSDT',
    side: 'SHORT',
    activePositions: open,
    maxSameDirectionCrypto: 2,
  });
  assert.equal(thirdAltShort.allowed, false);

  const oppositeLong = evaluateSameDirectionCorrelationCap({
    symbol: 'SOLUSDT',
    side: 'LONG',
    activePositions: open,
    maxSameDirectionCrypto: 2,
  });
  assert.equal(oppositeLong.allowed, true);

  assert.equal(evaluateStrategyDirectionBias('LONG_ONLY', 'SHORT').allowed, false);
  assert.equal(evaluateStrategyDirectionBias('SHORT_ONLY', 'LONG').allowed, false);
  assert.equal(evaluateStrategyDirectionBias('LONG_ONLY', 'LONG').allowed, true);
});

test('parseAiConductorResponse validates Ollama JSON, strips fences, filters unknown IDs, and clamps mutations', () => {
  const snapshot: MarketSnapshotForAi = {
    regimeLabel: 'Отскок BTC',
    primaryEvent: 'BTC_BOUNCE_REVERSAL',
    secondaryEvents: [],
    eventLabelRu: 'Отскок / разворот BTC вверх',
    btcPrice: 59400,
    btcChange24hPct: -2.5,
    btcEmaTrendBps: 7.2,
    btcVwapDevPct: 0.41,
    marketBreadthPct: 48,
    avgAtrPct: 4.8,
    maxCrowdSharePct: 78.2,
    crowdedSymbols: ['DOGEUSDT (78.2% LONG)'],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 1,
    workingCapitalUsdt: 300,
  };

  const perfList: StrategyPerformanceInput[] = STRATEGY_CATALOG_14.map((s) => ({
    agentId: s.agentId,
    name: s.name,
    strategyFamily: s.strategyFamily,
    preferredEvents: s.preferredEvents,
    directionBias: s.directionBias,
    isEnabled: s.defaultEnabled,
    tradesCount: 2,
    winRatePct: s.agentId === 'strat-btc-bounce-hunter' ? 50 : 70,
    profitFactor: s.agentId === 'strat-btc-bounce-hunter' ? 0.6 : 1.8,
    realizedPnlUsdt: s.agentId === 'strat-btc-bounce-hunter' ? -1.4 : 0.9,
    riskPerTradePct: s.riskPerTradePct,
    targetTpPct: s.targetTpPct,
    confidenceThreshold: s.confidenceThreshold,
    atrMultiplier: s.atrMultiplier,
    weights: s.weights,
  }));

  const prompt = buildAiConductorPrompt(snapshot, perfList);
  assert.ok(prompt.includes('BTC_BOUNCE_REVERSAL'));
  assert.ok(prompt.includes('strat-btc-bounce-hunter'));

  const rawOllamaOutput = [
    '```json',
    JSON.stringify({
      summary: 'BTC развернулся вверх (+0.41% к VWAP), поэтому переключаемся на отскоковую связку и урезаем риск по шорт-сетке.',
      activeComboIds: [
        'strat-btc-bounce-hunter',
        'strat-gold-safe-haven',
        'non-existent-id',
      ],
      mutations: [
        {
          agentId: 'strat-btc-bounce-hunter',
          reason: 'Повышаем порог после стопа на SUI',
          confidenceThresholdDelta: 0.99,
          riskPerTradePct: 0.1,
          targetTpPct: 4.8,
        },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseAiConductorResponse(rawOllamaOutput, perfList, snapshot, {
    modelUsed: 'nemotron-3-nano:30b',
    latencyMs: 640,
    nowTs: 1795270000000,
  });
  assert.ok(parsed);
  assert.equal(parsed.source, 'OLLAMA_AI');
  assert.deepEqual(parsed.activeComboIds, [
    'strat-btc-bounce-hunter',
    'strat-gold-safe-haven',
    'agent-onnx-ppo-v2',
  ]);
  assert.equal(parsed.mutations.length, 1);
  // Clamped safely inside [ -0.03, 0.03 ], [ 0.65, 1.05 ], and [ 2.2, 3.5 ]
  assert.equal(parsed.mutations[0].confidenceThresholdDelta, 0.03);
  assert.equal(parsed.mutations[0].riskPerTradePct, 0.65);
  assert.equal(parsed.mutations[0].targetTpPct, 3.5);
});

test('applyDeterministicEvolutionFallback and applyConductorDecisionToAgents update active combo and mutate weak bots', () => {
  const snapshot: MarketSnapshotForAi = {
    regimeLabel: 'Отскок BTC',
    primaryEvent: 'BTC_BOUNCE_REVERSAL',
    secondaryEvents: ['CROWD_EUPHORIA_COUNTER'],
    eventLabelRu: 'Отскок / разворот BTC вверх',
    btcPrice: 59500,
    btcChange24hPct: -1.8,
    btcEmaTrendBps: 9.0,
    btcVwapDevPct: 0.55,
    marketBreadthPct: 50,
    avgAtrPct: 4.5,
    maxCrowdSharePct: 79.0,
    crowdedSymbols: ['DOGEUSDT (79.0% LONG)'],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 1,
    workingCapitalUsdt: 300,
  };

  const agents = STRATEGY_CATALOG_14.map((s) => ({
    ...s,
    isEnabled: s.defaultEnabled,
    mutationCount: 0,
    lastMutatedReason: undefined as string | undefined,
    lastMutatedAt: undefined as number | undefined,
    brain: createDefaultBotBrain('ONNX_RL', s.agentId),
  }));

  const perfList: StrategyPerformanceInput[] = agents.map((a) => ({
    agentId: a.agentId,
    name: a.name,
    strategyFamily: a.strategyFamily,
    preferredEvents: a.preferredEvents,
    directionBias: a.directionBias,
    isEnabled: Boolean(a.isEnabled),
    tradesCount: a.agentId === 'agent-onnx-ppo-v2' ? 3 : 0,
    winRatePct: a.agentId === 'agent-onnx-ppo-v2' ? 33 : 0,
    profitFactor: a.agentId === 'agent-onnx-ppo-v2' ? 0.45 : 0,
    realizedPnlUsdt: a.agentId === 'agent-onnx-ppo-v2' ? -1.89 : 0,
    riskPerTradePct: a.riskPerTradePct,
    targetTpPct: a.targetTpPct,
    confidenceThreshold: a.brain.confidenceThreshold,
    atrMultiplier: a.brain.atrMultiplier,
    weights: a.brain.weights,
  }));

  const fallback = applyDeterministicEvolutionFallback(snapshot, perfList, { nowTs: 1795271000000 });
  assert.equal(fallback.source, 'QUANT_FALLBACK');
  assert.equal(fallback.activeComboIds.length, 3);
  assert.ok(fallback.activeComboIds.includes('strat-btc-bounce-hunter'));
  assert.ok(!fallback.activeComboIds.includes('strat-liq-cascade-hunter'));

  const applied = applyConductorDecisionToAgents(agents, fallback);
  assert.ok(applied.updatedCount > 0);
  assert.ok(applied.mutatedIds.includes('agent-onnx-ppo-v2'));

  const mutatedBot = agents.find((a) => a.agentId === 'agent-onnx-ppo-v2')!;
  assert.equal(mutatedBot.mutationCount, 1);
  assert.ok(mutatedBot.riskPerTradePct < 1.4);
  assert.ok(mutatedBot.brain.confidenceThreshold >= 0.25 && mutatedBot.brain.confidenceThreshold <= 0.29);
  assert.ok(mutatedBot.lastMutatedReason);

  const enabledCount = agents.filter((a) => a.isEnabled).length;
  assert.equal(enabledCount, 3);

  // Repeated fallback cycle WITHOUT any new closed trade must NOT mutate again
  const perfAfterMutation: StrategyPerformanceInput[] = agents.map((a) => ({
    agentId: a.agentId,
    name: a.name,
    strategyFamily: a.strategyFamily,
    preferredEvents: a.preferredEvents,
    directionBias: a.directionBias,
    isEnabled: Boolean(a.isEnabled),
    tradesCount: a.agentId === 'agent-onnx-ppo-v2' ? 3 : 0,
    winRatePct: a.agentId === 'agent-onnx-ppo-v2' ? 33 : 0,
    profitFactor: a.agentId === 'agent-onnx-ppo-v2' ? 0.45 : 0,
    realizedPnlUsdt: a.agentId === 'agent-onnx-ppo-v2' ? -1.89 : 0,
    riskPerTradePct: a.riskPerTradePct,
    targetTpPct: a.targetTpPct,
    confidenceThreshold: a.brain.confidenceThreshold,
    atrMultiplier: a.brain.atrMultiplier,
    weights: a.brain.weights,
    lastMutatedAt: a.lastMutatedAt,
    latestTradeClosedAt: a.agentId === 'agent-onnx-ppo-v2' ? 1795270500000 : undefined,
  }));
  const repeatFallback = applyDeterministicEvolutionFallback(snapshot, perfAfterMutation, {
    nowTs: 1795272200000,
  });
  assert.equal(repeatFallback.mutations.length, 0);
});

test('resolveCorrelationCapBySlots and evaluateStalePositionExit prevent multi-day slot lockups', () => {
  assert.equal(resolveCorrelationCapBySlots(7, false), 4);
  assert.equal(resolveCorrelationCapBySlots(7, true), 2);
  assert.equal(resolveCorrelationCapBySlots(5, false), 3);
  assert.equal(resolveCorrelationCapBySlots(4, false), 3);
  assert.equal(resolveCorrelationCapBySlots(4, true), 2);
  assert.equal(resolveCorrelationCapBySlots(3, true), 2);
  assert.equal(resolveCorrelationCapBySlots(2, false), 1);
  assert.equal(resolveCorrelationCapBySlots(2, true), 1);
  // 10-slot experiment budget: up to 6 same-direction during the day, still 2 at night
  assert.equal(resolveCorrelationCapBySlots(10, false), 6);
  assert.equal(resolveCorrelationCapBySlots(10, true), 2);
  assert.equal(resolveCorrelationCapBySlots(8, false), 4);
  assert.equal(resolveCorrelationCapBySlots(9, false), 4);

  const now = 1795341600000;
  // 18h held ETHUSDT in micro-TP zone (+0.28%) must NOT close in a micro-TP
  const ethMicroFlat = evaluateStalePositionExit({
    symbol: 'ETHUSDT',
    side: 'LONG',
    entryPrice: 1681.2,
    currentPrice: 1686.0,
    openedAt: now - 18 * 3600 * 1000,
    nowTs: now,
    primaryEvent: 'BULL_EXPANSION',
  });
  assert.equal(ethMicroFlat.shouldExit, false);

  // 18h held ETHUSDT with meaningful >= +0.90% profit (+1.00%) should rotate out to free slot
  const ethProfitStale = evaluateStalePositionExit({
    symbol: 'ETHUSDT',
    side: 'LONG',
    entryPrice: 1681.2,
    currentPrice: 1698.1,
    openedAt: now - 18 * 3600 * 1000,
    nowTs: now,
    primaryEvent: 'BULL_EXPANSION',
  });
  assert.equal(ethProfitStale.shouldExit, true);

  // 40h held XAUUSDT SHORT during BULL_EXPANSION (-0.54%) should rotate out
  const xauCounterStale = evaluateStalePositionExit({
    symbol: 'XAUUSDT',
    side: 'SHORT',
    entryPrice: 3544.9,
    currentPrice: 3564.0,
    openedAt: now - 40 * 3600 * 1000,
    nowTs: now,
    primaryEvent: 'BULL_EXPANSION',
  });
  assert.equal(xauCounterStale.shouldExit, true);

  // Fresh 2h trade must stay open
  const freshTrade = evaluateStalePositionExit({
    symbol: 'SOLUSDT',
    side: 'LONG',
    entryPrice: 100,
    currentPrice: 100.2,
    openedAt: now - 2 * 3600 * 1000,
    nowTs: now,
    primaryEvent: 'BULL_EXPANSION',
  });
  assert.equal(freshTrade.shouldExit, false);
});

test('parseAiConductorResponse guarantees at least 3 strategies when LLM returns only 2', () => {
  const snapshot: MarketSnapshotForAi = {
    regimeLabel: 'Бычий тренд',
    primaryEvent: 'BULL_EXPANSION',
    secondaryEvents: [],
    eventLabelRu: 'Устойчивый бычий тренд / альт-ралли',
    btcPrice: 68500,
    btcChange24hPct: 2.1,
    btcEmaTrendBps: 9.0,
    btcVwapDevPct: 0.45,
    marketBreadthPct: 68,
    avgAtrPct: 4.5,
    maxCrowdSharePct: 74,
    crowdedSymbols: [],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 4,
    workingCapitalUsdt: 300,
  };

  const perfList: StrategyPerformanceInput[] = FULL_STRATEGY_CATALOG.map((s) => ({
    agentId: s.agentId,
    name: s.name,
    strategyFamily: s.strategyFamily,
    preferredEvents: s.preferredEvents,
    directionBias: s.directionBias,
    isEnabled: s.defaultEnabled,
    tradesCount: 0,
    winRatePct: 0,
    profitFactor: 1.5,
    realizedPnlUsdt: 0,
    riskPerTradePct: s.riskPerTradePct,
    targetTpPct: s.targetTpPct,
    confidenceThreshold: s.confidenceThreshold,
    atrMultiplier: s.atrMultiplier,
    weights: s.weights,
  }));

  const twoOnlyJson = JSON.stringify({
    summary: 'Выбраны две трендовые стратегии.',
    activeComboIds: ['strat-oi-cvd-divergence', 'strat-btc-beta-rotation'],
    mutations: [],
  });

  const parsed = parseAiConductorResponse(twoOnlyJson, perfList, snapshot, {
    modelUsed: 'GigaChat-2:2.0.28.2',
    latencyMs: 1650,
    source: 'GIGACHAT_AI',
  });
  assert.ok(parsed);
  assert.equal(parsed.activeComboIds.length, 3);
  assert.equal(parsed.activeComboIds[0], 'strat-oi-cvd-divergence');
  assert.equal(parsed.activeComboIds[1], 'strat-btc-beta-rotation');
  assert.equal(new Set(parsed.activeComboIds).size, 3);
});

test('evaluateUnifiedTradePolicy & evaluateCounterTrendDefenseExit enforce Rules + Settings + News + AI Policy', () => {
  // 1. During MARKET_FLUSH_SHORT, counter-trend LONG crypto entries must be blocked (unless strong BTC recovery or XAU)
  const blockKnifeLong = evaluateUnifiedTradePolicy({
    symbol: 'SUIUSDT',
    side: 'LONG',
    strategyId: 'agent-onnx-ppo-v2',
    strategyName: 'Delta-L2',
    directionBias: 'BOTH',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'SHORT_PREFERRED',
    btcEmaTrendBps: -4.2,
    btcVwapDevPct: -0.35,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(blockKnifeLong.allowed, false);
  assert.equal(blockKnifeLong.vetoSource, 'AI_POLICY');
  assert.equal(blockKnifeLong.hardVeto, true, 'knife guard must be a hard veto the conductor cannot override');

  // 1b. Other AI policy vetoes stay advisory (no hardVeto flag)
  const defenseOnly = evaluateUnifiedTradePolicy({
    symbol: 'SUIUSDT',
    side: 'LONG',
    strategyId: 'agent-onnx-ppo-v2',
    strategyName: 'Delta-L2',
    directionBias: 'BOTH',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'DEFENSE_ONLY',
    btcEmaTrendBps: -4.2,
    btcVwapDevPct: -0.35,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(defenseOnly.allowed, false);
  assert.notEqual(defenseOnly.hardVeto, true);

  // 2. Same flush allows SHORT and defensive XAUUSDT
  const allowFlushShort = evaluateUnifiedTradePolicy({
    symbol: 'SUIUSDT',
    side: 'SHORT',
    strategyId: 'strat-liq-cascade-hunter',
    strategyName: 'Cascade-VPIN',
    directionBias: 'SHORT_ONLY',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'SHORT_PREFERRED',
    btcEmaTrendBps: -4.2,
    btcVwapDevPct: -0.35,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(allowFlushShort.allowed, true);

  const allowGoldInFlush = evaluateUnifiedTradePolicy({
    symbol: 'XAUUSDT',
    side: 'LONG',
    strategyId: 'strat-gold-safe-haven',
    strategyName: 'Aurum-Shield',
    directionBias: 'BOTH',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'SHORT_PREFERRED',
    btcEmaTrendBps: -4.2,
    btcVwapDevPct: -0.35,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(allowGoldInFlush.allowed, true);

  // 3. Respects user settings (goldAllowed: false) and critical symbol news
  const blockedGoldSetting = evaluateUnifiedTradePolicy({
    symbol: 'XAUUSDT',
    side: 'LONG',
    strategyId: 'strat-gold-safe-haven',
    strategyName: 'Aurum-Shield',
    primaryEvent: 'LOW_VOL_RANGE',
    btcEmaTrendBps: 0,
    btcVwapDevPct: 0,
    macroBlocked: false,
    goldAllowed: false,
  });
  assert.equal(blockedGoldSetting.allowed, false);
  assert.equal(blockedGoldSetting.vetoSource, 'SETTINGS');

  const blockedCriticalNews = evaluateUnifiedTradePolicy({
    symbol: 'LINKUSDT',
    side: 'LONG',
    strategyId: 'agent-onnx-ppo-v2',
    strategyName: 'Delta-L2',
    primaryEvent: 'LOW_VOL_RANGE',
    btcEmaTrendBps: 1.0,
    btcVwapDevPct: 0.1,
    macroBlocked: false,
    goldAllowed: true,
    hasCriticalRiskNewsOnSymbol: true,
    criticalRiskTag: 'CRITICAL_SECURITY_OR_DELIST_RISK',
  });
  assert.equal(blockedCriticalNews.allowed, false);
  assert.equal(blockedCriticalNews.vetoSource, 'NEWS');

  // 4. Open counter-trend LONG in MARKET_FLUSH_SHORT blocks DCA, keeps normal winning trades (+0.95%) open for BE/Trail/TP, and only exits early on verified critical symbol risk news
  const now = 1795456989000;
  const normalWinnerHold = evaluateCounterTrendDefenseExit({
    symbol: 'DOTUSDT',
    side: 'LONG',
    entryPrice: 1.0,
    currentPrice: 1.0095,
    openedAt: now - 35 * 60000,
    nowTs: now,
    primaryEvent: 'MARKET_FLUSH_SHORT',
  });
  assert.equal(normalWinnerHold.blockDca, true);
  assert.equal(normalWinnerHold.shouldExit, false);

  const criticalNewsUnload = evaluateCounterTrendDefenseExit({
    symbol: 'DOTUSDT',
    side: 'LONG',
    entryPrice: 1.0,
    currentPrice: 1.0025,
    openedAt: now - 35 * 60000,
    nowTs: now,
    primaryEvent: 'MARKET_FLUSH_SHORT',
    hasCriticalRiskNewsOnSymbol: true,
  });
  assert.equal(criticalNewsUnload.blockDca, true);
  assert.equal(criticalNewsUnload.shouldExit, true);

  // Micro-profit (+0.30%) must NOT panic-close into a micro-TP
  const microFeeZoneDefense = evaluateCounterTrendDefenseExit({
    symbol: 'SOLUSDT',
    side: 'LONG',
    entryPrice: 100.0,
    currentPrice: 100.3,
    openedAt: now - 35 * 60000,
    nowTs: now,
    primaryEvent: 'MARKET_FLUSH_SHORT',
  });
  assert.equal(microFeeZoneDefense.blockDca, true);
  assert.equal(microFeeZoneDefense.shouldExit, false);

  // Deep loss (-1.5%) does NOT panic-close and keeps DCA blocked while letting hard SL handle risk
  const deepHoldDefense = evaluateCounterTrendDefenseExit({
    symbol: 'DOTUSDT',
    side: 'LONG',
    entryPrice: 1.0,
    currentPrice: 0.985,
    openedAt: now - 35 * 60000,
    nowTs: now,
    primaryEvent: 'MARKET_FLUSH_SHORT',
  });
  assert.equal(deepHoldDefense.blockDca, true);
  assert.equal(deepHoldDefense.shouldExit, false);

  // 5. rankStrategiesForSnapshot puts Cascade-VPIN ahead of Bounce-Hunter during MARKET_FLUSH_SHORT and injects news into prompt
  const flushSnap: MarketSnapshotForAi = {
    regimeLabel: 'Пролив',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    secondaryEvents: [],
    eventLabelRu: 'Общерыночный пролив и давление продаж',
    btcPrice: 60100,
    btcChange24hPct: -4.2,
    btcEmaTrendBps: -7.5,
    btcVwapDevPct: -0.45,
    marketBreadthPct: 24,
    avgAtrPct: 5.5,
    maxCrowdSharePct: 72,
    crowdedSymbols: [],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 2,
    workingCapitalUsdt: 300,
    newsBiasScore: -0.75,
    recentNewsSummary: [
      { source: '@WatcherGuru', symbol: 'BTCUSDT', sentiment: 'BEARISH', headline: 'Crypto continues to crash' },
    ],
  };
  const perfAll: StrategyPerformanceInput[] = FULL_STRATEGY_CATALOG.map((s) => ({
    ...s,
    isEnabled: s.defaultEnabled,
    tradesCount: 0,
    winRatePct: 0,
    profitFactor: 1.5,
    realizedPnlUsdt: 0,
  }));
  const rankedFlush = rankStrategiesForSnapshot(flushSnap, perfAll);
  const topIds = rankedFlush.slice(0, 4).map((s) => s.agentId);
  assert.ok(topIds.includes('strat-liq-cascade-hunter'));
  assert.ok(!topIds.includes('strat-btc-bounce-hunter'));
  assert.ok(buildAiConductorPrompt(flushSnap, perfAll).includes('@WatcherGuru'));
});

test('no simultaneous LONG+SHORT deadlock in [3.5..5.0] bps zone and blockedSymbols obeys anchor/justify guardrails', () => {
  // During MARKET_FLUSH_SHORT + SHORT_PREFERRED at mild +4.1 bps / +0.25% bounce, SHORT remains permitted (no deadlock!)
  const midBounceShort = evaluateUnifiedTradePolicy({
    symbol: 'SUIUSDT',
    side: 'SHORT',
    strategyId: 'strat-liq-cascade-hunter',
    strategyName: 'Cascade-VPIN',
    directionBias: 'SHORT_ONLY',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'SHORT_PREFERRED',
    btcEmaTrendBps: 4.1,
    btcVwapDevPct: 0.25,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(midBounceShort.allowed, true);

  // Stronger genuine BTC recovery (>= 5.0 bps and >= 0.30% VWAP) DOES veto alt SHORT
  const realRecoveryShort = evaluateUnifiedTradePolicy({
    symbol: 'SUIUSDT',
    side: 'SHORT',
    strategyId: 'strat-liq-cascade-hunter',
    strategyName: 'Cascade-VPIN',
    directionBias: 'SHORT_ONLY',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    aiAllowedDirectionMode: 'SHORT_PREFERRED',
    btcEmaTrendBps: 5.4,
    btcVwapDevPct: 0.34,
    macroBlocked: false,
    goldAllowed: true,
  });
  assert.equal(realRecoveryShort.allowed, false);
  assert.equal(realRecoveryShort.vetoSource, 'RULE');

  // parseAiConductorResponse blocks arbitrary anchor bans (BTC/ETH/SOL) while allowing critical-risk XAU & crowded/volatile bans capped at 3
  const snapWithRisk: MarketSnapshotForAi = {
    regimeLabel: 'Пролив',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    secondaryEvents: [],
    eventLabelRu: 'Общерыночный пролив',
    btcPrice: 60100,
    btcChange24hPct: -4.2,
    btcEmaTrendBps: -7.5,
    btcVwapDevPct: -0.45,
    marketBreadthPct: 24,
    avgAtrPct: 5.5,
    maxCrowdSharePct: 81,
    crowdedSymbols: ['DOGEUSDT (81% LONG)'],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 1,
    workingCapitalUsdt: 300,
    newsBiasScore: -0.5,
    criticalRiskSymbols: ['XAUUSDT'],
    recentNewsSummary: [],
  };
  const perfAll: StrategyPerformanceInput[] = FULL_STRATEGY_CATALOG.map((s) => ({
    ...s,
    isEnabled: s.defaultEnabled,
    tradesCount: 0,
    winRatePct: 0,
    profitFactor: 1.5,
    realizedPnlUsdt: 0,
  }));

  const aiJson = JSON.stringify({
    summary: 'Шортим слабые альты и исключаем перегретый DOGE и XAU под критическим риском.',
    allowedDirectionMode: 'SHORT_PREFERRED',
    blockedSymbols: ['BTCUSDT', 'SOLUSDT', 'XAUUSDT', 'DOGEUSDT', 'SUIUSDT', 'NEARUSDT'],
    activeComboIds: [
      'strat-liq-cascade-hunter',
      'agent-onnx-ppo-v2',
      'strat-oi-cvd-divergence',
      'strat-short-squeeze-fade',
    ],
    mutations: [],
  });
  const parsed = parseAiConductorResponse(aiJson, perfAll, snapWithRisk, {
    modelUsed: 'gpt-oss:20b',
    latencyMs: 500,
  });
  assert.ok(parsed);
  assert.ok(!parsed.blockedSymbols?.includes('BTCUSDT'));
  assert.ok(!parsed.blockedSymbols?.includes('SOLUSDT'));
  assert.ok(parsed.blockedSymbols?.includes('XAUUSDT'));
  assert.ok(parsed.blockedSymbols?.includes('DOGEUSDT'));
  assert.ok((parsed.blockedSymbols?.length || 0) <= 3);

  // Verify stuck 0.34 thresholds automatically heal down to <= 0.29 on conductor apply
  const stuckAgents = STRATEGY_CATALOG_14.map((s) => {
    const b = createDefaultBotBrain('ONNX_RL', s.agentId);
    b.confidenceThreshold = 0.34;
    return { ...s, isEnabled: s.defaultEnabled, brain: b };
  });
  const healed = applyConductorDecisionToAgents(stuckAgents, parsed);
  assert.ok(healed.updatedCount > 0);
  for (const ag of stuckAgents) {
    assert.ok(ag.brain.confidenceThreshold <= 0.29);
  }
});

test('computeLiveBtcImpulseMetrics and evaluateBtcBounceShortVeto catch live unclosed short squeezes immediately', () => {
  const impulse = computeLiveBtcImpulseMetrics({
    bars15m: [
      { open: 67000, close: 66950 },
      { open: 66950, close: 67100 }, // active candle opened at 66950
    ],
    livePrice: 67320, // +0.55% squeeze on live candle before 15m close!
  });
  assert.ok(impulse.currentCandlePct >= 0.50);
  assert.ok(impulse.maxUpImpulsePct >= 0.50);

  const liveSqueezeVeto = evaluateBtcBounceShortVeto({
    symbol: 'BCHUSDT',
    side: 'SHORT',
    btcEmaTrendBps: -2.0, // closed EMA still negative!
    btcVwapDevPct: -0.15,
    btcLiveUpImpulsePct: impulse.maxUpImpulsePct,
    primaryEvent: 'MARKET_FLUSH_SHORT',
  });
  assert.equal(liveSqueezeVeto.allowed, false);
  assert.match(liveSqueezeVeto.reason || '', /Live Squeeze Guard/);

  const cooldownVeto = evaluateBtcBounceShortVeto({
    symbol: 'BCHUSDT',
    side: 'SHORT',
    btcEmaTrendBps: -2.0,
    btcVwapDevPct: -0.15,
    btcLiveUpImpulsePct: 0.05,
    btcSqueezePauseActive: true,
  });
  assert.equal(cooldownVeto.allowed, false);
  assert.match(cooldownVeto.reason || '', /Cooldow|Cooldown/i);

  // XAUUSDT remains exempt from crypto squeeze veto
  const goldAllowed = evaluateBtcBounceShortVeto({
    symbol: 'XAUUSDT',
    side: 'SHORT',
    btcEmaTrendBps: 0,
    btcVwapDevPct: 0,
    btcLiveUpImpulsePct: 1.2,
    btcSqueezePauseActive: true,
  });
  assert.equal(goldAllowed.allowed, true);
});

test('evaluateConsecutiveLossGuard enforces 2-loss direction pause (45m), 3-loss global pause (60m), and resets on profit', () => {
  const now = 1_795_600_000_000;

  // 2 consecutive SHORT losses within 10 minutes -> SHORT blocked (45m), LONG still allowed
  const twoShortLosses = [
    { side: 'SHORT' as const, netPnlUsdt: -1.92, closedAt: now - 5 * 60_000 },
    { side: 'SHORT' as const, netPnlUsdt: -2.50, closedAt: now - 15 * 60_000 },
    { side: 'LONG' as const, netPnlUsdt: 2.80, closedAt: now - 40 * 60_000 },
  ];
  const shortBlocked = evaluateConsecutiveLossGuard({
    side: 'SHORT',
    closedTrades: twoShortLosses,
    nowTs: now,
  });
  assert.equal(shortBlocked.allowed, false);
  assert.equal(shortBlocked.guardType, 'DIRECTION_STREAK');

  const longStillOk = evaluateConsecutiveLossGuard({
    side: 'LONG',
    closedTrades: twoShortLosses,
    nowTs: now,
  });
  assert.equal(longStillOk.allowed, true);

  // 3 consecutive losses overall -> BOTH directions blocked for 60m
  const threeGlobalLosses = [
    { side: 'LONG' as const, netPnlUsdt: -2.20, closedAt: now - 10 * 60_000 },
    { side: 'SHORT' as const, netPnlUsdt: -1.90, closedAt: now - 20 * 60_000 },
    { side: 'SHORT' as const, netPnlUsdt: -2.10, closedAt: now - 30 * 60_000 },
  ];
  const globalBlockLong = evaluateConsecutiveLossGuard({
    side: 'LONG',
    closedTrades: threeGlobalLosses,
    nowTs: now,
  });
  assert.equal(globalBlockLong.allowed, false);
  assert.equal(globalBlockLong.guardType, 'GLOBAL_STREAK');

  // After 61m cooldown expires, entries resume; or a new winning trade breaks the streak immediately
  const afterCooldown = evaluateConsecutiveLossGuard({
    side: 'LONG',
    closedTrades: threeGlobalLosses,
    nowTs: now + 52 * 60_000, // 62m after most recent loss
  });
  assert.equal(afterCooldown.allowed, true);

  const afterLongWinGlobalReset = evaluateConsecutiveLossGuard({
    side: 'LONG',
    closedTrades: [
      { side: 'LONG' as const, netPnlUsdt: 3.10, closedAt: now - 2 * 60_000 },
      ...threeGlobalLosses,
    ],
    nowTs: now,
  });
  assert.equal(afterLongWinGlobalReset.allowed, true);

  const afterShortWinDirReset = evaluateConsecutiveLossGuard({
    side: 'SHORT',
    closedTrades: [
      { side: 'SHORT' as const, netPnlUsdt: 3.10, closedAt: now - 2 * 60_000 },
      ...twoShortLosses,
    ],
    nowTs: now,
  });
  assert.equal(afterShortWinDirReset.allowed, true);
});

test('NEXT_GEN_ALPHA_STRATEGIES_3 extend the keepers to 6; FULL_STRATEGY_CATALOG adds the 12 experiment clones', () => {
  assert.equal(NEXT_GEN_ALPHA_STRATEGIES_3.length, 3);
  assert.equal(STRATEGY_CATALOG_14.length + NEXT_GEN_ALPHA_STRATEGIES_3.length, 6);
  assert.equal(FULL_STRATEGY_CATALOG.length, 18);
  const ids = new Set(FULL_STRATEGY_CATALOG.map((s) => s.agentId));
  assert.equal(ids.size, 18);

  for (const s of NEXT_GEN_ALPHA_STRATEGIES_3) {
    assert.equal(s.defaultMode, 'SHADOW');
    assert.ok(s.riskPerTradePct >= 0.65 && s.riskPerTradePct <= 0.85);
  }
  // Cascade-VPIN stays enabled; OI-CVD and Beta-Pairs were the worst live performers and are retired.
  assert.equal(NEXT_GEN_ALPHA_STRATEGIES_3.find((s) => s.agentId === 'strat-liq-cascade-hunter')!.defaultEnabled, true);
  assert.equal(NEXT_GEN_ALPHA_STRATEGIES_3.find((s) => s.agentId === 'strat-oi-cvd-divergence')!.defaultEnabled, false);
  assert.equal(NEXT_GEN_ALPHA_STRATEGIES_3.find((s) => s.agentId === 'strat-btc-beta-rotation')!.defaultEnabled, false);

  const prompt = buildAiConductorPrompt(
    {
      regimeLabel: 'RANGE',
      primaryEvent: 'LOW_VOL_RANGE',
      secondaryEvents: [],
      eventLabelRu: 'Боковик',
      btcPrice: 68000,
      btcChange24hPct: 0.4,
      btcEmaTrendBps: 1.5,
      btcVwapDevPct: 0.1,
      marketBreadthPct: 52,
      avgAtrPct: 2.1,
      maxCrowdSharePct: 70,
      crowdedSymbols: [],
      isMacroBlocked: false,
      isNightSession: false,
      openPositionsCount: 1,
      workingCapitalUsdt: 300,
      microstructureContext: {
        quantRegime: 'CHOP_SIDEWAYS',
        avgVpin: 0.48,
        btcOiChangePct: 1.25,
        btcTakerBuyRatio: 0.56,
        totalLiqUsd15m: 310000,
      },
    },
    []
  );
  assert.ok(prompt.includes('Бык против Медведя'));
  assert.ok(prompt.includes('CHOP_SIDEWAYS'));
  assert.ok(prompt.includes('TakerBuy=56%'));
});

test('parseAiConductorResponse blocks LLM mutations without fresh closed trades and removes direction-conflicting strategies', () => {
  const baseSnap: MarketSnapshotForAi = {
    regimeLabel: 'Медвежий пролив',
    primaryEvent: 'MARKET_FLUSH_SHORT',
    secondaryEvents: [],
    eventLabelRu: 'Общерыночный пролив',
    btcPrice: 64000,
    btcChange24hPct: -4.2,
    btcEmaTrendBps: -25.0,
    btcVwapDevPct: -1.1,
    marketBreadthPct: 18,
    avgAtrPct: 2.8,
    maxCrowdSharePct: 68,
    crowdedSymbols: [],
    isMacroBlocked: false,
    isNightSession: false,
    openPositionsCount: 0,
    workingCapitalUsdt: 300,
  };

  const nowTs = 1_796_000_000_000;
  const perfList: StrategyPerformanceInput[] = FULL_STRATEGY_CATALOG.map((s) => ({
    agentId: s.agentId,
    name: s.name,
    strategyFamily: s.strategyFamily,
    preferredEvents: s.preferredEvents,
    directionBias: s.directionBias,
    isEnabled: s.defaultEnabled,
    tradesCount:
      s.agentId === 'strat-liq-cascade-hunter'
        ? 4
        : s.agentId === 'agent-onnx-ppo-v2'
        ? 3
        : 0,
    winRatePct: 45,
    profitFactor: 1.2,
    realizedPnlUsdt: -0.5,
    riskPerTradePct: s.riskPerTradePct,
    targetTpPct: s.targetTpPct,
    confidenceThreshold: s.confidenceThreshold,
    atrMultiplier: s.atrMultiplier,
    weights: s.weights,
    lastMutatedAt: s.agentId === 'agent-onnx-ppo-v2' ? nowTs - 120_000 : undefined,
    latestTradeClosedAt:
      s.agentId === 'strat-liq-cascade-hunter'
        ? nowTs - 60_000
        : s.agentId === 'agent-onnx-ppo-v2'
        ? nowTs - 600_000 // older than lastMutatedAt -> must block!
        : undefined,
  }));

  const rawJson = JSON.stringify({
    summary: 'Шортим пролив.',
    allowedDirectionMode: 'SHORT_PREFERRED',
    activeComboIds: [
      'strat-btc-bounce-hunter', // LONG_ONLY in SHORT_PREFERRED -> must be filtered out!
      'strat-liq-cascade-hunter',
      'agent-onnx-ppo-v2',
      'strat-oi-cvd-divergence',
    ],
    mutations: [
      { agentId: 'strat-btc-bounce-hunter', reason: '0 trades', confidenceThresholdDelta: 0.02 },
      { agentId: 'agent-onnx-ppo-v2', reason: 'stale trade', confidenceThresholdDelta: 0.02 },
      { agentId: 'strat-liq-cascade-hunter', reason: 'fresh trade data', confidenceThresholdDelta: -0.01 },
    ],
  });

  const parsed = parseAiConductorResponse(rawJson, perfList, baseSnap, {
    modelUsed: 'test-model',
    latencyMs: 120,
    nowTs,
  });
  assert.ok(parsed);
  assert.ok(!parsed.activeComboIds.includes('strat-btc-bounce-hunter'));
  assert.ok(parsed.activeComboIds.includes('strat-liq-cascade-hunter'));
  assert.ok(parsed.activeComboIds.length >= 3);
  assert.equal(parsed.mutations.length, 1);
  assert.equal(parsed.mutations[0].agentId, 'strat-liq-cascade-hunter');
});


test('experiment clones: 2 per keeper, unique ids, params inside reload validation bounds', () => {
  const ids = FULL_STRATEGY_CATALOG.map((s) => s.agentId);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 6 + 12); // 6 keepers + 2 clones each
  const keepers = ['agent-onnx-ppo-v2', 'strat-btc-bounce-hunter', 'strat-gold-safe-haven',
    'strat-liq-cascade-hunter', 'strat-oi-cvd-divergence', 'strat-btc-beta-rotation'];
  for (const baseId of keepers) {
    const base = FULL_STRATEGY_CATALOG.find((s) => s.agentId === baseId)!;
    const fast = FULL_STRATEGY_CATALOG.find((s) => s.agentId === `${baseId}-fast`)!;
    const wide = FULL_STRATEGY_CATALOG.find((s) => s.agentId === `${baseId}-wide`)!;
    assert.ok(fast && wide, `clones exist for ${baseId}`);
    // same signal engine, different exit/sizing knobs
    assert.equal(fast.engineType, base.engineType);
    assert.equal(wide.engineType, base.engineType);
    assert.deepEqual(fast.allowedSymbols, base.allowedSymbols);
    assert.ok(fast.targetTpPct < base.targetTpPct && base.targetTpPct < wide.targetTpPct);
    assert.ok(fast.riskPerTradePct <= base.riskPerTradePct && wide.riskPerTradePct >= base.riskPerTradePct);
    for (const c of [fast, wide]) {
      // ranges the runtime-state loader accepts; outside them a saved agent resets to seed
      assert.ok(c.tpSlRatio >= 1.2 && c.tpSlRatio <= 2.3, `${c.agentId} tpSlRatio ${c.tpSlRatio}`);
      assert.ok(c.riskPerTradePct >= 0.65 && c.riskPerTradePct <= 1.05, `${c.agentId} risk ${c.riskPerTradePct}`);
      assert.ok(c.targetTpPct >= 2.2 && c.targetTpPct <= 3.55, `${c.agentId} tp ${c.targetTpPct}`);
      assert.ok(c.confidenceThreshold >= 0.26);
      // clones inherit the base strategy's enablement (retired families stay disabled)
      assert.equal(c.defaultEnabled, base.defaultEnabled);
    }
  }
});

test('retired worst bots (Delta-L2, OI-CVD, Beta-Pairs) and their clones are disabled by default', () => {
  for (const base of ['agent-onnx-ppo-v2', 'strat-oi-cvd-divergence', 'strat-btc-beta-rotation']) {
    assert.equal(isRetiredStrategyId(base), true);
    assert.equal(isRetiredStrategyId(`${base}-fast`), true);
    assert.equal(isRetiredStrategyId(`${base}-wide`), true);
  }
  for (const s of FULL_STRATEGY_CATALOG) {
    if (isRetiredStrategyId(s.agentId)) {
      assert.equal(s.defaultEnabled, false, `${s.agentId} must be disabled by default`);
    }
  }
  // Profitable families stay enabled: Bounce-Hunter, Aurum-Shield, Cascade-VPIN
  for (const id of ['strat-btc-bounce-hunter', 'strat-gold-safe-haven', 'strat-liq-cascade-hunter']) {
    assert.equal(isRetiredStrategyId(id), false);
    assert.equal(FULL_STRATEGY_CATALOG.find((s) => s.agentId === id)!.defaultEnabled, true);
  }
});

test('formatBtcDumpGuardMessage reports live dump only when the impulse is actually down', () => {
  const now = 1_000_000;
  const live = formatBtcDumpGuardMessage({
    symbol: 'BTCUSDT',
    liveDownImpulsePct: -0.61,
    pauseUntilTs: now + 25 * 60_000,
    nowTs: now,
  });
  assert.match(live, /на живом проливе BTC \(-0\.61% \/ пауза 25м\)/);

  // Pause set by an earlier dump still active, but the live impulse has faded to 0%
  const faded = formatBtcDumpGuardMessage({
    symbol: 'BTCUSDT',
    liveDownImpulsePct: 0,
    pauseUntilTs: now + 4 * 60_000 + 1_000,
    nowTs: now,
  });
  assert.match(faded, /пауза после пролива BTC, осталось 5 мин/);
  assert.doesNotMatch(faded, /0\.00%/);

  // Less than a minute left still reports at least 1 minute
  const lastMinute = formatBtcDumpGuardMessage({
    symbol: 'BTCUSDT',
    liveDownImpulsePct: 0,
    pauseUntilTs: now + 5_000,
    nowTs: now,
  });
  assert.match(lastMinute, /осталось 1 мин/);
});
