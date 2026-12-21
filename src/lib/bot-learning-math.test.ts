import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateDeepObi,
  calculateRsi14,
  calculateVwapDeviation,
  calculateAtr14Pct,
  createDefaultBotBrain,
  extractMarketFeatures,
  evaluateBotSignal,
  updateBotBrainOnline,
  runHistoricalKlineEpoch,
  evaluateSymbolCooldownGuard,
  evaluateBotReentryCooldownGuard,
  recordBotReentryCooldown,
  computeAdaptiveMarketProfile,
  adaptBotBrainToMarketRegime,
  calculateFreqaiDissimilarityIndex,
  checkFreqtradeMinimalRoi,
  evaluateFreqtradeShouldExit,
  evaluateLowProfitPairsProtection,
  applyFreqtradePairlistPipeline,
  buildTrendGridPlan,
  computeEffectiveGridRiskStopPct,
  evaluateTrendGridSafetyOrderFill,
  evaluateGridDcaMarketGuard,
  TREND_GRID_CORE_SYMBOLS,
  resolveDynamicVolatilityLimitPct,
  selectNextActingBot,
  isRealTelegramChatId,
  computeFeedItemFreshnessWeight,
  resolveDynamicCryptoUniverse,
  isEligibleDynamicCryptoSymbol,
  type SymbolCooldownEntry,
  type KlineBar,
} from './bot-learning-math.ts';

function generateSampleKlines(count: number, startPrice: number = 68000): KlineBar[] {
  const bars: KlineBar[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const delta = (i % 3 === 0 ? -1 : 1) * (p * 0.0025);
    const open = p;
    const close = p + delta;
    const high = Math.max(open, close) + p * 0.0018;
    const low = Math.min(open, close) - p * 0.0015;
    bars.push({
      timestamp: Date.now() - (count - i) * 300000,
      open,
      high,
      low,
      close,
      volume: 120 + i * 5,
      turnover: (120 + i * 5) * close,
    });
    p = close;
  }
  return bars;
}

test('calculateDeepObi returns positive imbalance when bids outweigh asks', () => {
  const bids = [
    { price: 68500, qty: 4.5 },
    { price: 68490, qty: 3.2 },
  ];
  const asks = [
    { price: 68505, qty: 1.0 },
    { price: 68515, qty: 0.8 },
  ];
  const res = calculateDeepObi(bids, asks, 10);
  assert.ok(res.obi > 0.4, `Expected strong positive OBI, got ${res.obi}`);
  assert.ok(res.spreadBps > 0 && res.spreadBps < 5, `Expected narrow spreadBps, got ${res.spreadBps}`);
});

test('calculateRsi14 and calculateAtr14Pct compute valid bounded technical metrics', () => {
  const klines = generateSampleKlines(30, 68000);
  const closes = klines.map((k) => k.close);
  const rsi = calculateRsi14(closes, 14);
  const atrPct = calculateAtr14Pct(klines, 14);
  const vwap = calculateVwapDeviation(klines);

  assert.ok(rsi >= 5 && rsi <= 95, `RSI out of bounds: ${rsi}`);
  assert.ok(atrPct >= 0.25 && atrPct <= 8.0, `ATR% out of bounds: ${atrPct}`);
  assert.ok(vwap.vwap > 60000, `VWAP should be near price: ${vwap.vwap}`);
});

test('evaluateBotSignal produces LONG/SHORT or SKIP based on threshold and spread guard', () => {
  const brain = createDefaultBotBrain('ONNX_RL', 'agent-onnx-ppo-v2');
  const klines = generateSampleKlines(35, 68000);
  const bids = [{ price: 69000, qty: 12.0 }, { price: 68990, qty: 8.0 }];
  const asks = [{ price: 69005, qty: 1.5 }, { price: 69010, qty: 1.0 }];

  const features = extractMarketFeatures({
    bids,
    asks,
    klines,
    sentimentScore: 0.65,
  });

  const decision = evaluateBotSignal(brain, features);
  assert.equal(decision.action, 'LONG');
  assert.ok(decision.compositeScore >= brain.confidenceThreshold);
  assert.ok(decision.slDistancePct >= 0.35 && decision.slDistancePct <= 3.8);
});

test('updateBotBrainOnline reinforces aligned weights after winning trade and normalizes to 1.0', () => {
  const brain = createDefaultBotBrain('ONNX_RL', 'agent-onnx-ppo-v2');
  const prevObiWeight = brain.weights.obiWeight;

  const { updatedBrain, reward, weightDelta } = updateBotBrainOnline({
    agentId: 'agent-onnx-ppo-v2',
    brain,
    entryFeatures: { obi: 0.75, momentum: 0.4, vwap: 0.1, sentiment: -0.2 },
    side: 'LONG',
    netPnlUsdt: 185.0,
    riskBudgetUsdt: 150.0,
    symbol: 'BTCUSDT',
  });

  assert.ok(reward > 1.0);
  assert.ok(updatedBrain.weights.obiWeight > prevObiWeight, 'Winning LONG with strong +OBI should boost obiWeight');
  assert.ok(weightDelta.obiWeight > 0);

  const sumWeights =
    updatedBrain.weights.obiWeight +
    updatedBrain.weights.momentumWeight +
    updatedBrain.weights.vwapWeight +
    updatedBrain.weights.sentimentWeight;
  assert.ok(Math.abs(sumWeights - 1.0) < 0.002, `Weights must sum to 1.0, got ${sumWeights}`);
});

