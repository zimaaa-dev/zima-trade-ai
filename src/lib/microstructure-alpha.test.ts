import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDynamicOfiAndVamp,
  computeVpinToxicity,
  evaluateOiCvdRegime,
  evaluateLiquidationCascadeSignal,
  classifyQuantMarketRegime,
  evaluateMetaLabelQualityGate,
  computeBetaRelativeStrength,
  buildPostOnlyMakerPlan,
} from './microstructure-alpha.ts';

test('computeDynamicOfiAndVamp detects bid lifting and computes VAMP bias', () => {
  const prevBook = {
    bids: [
      { price: 100.0, qty: 10 },
      { price: 99.9, qty: 20 },
      { price: 99.8, qty: 30 },
    ],
    asks: [
      { price: 100.2, qty: 25 },
      { price: 100.3, qty: 25 },
      { price: 100.4, qty: 25 },
    ],
  };
  const currBook = {
    bids: [
      { price: 100.1, qty: 45 },
      { price: 100.0, qty: 35 },
      { price: 99.9, qty: 30 },
    ],
    asks: [
      { price: 100.2, qty: 8 },
      { price: 100.3, qty: 15 },
      { price: 100.4, qty: 20 },
    ],
  };

  const res = computeDynamicOfiAndVamp({ prevBook, currBook, levels: 3 });
  assert.ok(res.ofiNormalized > 0.35, `Expected positive OFI on bid lift + ask depletion, got ${res.ofiNormalized}`);
  assert.ok(res.vampPrice > 100.15, `Expected VAMP shifted toward ask due to heavy bid qty, got ${res.vampPrice}`);
  assert.ok(res.vampBiasBps > 0);
});

test('computeVpinToxicity flags toxic directional sweep when volume imbalance surges', () => {
  const toxicBars = Array.from({ length: 12 }, (_, idx) => ({
    timestamp: 1000 + idx * 60000,
    open: 100 - idx * 0.5,
    high: 100.05 - idx * 0.5,
    low: 99.1 - idx * 0.5,
    close: 99.15 - idx * 0.5,
    volume: 1000,
    turnover: 100000,
  }));
  const toxic = computeVpinToxicity({ klines: toxicBars, takerBuyRatio: 0.14 });
  assert.ok(toxic.vpin >= 0.72);
  assert.equal(toxic.isToxicFlow, true);
  assert.equal(toxic.toxicDirection, 'SELL');

  const balancedBars = Array.from({ length: 12 }, (_, idx) => ({
    timestamp: 1000 + idx * 60000,
    open: 100,
    high: 101,
    low: 99,
    close: 100.05,
    volume: 500,
    turnover: 50000,
  }));
  const calm = computeVpinToxicity({ klines: balancedBars, takerBuyRatio: 0.51 });
  assert.equal(calm.isToxicFlow, false);
  assert.equal(calm.toxicDirection, 'NEUTRAL');
});

test('evaluateOiCvdRegime blocks short-squeeze chasing and detects bullish CVD absorption', () => {
  const squeezeTrap = evaluateOiCvdRegime({
    side: 'LONG',
    priceChangePct: 0.65,
    oiChangePct: -0.75,
    takerBuyRatio: 0.48,
  });
  assert.equal(squeezeTrap.quadrant, 'SHORT_SQUEEZE_TRAP');
  assert.equal(squeezeTrap.allowed, false);

  const absorption = evaluateOiCvdRegime({
    side: 'LONG',
    priceChangePct: -0.45,
    oiChangePct: -0.5,
    takerBuyRatio: 0.58,
    cvdDeltaPct: 0.14,
  });
  assert.equal(absorption.quadrant, 'LONG_CAPITULATION_BOTTOM');
  assert.equal(absorption.cvdDivergence, 'BULLISH_ABSORPTION');
  assert.equal(absorption.allowed, true);
  assert.ok(absorption.scoreBoost > 0);
});

test('evaluateLiquidationCascadeSignal identifies exhausted flush rebounds', () => {
  const rebound = evaluateLiquidationCascadeSignal({
    liqLongUsd15m: 420_000,
    liqShortUsd15m: 40_000,
    recentPeakLiqUsd: 500_000,
    priceChange15mPct: -0.95,
    ofiNormalized: 0.24,
    takerBuyRatio: 0.54,
  });
  assert.equal(rebound.action, 'LONG');
  assert.ok(rebound.confidence >= 0.6);

  const quiet = evaluateLiquidationCascadeSignal({
    liqLongUsd15m: 25_000,
    liqShortUsd15m: 20_000,
    recentPeakLiqUsd: 30_000,
    priceChange15mPct: -0.1,
    ofiNormalized: 0.05,
  });
  assert.equal(quiet.action, 'SKIP');
});