test('runHistoricalKlineEpoch replays candles and updates epochsTrained and rewardHistory', () => {
  const brain = createDefaultBotBrain('LIGHTGBM', 'agent-lgbm-nightly');
  const klinesBySymbol = {
    BTCUSDT: generateSampleKlines(60, 68000),
    SOLUSDT: generateSampleKlines(60, 175),
  };

  const res = runHistoricalKlineEpoch({
    agentId: 'agent-lgbm-nightly',
    brain,
    klinesBySymbol,
    tpSlRatio: 1.8,
  });

  assert.equal(res.updatedBrain.epochsTrained, brain.epochsTrained + 1);
  assert.ok(res.simulatedTrades > 0, 'Should simulate trades across historical klines');
  assert.ok(res.newSha256.length === 64, 'Should generate valid SHA256 hash');
});

test('evaluateSymbolCooldownGuard enforces Freqtrade-style StoplossGuard and CooldownPeriod', () => {
  const now = 1700000000000;
  const map: Record<string, SymbolCooldownEntry> = {
    DOGEUSDT: {
      symbol: 'DOGEUSDT',
      untilTs: now + 600000, // 10 min active cooldown
      lastExitReason: 'SL_HIT',
      consecutiveSlCount: 2,
      lastClosedAt: now - 5000,
    },
  };

  const blocked = evaluateSymbolCooldownGuard(map, 'DOGEUSDT', now);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remainingSec, 600);
  assert.match(blocked.reason!, /StoplossGuard/);

  const expired = evaluateSymbolCooldownGuard(map, 'DOGEUSDT', now + 601000);
  assert.equal(expired.allowed, true);
  assert.equal(expired.remainingSec, 0);
});

test('computeAdaptiveMarketProfile derives institutional parameters per market regime', () => {
  const altSeason = computeAdaptiveMarketProfile({
    regime: 'ALT_SEASON_EXPANSION',
    avgAtrPct: 3.8,
    marketBreadthPct: 72,
    btcChange24hPct: 3.5,
  });
  assert.equal(altSeason.allowedSides, 'LONG_ONLY');
  assert.ok(altSeason.weightBiases.momentumWeight > altSeason.weightBiases.vwapWeight);
  assert.ok(altSeason.dynamicAtrMultiplier >= 1.4 && altSeason.dynamicAtrMultiplier <= 1.85);

  const dump = computeAdaptiveMarketProfile({
    regime: 'MARKET_WIDE_DUMP',
    avgAtrPct: 4.5,
    marketBreadthPct: 15,
    btcChange24hPct: -6.2,
  });
  assert.equal(dump.allowedSides, 'SHORT_ONLY');
  assert.ok(dump.dynamicConfidenceThreshold >= 0.24);

  const chop = computeAdaptiveMarketProfile({
    regime: 'RANGE_CHOP',
    avgAtrPct: 1.8,
    marketBreadthPct: 50,
    btcChange24hPct: 0.1,
  });
  assert.equal(chop.allowedSides, 'LONG_AND_SHORT');
  assert.ok(chop.weightBiases.vwapWeight >= 0.25);
});

test('adaptBotBrainToMarketRegime smoothly blends weights and keeps sum exactly 1.0', () => {
  const initialBrain = createDefaultBotBrain('ONNX_RL', 'test-agent');
  const marketStats = {
    regime: 'ALT_SEASON_EXPANSION' as const,
    avgAtrPct: 3.2,
    marketBreadthPct: 68,
    btcChange24hPct: 2.8,
  };

  const { adaptedBrain, profile, adjustments } = adaptBotBrainToMarketRegime(
    initialBrain,
    marketStats,
    'ONNX_RL'
  );

  const sumWeights =
    adaptedBrain.weights.obiWeight +
    adaptedBrain.weights.momentumWeight +
    adaptedBrain.weights.vwapWeight +
    adaptedBrain.weights.sentimentWeight;

  assert.ok(Math.abs(sumWeights - 1.0) < 0.001, `Adapted weights must sum to 1.0, got ${sumWeights}`);
  assert.ok(adaptedBrain.lastTrainedAt > 0);
  assert.ok(adaptedBrain.atrMultiplier >= 1.2 && adaptedBrain.atrMultiplier <= 2.2);
  assert.ok(adaptedBrain.confidenceThreshold >= 0.15 && adaptedBrain.confidenceThreshold <= 0.35);
  assert.ok(profile.regime === 'ALT_SEASON_EXPANSION');
  assert.ok(adjustments.regimeTitle.length > 0);
});

test('evaluateBotSignal blocks entry when L2 Orderbook (OBI) opposes momentum or price is overextended', () => {
  const brain = createDefaultBotBrain('TG_CHANNEL', 'agent-tg-crypto-alpha');

  // Case 1: Positive momentum & sentiment, but negative L2 orderbook (sellers dominating) -> MUST SKIP
  const opposingObiDecision = evaluateBotSignal(brain, {
    obi: -0.12,
    spreadBps: 1.5,
    rsi14: 58.0,
    emaTrendBps: 15.0,
    momentumSignal: 0.45,
    vwapDeviationPct: 0.35,
    vwapSignal: 0.42,
    atrPct: 0.85,
    sentimentSignal: 0.80,
  });
  assert.equal(opposingObiDecision.action, 'SKIP');

  // Case 2: Overextended above VWAP (+0.83% like UNIUSDT) and RSI 67 without extreme L2 absorption -> MUST SKIP
  const overextendedTopDecision = evaluateBotSignal(brain, {
    obi: 0.25,
    spreadBps: 1.2,
    rsi14: 67.4,
    emaTrendBps: 20.0,
    momentumSignal: 0.65,
    vwapDeviationPct: 0.83,
    vwapSignal: 0.30,
    atrPct: 0.85,
    sentimentSignal: 0.50,
  });
  assert.equal(overextendedTopDecision.action, 'SKIP');
  assert.match(overextendedTopDecision.reasonSummary, /RSI Exhaustion/);
});

test('[Freqtrade Port] checkFreqtradeMinimalRoi and evaluateFreqtradeShouldExit harvest time-decayed ROI and EXIT_SIGNAL reversals', () => {
  const now = 1794025000000;

  // 1. Live UNIUSDT scenario: entry 6.969, current 7.047 (+1.12% move), held 45 minutes -> hits 35m minimal_roi bucket (0.0072)!
  const uniExit = evaluateFreqtradeShouldExit({
    side: 'LONG',
    entryPrice: 6.969,
    currentPrice: 7.047,
    slPrice: 6.8889,
    openedAt: now - 45 * 60 * 1000,
    nowTs: now,
  });
  assert.equal(uniExit.shouldExit, true);
  assert.equal(uniExit.exitType, 'ROI');
  assert.match(uniExit.exitReasonTag, /minimal_roi_35m/);

  // 2. Live BCHUSDT scenario: SHORT entry 263.15, current 261.74 (+0.535% move, net +0.425%), held 140 minutes -> hits 120m minimal_roi bucket (0.0028)!
  const bchExit = evaluateFreqtradeShouldExit({
    side: 'SHORT',
    entryPrice: 263.15,
    currentPrice: 261.74,
    slPrice: 266.18,
    openedAt: now - 140 * 60 * 1000,
    nowTs: now,
  });
  assert.equal(bchExit.shouldExit, true);
  assert.equal(bchExit.exitType, 'ROI');
  assert.match(bchExit.exitReasonTag, /minimal_roi_120m/);

  // 3. EXIT_SIGNAL (`exit_profit_only`): trade held 8 minutes, in +0.55% net profit, but L2 OBI flips to -0.25 and RSI hits 69
  const signalExit = evaluateFreqtradeShouldExit({
    side: 'LONG',
    entryPrice: 100.0,
    currentPrice: 100.7,
    slPrice: 98.8,
    openedAt: now - 8 * 60 * 1000,
    nowTs: now,
    liveFeatures: { obi: -0.25, rsi14: 69.2, momentumSignal: -0.1 },
  });
  assert.equal(signalExit.shouldExit, true);
  assert.equal(signalExit.exitType, 'EXIT_SIGNAL');

  // 4. checkFreqtradeMinimalRoi unit check
  const roiAt20m = checkFreqtradeMinimalRoi(20, 0.011);
  assert.equal(roiAt20m.roiReached, true);
  assert.equal(roiAt20m.matchedBucketMinutes, 15);

  // 5. Tuned Trend-Grid ROI table harvests +2.3% at 120m cleanly
  const tunedGridRoi = evaluateFreqtradeShouldExit({
    side: 'LONG',
    entryPrice: 100.0,
    currentPrice: 102.5,
    slPrice: 100.2,
    isBreakEven: true,
    isTrailing: false,
    openedAt: now - 125 * 60 * 1000,
    nowTs: now,
    roiTable: { 0: 0.029, 120: 0.023, 240: 0.018, 480: 0.013, 720: 0.009 },
  });
  assert.equal(tunedGridRoi.shouldExit, true);
  assert.equal(tunedGridRoi.exitType, 'ROI');
});

test('[Freqtrade Port] evaluateLowProfitPairsProtection, applyFreqtradePairlistPipeline, and FreqAI DI_values work accurately', () => {
  const now = 1794025000000;
  const closedTrades = [
    { symbol: 'OPUSDT', netPnlUsdt: -0.16, closedAt: now - 20 * 60 * 1000 },
    { symbol: 'SOLUSDT', netPnlUsdt: 0.24, closedAt: now - 50 * 60 * 1000 },
  ];

  // LowProfitPairs locks OPUSDT because it lost -$0.16 20 minutes ago
  const opLock = evaluateLowProfitPairsProtection({
    symbol: 'OPUSDT',
    closedTrades,
    nowTs: now,
    lookbackMinutes: 360,
    stopDurationMinutes: 90,
  });
  assert.equal(opLock.allowed, false);
  assert.match(opLock.reason!, /LowProfitPairs/);

  // SOLUSDT is allowed (profitable)
  const solLock = evaluateLowProfitPairsProtection({
    symbol: 'SOLUSDT',
    closedTrades,
    nowTs: now,
  });
  assert.equal(solLock.allowed, true);

  // PerformanceFilter ranks SOLUSDT (profitable) first, BTCUSDT (0 trades) second, OPUSDT (losing) last
  const ranked = applyFreqtradePairlistPipeline({
    candidates: ['OPUSDT', 'BTCUSDT', 'SOLUSDT'],
    screenerMeta: [
      { symbol: 'OPUSDT', spreadBps: 1.5, atrPct: 2.1, priceChangePct: 3.0 },
      { symbol: 'BTCUSDT', spreadBps: 0.5, atrPct: 1.8, priceChangePct: 1.5 },
      { symbol: 'SOLUSDT', spreadBps: 1.0, atrPct: 2.4, priceChangePct: 2.2 },
    ],
    closedTrades,
  });
  assert.equal(ranked[0], 'SOLUSDT');
  assert.equal(ranked[1], 'BTCUSDT');
  assert.equal(ranked[2], 'OPUSDT');

  // FreqAI DissimilarityIndex detects extreme feature outlier
  const normalDi = calculateFreqaiDissimilarityIndex({
    obi: 0.28,
    spreadBps: 1.0,
    rsi14: 48,
    emaTrendBps: 12,
    momentumSignal: 0.32,
    vwapDeviationPct: -0.12,
    vwapSignal: -0.15,
    atrPct: 1.8,
    sentimentSignal: 0.25,
  });
  assert.equal(normalDi.doPredict, true);

  const outlierDi = calculateFreqaiDissimilarityIndex({
    obi: -0.85,
    spreadBps: 4.0,
    rsi14: 88,
    emaTrendBps: 45,
    momentumSignal: 0.9,
    vwapDeviationPct: 2.8,
    vwapSignal: 0.9,
    atrPct: 7.5,
    sentimentSignal: 0.1,
  });
  assert.equal(outlierDi.doPredict, false);
});