test('classifyQuantMarketRegime and evaluateMetaLabelQualityGate filter weak chop trades while passing strong alignment', () => {
  const chop = classifyQuantMarketRegime({
    avgAtrPct: 1.8,
    btcEmaTrendBps: 1.2,
    avgSpreadBps: 2.5,
    vpin: 0.42,
    marketBreadthPct: 51,
  });
  assert.equal(chop.regime, 'CHOP_SIDEWAYS');

  const weakChopBreakout = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.215,
    confidenceThreshold: 0.21,
    spreadBps: 9.5,
    targetTpPct: 2.4,
    atrPct: 0.4,
    mtfAlignmentScore: -0.25,
    oiQuadrant: 'SHORT_SQUEEZE_TRAP',
    vpin: 0.65,
    ofiNormalized: -0.3,
    quantRegime: 'CHOP_SIDEWAYS',
    strategyFamily: 'Momentum Breakout',
  });
  assert.equal(weakChopBreakout.passed, false);

  const strongAligned = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.38,
    confidenceThreshold: 0.2,
    spreadBps: 1.8,
    targetTpPct: 2.8,
    atrPct: 1.9,
    mtfAlignmentScore: 0.65,
    oiQuadrant: 'TRUE_BULL_BUILD',
    cvdDivergence: 'BULLISH_ABSORPTION',
    vpin: 0.48,
    ofiNormalized: 0.28,
    quantRegime: 'QUIET_TREND',
    strategyFamily: 'L2 Orderflow',
  });
  assert.equal(strongAligned.passed, true);
  assert.ok(strongAligned.metaProbability >= 0.65);

  // Neutral/borderline setup without flow confirmation must be rejected (never pass at ~50.5%)
  const borderlineNoise = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.28,
    confidenceThreshold: 0.27,
    spreadBps: 2.0,
    targetTpPct: 2.8,
    atrPct: 1.4,
    mtfAlignmentScore: 0.0,
    oiQuadrant: 'NEUTRAL',
    vpin: 0.45,
    ofiNormalized: 0.02,
    quantRegime: 'QUIET_TREND',
    strategyFamily: 'L2 Orderflow',
  });
  assert.equal(borderlineNoise.passed, false);

  // Even a seemingly positive momentum breakout must be blocked in CHOP_SIDEWAYS without TG alpha
  const chopMomentumBlocked = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.36,
    confidenceThreshold: 0.27,
    spreadBps: 1.5,
    targetTpPct: 2.9,
    atrPct: 1.6,
    mtfAlignmentScore: 0.4,
    oiQuadrant: 'TRUE_BULL_BUILD',
    vpin: 0.42,
    ofiNormalized: 0.25,
    quantRegime: 'CHOP_SIDEWAYS',
    strategyFamily: 'Momentum Breakout',
  });
  assert.equal(chopMomentumBlocked.passed, false);
  assert.match(chopMomentumBlocked.reason || '', /Chop Guard/);

  // Mean Reversion / L2 Orderflow with real flow confirmation passes CHOP_SIDEWAYS at 0.57 threshold
  const chopMeanRevAligned = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.31,
    confidenceThreshold: 0.27,
    spreadBps: 1.5,
    targetTpPct: 2.6,
    atrPct: 1.4,
    mtfAlignmentScore: 0.2,
    oiQuadrant: 'TRUE_BULL_BUILD',
    vpin: 0.44,
    ofiNormalized: 0.22,
    quantRegime: 'CHOP_SIDEWAYS',
    strategyFamily: 'Mean Reversion',
  });
  assert.equal(chopMeanRevAligned.thresholdUsed, 0.57);
  assert.equal(chopMeanRevAligned.passed, true);
});

test('computeBetaRelativeStrength and buildPostOnlyMakerPlan calculate residual alpha and passive maker prices', () => {
  const btcBars = Array.from({ length: 16 }, (_, i) => ({
    timestamp: i * 900000,
    open: 60000,
    high: 60200,
    low: 59800,
    close: 60000 * Math.pow(1.001, i),
    volume: 100,
    turnover: 6000000,
  }));
  const leaderBars = Array.from({ length: 16 }, (_, i) => ({
    timestamp: i * 900000,
    open: 100,
    high: 102,
    low: 99,
    close: 100 * Math.pow(i >= 12 ? 1.008 : 1.0015, i),
    volume: 100,
    turnover: 10000,
  }));
  const rel = computeBetaRelativeStrength({ symbolBars: leaderBars, btcBars });
  assert.ok(rel.beta >= 0.3 && rel.beta <= 2.4);
  assert.ok(rel.residualAlphaBps > 0);

  const makerPlan = buildPostOnlyMakerPlan({
    side: 'LONG',
    bestBid: 100.0,
    bestAsk: 100.04,
    tickSize: 0.01,
    spreadBps: 4.0,
    isUrgentImpulse: false,
  });
  assert.equal(makerPlan.executionMode, 'POST_ONLY_MAKER');
  assert.equal(makerPlan.limitPrice, 100.0);
  assert.equal(makerPlan.maxWaitMs, 3500);

  const urgentPlan = buildPostOnlyMakerPlan({
    side: 'LONG',
    bestBid: 100.0,
    bestAsk: 100.04,
    tickSize: 0.01,
    spreadBps: 4.0,
    isUrgentImpulse: true,
  });
  assert.equal(urgentPlan.executionMode, 'MARKET');

  const smoothQuietTrend = evaluateMetaLabelQualityGate({
    side: 'LONG',
    compositeScore: 0.34,
    confidenceThreshold: 0.27,
    spreadBps: 1.5,
    targetTpPct: 2.75,
    atrPct: 1.6,
    mtfAlignmentScore: 0.55,
    oiQuadrant: 'NEUTRAL',
    vpin: 0.44,
    ofiNormalized: 0.08,
    quantRegime: 'QUIET_TREND',
    strategyFamily: 'Momentum Breakout',
  });
  assert.equal(smoothQuietTrend.passed, true);
});