test('createDefaultBotBrain starts with zero fake experience and browser-safe SHA-256 matches FIPS 180-4', async () => {
  const cryptoNode = await import('node:crypto');
  const { sha256HexBrowserSafe } = await import('./bot-learning-math.ts');

  const brain = createDefaultBotBrain('ONNX_RL', 'agent-onnx-ppo-v2');
  assert.equal(brain.epochsTrained, 0);
  assert.equal(brain.onlineUpdatesCount, 0);
  assert.equal(brain.cumulativeReward, 0);
  assert.equal(brain.rewardHistory.length, 0);

  const samplePayload = 'agent-onnx-ppo-v2:0.4200:0.2800:0.1800:0.1200:step-1';
  const expectedNodeHex = cryptoNode.createHash('sha256').update(samplePayload).digest('hex');
  const actualBrowserSafeHex = sha256HexBrowserSafe(samplePayload);
  assert.equal(actualBrowserSafeHex, expectedNodeHex);
});

test('[Variant 3 · Trend-Grid @ne_investor] buildTrendGridPlan and evaluateTrendGridSafetyOrderFill buy pullbacks and improve entryVwap & TP', () => {
  assert.ok(TREND_GRID_CORE_SYMBOLS.includes('SOLUSDT'));
  assert.ok(TREND_GRID_CORE_SYMBOLS.includes('XRPUSDT'));
  assert.ok(TREND_GRID_CORE_SYMBOLS.includes('BTCUSDT'));

  // 1. Build a LONG Trend-Grid plan on SOLUSDT at $100.00 with totalPlannedQty = 1.0 SOL (qtyStep = 0.1, minQty = 0.1)
  const plan = buildTrendGridPlan({
    side: 'LONG',
    entryPrice: 100.0,
    totalPlannedQty: 1.0,
    atrPct: 1.4,
    qtyStep: 0.1,
    minQty: 0.1,
    priceDecimals: 2,
  });

  assert.equal(plan.recommendedLeverage, 4);
  assert.equal(plan.baseOrderQty, 0.4);
  assert.equal(plan.safetyOrders.length, 2);
  assert.equal(plan.safetyOrders[0].qty, 0.3);
  assert.equal(plan.safetyOrders[1].qty, 0.3);
  assert.ok(plan.safetyOrders[0].triggerPrice < 99.0);
  assert.ok(plan.safetyOrders[1].triggerPrice < plan.safetyOrders[0].triggerPrice);
  assert.ok(plan.catastrophicSlPrice < plan.safetyOrders[1].triggerPrice);
  assert.ok(plan.initialTpPrice >= 102.4, `Expected TP >= 102.4 (+9.6% ROE at 4x), got ${plan.initialTpPrice}`);
  assert.ok(plan.tpTargetPct >= 2.4 && plan.tpTargetPct <= 3.6);

  // 2. Simulate a -1.4% market-maker wick to $98.60 (which used to stop out 10x positions, but now triggers Safety Order #1!)
  const fill1 = evaluateTrendGridSafetyOrderFill({
    side: 'LONG',
    currentPrice: 98.6,
    currentQty: plan.baseOrderQty,
    currentEntryVwap: 100.0,
    safetyOrders: plan.safetyOrders,
    priceDecimals: 2,
    qtyDecimals: 1,
    tpTargetPct: plan.tpTargetPct,
  });

  assert.equal(fill1.triggered, true);
  assert.equal(fill1.filledStepIndex, 1);
  assert.equal(fill1.newQty, 0.7);
  // New VWAP must be improved below $100.00 ((0.4*100 + 0.3*98.6)/0.7 = $99.40)
  assert.equal(fill1.newEntryVwap, 99.4);
  // New TP price must automatically shift lower than initialTpPrice so the bounce unloads earlier in profit!
  assert.ok(fill1.newTpPrice < plan.initialTpPrice);

  // 3. Verify evaluateBotSignal triggers TREND_GRID_PULLBACK on a SOL dip when @ne_investor channel is bullish
  const brain = createDefaultBotBrain('TG_CHANNEL', 'agent-tg-crypto-alpha');
  const pullbackSignal = evaluateBotSignal(brain, {
    obi: -0.03, // Slight sell pressure on the dip
    spreadBps: 1.0,
    rsi14: 44.5, // Healthy dip RSI
    emaTrendBps: -2.0,
    momentumSignal: -0.05,
    vwapDeviationPct: -0.22, // Pulled back below VWAP
    vwapSignal: 0.25,
    atrPct: 1.4,
    sentimentSignal: 0.75, // Strong @ne_investor LONG signal
  });
  assert.equal(pullbackSignal.action, 'LONG');
  assert.match(pullbackSignal.reasonSummary, /TREND_GRID_PULLBACK/);
});

test('computeEffectiveGridRiskStopPct caps full-grid SO1+SO2 worst-case SL loss strictly near 2% risk budget ($2 on $100)', async () => {
  const { calculateRiskFirewallOrderSize } = await import('./engine-math.ts');
  const { DEFAULT_OKX_SWAP_INSTRUMENTS, buildOkxInstrumentRules } = await import('./okx-exchange.ts');
  const entryPrice = 100.0;
  const riskMeta = computeEffectiveGridRiskStopPct(1.25);
  const inst = buildOkxInstrumentRules(DEFAULT_OKX_SWAP_INSTRUMENTS.SOLUSDT, entryPrice);
  const slForSizing = entryPrice * (1 + riskMeta.effectiveWorstCaseStopPct / 100);
  const sizeCalc = calculateRiskFirewallOrderSize({
    capital: 100,
    entryPrice,
    stopLossPrice: slForSizing,
    side: 'SHORT',
    requestedLeverage: 4,
    instrument: inst,
    riskPctLimit: 0.02,
  });
  assert.equal(sizeCalc.allowed, true);

  const plan = buildTrendGridPlan({
    side: 'SHORT',
    entryPrice,
    totalPlannedQty: sizeCalc.qty,
    atrPct: 1.25,
    qtyStep: inst.qtyStep,
    minQty: inst.minQty,
    priceDecimals: 2,
  });

  // Simulate worst-case: Base + SO1 + SO2 all fill, then catastrophicSL triggers
  const so1 = plan.safetyOrders[0];
  const so2 = plan.safetyOrders[1];
  const totalQty = plan.baseOrderQty + so1.qty + so2.qty;
  const avgEntry =
    (plan.baseOrderQty * entryPrice + so1.qty * so1.triggerPrice + so2.qty * so2.triggerPrice) / totalQty;
  const grossLoss = (plan.catastrophicSlPrice - avgEntry) * totalQty;
  const fees = (avgEntry + plan.catastrophicSlPrice) * totalQty * 0.0005;
  const totalNetLoss = grossLoss + fees;

  assert.ok(
    totalNetLoss <= 2.15,
    `Full-grid SL loss ($${totalNetLoss.toFixed(2)}) must stay bounded near $2.00 risk budget, never $4.20`
  );
  assert.ok(
    plan.catastrophicSlPct >= 2.15 && plan.catastrophicSlPct <= 2.70,
    `Hard SL (${plan.catastrophicSlPct}%) must stay <= 2.70% (<= -10.8% ROE at 4x), never -15%..-19% ROE`
  );
  assert.equal(TREND_GRID_CORE_SYMBOLS.includes('XAUUSDT'), true);
  assert.equal(TREND_GRID_CORE_SYMBOLS.includes('ETHUSDT' as any), false);

  // Guard blocks LONG DCA when BTC is dumping and blocks SHORT DCA when BTC is squeezing
  const blockLongDca = evaluateGridDcaMarketGuard({
    side: 'LONG',
    btcEmaTrendBps: -4.2,
    btcVwapDevPct: -0.45,
  });
  assert.equal(blockLongDca.allowed, false);

  const allowLongDca = evaluateGridDcaMarketGuard({
    side: 'LONG',
    btcEmaTrendBps: 1.5,
    btcVwapDevPct: -0.10,
  });
  assert.equal(allowLongDca.allowed, true);

  const blockShortDca = evaluateGridDcaMarketGuard({
    side: 'SHORT',
    btcEmaTrendBps: 3.2,
    btcVwapDevPct: 0.35,
  });
  assert.equal(blockShortDca.allowed, false);
});

test('Single-shot (DCA=OFF) SL sizing aligns 1:1 with real OKX Stop-Loss and enforces >= 1.8x Risk/Reward on $300 capital', async () => {
  const { calculateRiskFirewallOrderSize } = await import('./engine-math.ts');
  const { DEFAULT_OKX_SWAP_INSTRUMENTS, buildOkxInstrumentRules } = await import('./okx-exchange.ts');
  const entryPrice = 100.0;
  const riskMeta = computeEffectiveGridRiskStopPct(1.25, false);

  assert.equal(riskMeta.catastrophicSlPct, riskMeta.effectiveWorstCaseStopPct);
  assert.ok(riskMeta.catastrophicSlPct >= 1.25 && riskMeta.catastrophicSlPct <= 1.65);
  assert.ok(riskMeta.tpTargetPct / riskMeta.catastrophicSlPct >= 1.8);

  const inst = buildOkxInstrumentRules(DEFAULT_OKX_SWAP_INSTRUMENTS.SOLUSDT, entryPrice);
  const slForSizing = entryPrice * (1 + riskMeta.effectiveWorstCaseStopPct / 100);
  const sizeCalc = calculateRiskFirewallOrderSize({
    capital: 300,
    entryPrice,
    stopLossPrice: slForSizing,
    side: 'SHORT',
    requestedLeverage: 4,
    instrument: inst,
    riskPctLimit: 0.012, // 1.2% = $3.60 max risk
  });
  assert.equal(sizeCalc.allowed, true);

  const plan = buildTrendGridPlan({
    side: 'SHORT',
    entryPrice,
    totalPlannedQty: sizeCalc.qty,
    atrPct: 1.25,
    qtyStep: inst.qtyStep,
    minQty: inst.minQty,
    priceDecimals: 2,
    dcaEnabled: false,
  });
  assert.equal(plan.safetyOrders.length, 0);
  assert.equal(plan.catastrophicSlPct, riskMeta.catastrophicSlPct);

  const grossSlLoss = (plan.catastrophicSlPrice - entryPrice) * plan.baseOrderQty;
  const feesSl = (entryPrice + plan.catastrophicSlPrice) * plan.baseOrderQty * 0.0005;
  const netSlLoss = grossSlLoss + feesSl;
  assert.ok(netSlLoss <= 3.75, `Single-shot SL loss ($${netSlLoss.toFixed(2)}) must stay bounded near $3.60`);

  const grossTpWin = (entryPrice - plan.initialTpPrice) * plan.baseOrderQty;
  const feesTp = (entryPrice + plan.initialTpPrice) * plan.baseOrderQty * 0.0005;
  const netTpWin = grossTpWin - feesTp;
  assert.ok(netTpWin >= netSlLoss * 1.7, `Net TP ($${netTpWin.toFixed(2)}) must be >= 1.7x Net SL ($${netSlLoss.toFixed(2)})`);
});

test('resolveDynamicVolatilityLimitPct adapts cleanly to high-volatility flushes without blocking majors', () => {
  assert.equal(resolveDynamicVolatilityLimitPct({ currentMarketRegime: 'Боковик', isNightSession: false }), 10.0);
  assert.equal(
    resolveDynamicVolatilityLimitPct({ currentMarketRegime: '📉 Общерыночный сброс (Market-Wide Flush)', isNightSession: false }),
    14.0
  );
  assert.equal(
    resolveDynamicVolatilityLimitPct({ currentMarketRegime: '📉 Общерыночный сброс (Market-Wide Flush)', isNightSession: true }),
    10.5
  );
});

test('selectNextActingBot gives priority to least-loaded bots and rotates round-robin when balanced', () => {
  const bots = [
    { agentId: 'agent-tg-crypto-alpha', sharpeRatio: 1.86, brain: { cumulativeReward: 5.5 } },
    { agentId: 'agent-onnx-ppo-v2', sharpeRatio: 1.69, brain: { cumulativeReward: 2.6 } },
    { agentId: 'agent-lgbm-nightly', sharpeRatio: 1.6, brain: { cumulativeReward: 0 } },
  ];

  // Alpha already holds XAUUSDT -> Delta-L2 and Momentum go first
  const turn1 = selectNextActingBot({
    activeBots: bots,
    activePositions: [{ botId: 'agent-tg-crypto-alpha' }],
    cursor: 0,
  });
  assert.equal(turn1.bot.agentId, 'agent-onnx-ppo-v2');

  const turn2 = selectNextActingBot({
    activeBots: bots,
    activePositions: [{ botId: 'agent-tg-crypto-alpha' }],
    cursor: turn1.nextCursor,
  });
  assert.equal(turn2.bot.agentId, 'agent-lgbm-nightly');

  // When all bots hold 0 positions, cursor alternates across all 3 bots
  const p0 = selectNextActingBot({ activeBots: bots, activePositions: [], cursor: 0 });
  const p1 = selectNextActingBot({ activeBots: bots, activePositions: [], cursor: p0.nextCursor });
  const p2 = selectNextActingBot({ activeBots: bots, activePositions: [], cursor: p1.nextCursor });
  assert.deepEqual(
    [p0.bot.agentId, p1.bot.agentId, p2.bot.agentId],
    ['agent-tg-crypto-alpha', 'agent-onnx-ppo-v2', 'agent-lgbm-nightly']
  );
});

test('isRealTelegramChatId blocks placeholder/fake chat IDs like 123456789 while allowing real IDs', () => {
  assert.equal(isRealTelegramChatId('123456789'), false);
  assert.equal(isRealTelegramChatId('987654321'), false);
  assert.equal(isRealTelegramChatId('000000000'), false);
  assert.equal(isRealTelegramChatId('111111111'), false);
  assert.equal(isRealTelegramChatId('668067356'), true);
  assert.equal(isRealTelegramChatId('-1001987654321'), true);
  assert.equal(isRealTelegramChatId('@ivan_i_m'), true);
});

test('[Option 1] computeFeedItemFreshnessWeight decays older Telegram signals cleanly to zero after 12 hours', () => {
  const now = 1795345000000;
  assert.equal(computeFeedItemFreshnessWeight(now - 2 * 3_600_000, now), 1.0);
  assert.equal(computeFeedItemFreshnessWeight(now - 4 * 3_600_000, now), 1.0);
  assert.equal(computeFeedItemFreshnessWeight(now - 8 * 3_600_000, now), 0.5);
  assert.equal(computeFeedItemFreshnessWeight(now - 12 * 3_600_000, now), 0);
  assert.equal(computeFeedItemFreshnessWeight(now - 137 * 3_600_000, now), 0);
});

test('[Option 1] resolveDynamicCryptoUniverse expands Top-35 liquid crypto coins while blocking US stock/ETF synthetics', () => {
  const core = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XAUUSDT'];
  const { universe, dynamicAdded } = resolveDynamicCryptoUniverse({
    baseAllowedSymbols: ['BTCUSDT', 'SOLUSDT', 'SPCXUSDT', 'CLUSDT'],
    coreWhitelist: [...core, 'SKHYUSDT'],
    goldAllowed: true,
    isDynamicScanEnabled: true,
    maxDynamicExtras: 15,
    screenerSymbols: [
      { symbol: 'ZECUSDT', turnover24h: 293_000_000, spreadBps: 0.2 },
      { symbol: 'SOXLUSDT', turnover24h: 207_000_000, spreadBps: 2.9 },
      { symbol: 'SNDKUSDT', turnover24h: 150_000_000, spreadBps: 1.2 },
      { symbol: 'NVDAUSDT', turnover24h: 400_000_000, spreadBps: 0.5 },
      { symbol: 'NVDAXUSDT', turnover24h: 220_000_000, spreadBps: 0.7 },
      { symbol: 'SPCXUSDT', turnover24h: 250_000_000, spreadBps: 0.6 },
      { symbol: 'SKHYUSDT', turnover24h: 240_000_000, spreadBps: 0.8 },
      { symbol: 'CLUSDT', turnover24h: 310_000_000, spreadBps: 0.5 },
      { symbol: 'USOILUSDT', turnover24h: 280_000_000, spreadBps: 0.6 },
      { symbol: 'ANTHROPICUSDT', turnover24h: 180_000_000, spreadBps: 0.8 },
      { symbol: 'MUUSDT', turnover24h: 160_000_000, spreadBps: 0.9 },
      { symbol: 'OPENAIUSDT', turnover24h: 190_000_000, spreadBps: 0.7 },
      { symbol: 'HYPEUSDT', turnover24h: 185_000_000, spreadBps: 0.3 },
      { symbol: 'PEPEUSDT', turnover24h: 140_000_000, spreadBps: 0.4 },
      { symbol: 'LOWVOLUSDT', turnover24h: 25_000_000, spreadBps: 1.0 },
      { symbol: 'WIDESPREADUSDT', turnover24h: 110_000_000, spreadBps: 6.5 },
      { symbol: 'USDCUSDT', turnover24h: 900_000_000, spreadBps: 0.1 },
    ],
  });

  assert.deepEqual(dynamicAdded, ['ZECUSDT', 'HYPEUSDT', 'PEPEUSDT']);
  assert.ok(universe.includes('ZECUSDT'));
  assert.ok(universe.includes('HYPEUSDT'));
  assert.ok(universe.includes('PEPEUSDT'));
  assert.ok(!universe.includes('SOXLUSDT'));
  assert.ok(!universe.includes('SNDKUSDT'));
  assert.ok(!universe.includes('NVDAUSDT'));
  assert.ok(!universe.includes('NVDAXUSDT'));
  assert.ok(!universe.includes('SPCXUSDT'));
  assert.ok(!universe.includes('SKHYUSDT'));
  assert.ok(!universe.includes('CLUSDT'));
  assert.ok(!universe.includes('USOILUSDT'));
  assert.ok(!universe.includes('ANTHROPICUSDT'));
  assert.ok(!universe.includes('MUUSDT'));
  assert.ok(!universe.includes('OPENAIUSDT'));
  assert.ok(!universe.includes('LOWVOLUSDT'));
  assert.ok(!universe.includes('WIDESPREADUSDT'));
  assert.ok(!universe.includes('USDCUSDT'));
});

test('[Option 1] evaluateBotSignal unlocks trend breakouts up to RSI 74 / VWAP +1.95% in BULL_EXPANSION while keeping exhaustion block', () => {
  const brain = createDefaultBotBrain('LGBM_QUANT', 'strat-bull-breakout-pro');
  const rallyFeatures = {
    obi: 0.26,
    spreadBps: 1.2,
    rsi14: 71.5,
    emaTrendBps: 22.0,
    momentumSignal: 0.62,
    vwapDeviationPct: 1.50,
    vwapSignal: 0.42,
    atrPct: 1.15,
    sentimentSignal: 0.0, // stale 137h TG veto decayed to 0
  };

  // Without trend context (strict default): still blocked
  const strictRes = evaluateBotSignal(brain, rallyFeatures);
  assert.equal(strictRes.action, 'SKIP');

  // With trend breakout context (Option 1): enters LONG cleanly
  const trendRes = evaluateBotSignal(brain, rallyFeatures, {
    primaryEvent: 'BULL_EXPANSION',
    strategyId: 'strat-bull-breakout-pro',
  });
  assert.equal(trendRes.action, 'LONG');

  // Extreme blow-off top (RSI 78, VWAP +2.4%) is STILL blocked even in trend mode
  const blowoffRes = evaluateBotSignal(
    brain,
    { ...rallyFeatures, rsi14: 78.0, vwapDeviationPct: 2.40 },
    { primaryEvent: 'BULL_EXPANSION', strategyId: 'strat-bull-breakout-pro' }
  );
  assert.equal(blowoffRes.action, 'SKIP');
  assert.match(blowoffRes.reasonSummary, /RSI Exhaustion/);
});

test('MARKET_FLUSH_SHORT allows healthy-RSI trend continuation & neutral-OBI momentum entries, and online RL caps threshold <= 0.30', () => {
  const brain = createDefaultBotBrain('ONNX_RL', 'agent-onnx-ppo-v2');
  brain.confidenceThreshold = 0.29;

  // 1. Live PIEVERSEUSDT case: RSI=42.1 (nowhere near oversold 26), VWAP=-2.08% in MARKET_FLUSH_SHORT -> must enter SHORT
  const pieverseShort = evaluateBotSignal(
    brain,
    {
      obi: -0.18,
      spreadBps: 2.1,
      rsi14: 42.1,
      emaTrendBps: -48.0,
      momentumSignal: -0.58,
      vwapDeviationPct: -2.08,
      vwapSignal: -0.45,
      atrPct: 1.05,
      sentimentSignal: -0.42,
    },
    { primaryEvent: 'MARKET_FLUSH_SHORT', strategyId: 'strat-crowd-contrarian' }
  );
  assert.equal(pieverseShort.action, 'SHORT');

  // 2. Neutral L2 OBI (-0.004) but decisive bearish EMA (-75 bps) + strong momentum (-0.52) -> MOMENTUM_TREND SHORT
  const neutralObiShort = evaluateBotSignal(
    brain,
    {
      obi: -0.004,
      spreadBps: 1.5,
      rsi14: 38.0,
      emaTrendBps: -75.5,
      momentumSignal: -0.52,
      vwapDeviationPct: -1.4,
      vwapSignal: -0.35,
      atrPct: 0.85,
      sentimentSignal: -0.45,
    },
    { primaryEvent: 'MARKET_FLUSH_SHORT', strategyId: 'agent-onnx-ppo-v2' }
  );
  assert.equal(neutralObiShort.action, 'SHORT');
  assert.match(neutralObiShort.reasonSummary, /MOMENTUM_TREND/);

  // 3. Repeated losses via updateBotBrainOnline must cap confidenceThreshold at <= 0.30
  let curBrain = { ...brain, confidenceThreshold: 0.295 };
  for (let i = 0; i < 6; i++) {
    const res = updateBotBrainOnline({
      agentId: 'agent-onnx-ppo-v2',
      brain: curBrain,
      entryFeatures: { obi: -0.2, momentum: -0.5, vwap: -0.4, sentiment: -0.3 },
      netPnlUsdt: -1.8,
      riskBudgetUsdt: 3.6,
      symbol: 'SOLUSDT',
      side: 'SHORT',
    });
    curBrain = res.updatedBrain;
  }
  assert.ok(curBrain.confidenceThreshold <= 0.30);
});

test('Live R:R calibration holds +0.45%..+1.0% winners past noise and synthetic stocks/commodities are rejected', () => {
  const now = 1795400000000;
  const holdAtHalfPct = evaluateFreqtradeShouldExit({
    side: 'LONG',
    entryPrice: 100.0,
    currentPrice: 100.6, // +0.60% gross / ~+0.50% net
    slPrice: 98.55,
    openedAt: now - 30 * 60 * 1000,
    nowTs: now,
    liveFeatures: { obi: -0.25, rsi14: 69.0, momentumSignal: -0.1 },
    minExitSignalNetProfitRatio: 0.0145,
    rsiExitThresholdLong: 73,
    rsiExitThresholdShort: 27,
    roiTable: { 0: 0.032, 180: 0.026, 360: 0.021, 720: 0.016, 1080: 0.012 },
  });
  assert.equal(holdAtHalfPct.shouldExit, false);

  const exitAtPeakExhaustion = evaluateFreqtradeShouldExit({
    side: 'LONG',
    entryPrice: 100.0,
    currentPrice: 101.7, // +1.70% gross / +1.60% net >= 1.45%
    slPrice: 100.22,
    openedAt: now - 90 * 60 * 1000,
    nowTs: now,
    liveFeatures: { obi: -0.22, rsi14: 74.5, momentumSignal: -0.15 },
    minExitSignalNetProfitRatio: 0.0145,
    rsiExitThresholdLong: 73,
    rsiExitThresholdShort: 27,
    roiTable: { 0: 0.032, 180: 0.026, 360: 0.021, 720: 0.016, 1080: 0.012 },
  });
  assert.equal(exitAtPeakExhaustion.shouldExit, true);
  assert.equal(exitAtPeakExhaustion.exitType, 'EXIT_SIGNAL');

  assert.equal(isEligibleDynamicCryptoSymbol('BTCUSDT', true), true);
  assert.equal(isEligibleDynamicCryptoSymbol('ETHUSDT', true), true);
  assert.equal(isEligibleDynamicCryptoSymbol('XAUUSDT', true), true);
  assert.equal(isEligibleDynamicCryptoSymbol('SKHYNIXUSDT', true), false);
  assert.equal(isEligibleDynamicCryptoSymbol('UNITREEUSDT', true), false);
  assert.equal(isEligibleDynamicCryptoSymbol('H100USDT', true), false);
  assert.equal(isEligibleDynamicCryptoSymbol('XAGUSDT', true), false);
  assert.equal(isEligibleDynamicCryptoSymbol('ANDURILUSDT', true), false);
});


test('per-bot re-entry cooldown blocks only the same bot+symbol until it expires', () => {
  const map: Record<string, number> = {};
  const now = 1_000_000;
  recordBotReentryCooldown(map, 'agent-a', 'BTCUSDT', now, 45 * 60_000);
  const blocked = evaluateBotReentryCooldownGuard(map, 'agent-a', 'BTCUSDT', now + 10 * 60_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.remainingSec > 0);
  // other bot / other symbol unaffected
  assert.equal(evaluateBotReentryCooldownGuard(map, 'agent-b', 'BTCUSDT', now + 10 * 60_000).allowed, true);
  assert.equal(evaluateBotReentryCooldownGuard(map, 'agent-a', 'ETHUSDT', now + 10 * 60_000).allowed, true);
  // expired
  assert.equal(evaluateBotReentryCooldownGuard(map, 'agent-a', 'BTCUSDT', now + 46 * 60_000).allowed, true);
  // zero cooldown records nothing
  recordBotReentryCooldown(map, 'agent-c', 'SOLUSDT', now, 0);
  assert.equal(evaluateBotReentryCooldownGuard(map, 'agent-c', 'SOLUSDT', now).allowed, true);
});
