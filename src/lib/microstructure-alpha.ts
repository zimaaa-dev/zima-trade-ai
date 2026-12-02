import type { OrderbookLevel } from './engine-math.ts';
import type { KlineBar } from './bot-learning-math.ts';

export type OiPriceQuadrant =
  | 'TRUE_BULL_BUILD'
  | 'SHORT_SQUEEZE_TRAP'
  | 'AGGRESSIVE_SHORT_BUILD'
  | 'LONG_CAPITULATION_BOTTOM'
  | 'NEUTRAL';

export type CvdDivergenceType = 'BULLISH_ABSORPTION' | 'BEARISH_DISTRIBUTION' | 'NONE';

export type QuantMarketRegimeState = 'QUIET_TREND' | 'CHOP_SIDEWAYS' | 'LIQUIDATION_CHAOS';

export interface DynamicOfiResult {
  ofiNormalized: number; // [-1 .. +1]
  vampPrice: number;
  vampBiasBps: number;
  staticWeightedObi: number;
}

/**
 * Computes dynamic multi-level Order Flow Imbalance (OFI) across consecutive L2 snapshots
 * and Volume-Adjusted Micro-Price (VAMP) to filter spoof walls and detect real lifting/hitting.
 */
export function computeDynamicOfiAndVamp(params: {
  prevBook?: { bids: OrderbookLevel[]; asks: OrderbookLevel[] } | null;
  currBook: { bids: OrderbookLevel[]; asks: OrderbookLevel[] };
  levels?: number;
}): DynamicOfiResult {
  const { prevBook, currBook, levels = 5 } = params;
  const bids = (currBook?.bids || []).slice(0, levels);
  const asks = (currBook?.asks || []).slice(0, levels);

  const bestBid = bids[0]?.price || 0;
  const bestAsk = asks[0]?.price || 0;
  const bestBidQty = bids[0]?.qty || 0;
  const bestAskQty = asks[0]?.qty || 0;

  if (bestBid <= 0 || bestAsk <= 0) {
    return { ofiNormalized: 0, vampPrice: bestBid || bestAsk || 0, vampBiasBps: 0, staticWeightedObi: 0 };
  }

  const mid = (bestBid + bestAsk) / 2;
  // Volume-Adjusted Micro-Price across top 3 levels weighted exponentially
  let vampNum = 0;
  let vampDen = 0;
  let weightedBidSum = 0;
  let weightedAskSum = 0;
  const depthCount = Math.min(levels, bids.length, asks.length);

  for (let i = 0; i < depthCount; i++) {
    const w = 1 / (1 + i * 0.65);
    const bPx = bids[i].price;
    const bQty = Math.max(0, bids[i].qty);
    const aPx = asks[i].price;
    const aQty = Math.max(0, asks[i].qty);
    weightedBidSum += bQty * w;
    weightedAskSum += aQty * w;
    if (i < 3 && bQty + aQty > 0) {
      vampNum += (bPx * aQty + aPx * bQty) * w;
      vampDen += (bQty + aQty) * w;
    }
  }

  const vampPrice = vampDen > 0 ? vampNum / vampDen : mid;
  const vampBiasBps = mid > 0 ? Number((((vampPrice - mid) / mid) * 10000).toFixed(2)) : 0;
  const staticDen = weightedBidSum + weightedAskSum;
  const staticWeightedObi = staticDen > 0 ? Number(((weightedBidSum - weightedAskSum) / staticDen).toFixed(4)) : 0;

  if (!prevBook || !prevBook.bids?.length || !prevBook.asks?.length) {
    // Fallback when no previous snapshot exists yet: blend best-level imbalance + weighted OBI
    const l1Den = bestBidQty + bestAskQty;
    const l1Imb = l1Den > 0 ? (bestBidQty - bestAskQty) / l1Den : 0;
    const blended = Math.max(-1, Math.min(1, l1Imb * 0.4 + staticWeightedObi * 0.6));
    return {
      ofiNormalized: Number(blended.toFixed(4)),
      vampPrice: Number(vampPrice.toFixed(6)),
      vampBiasBps,
      staticWeightedObi,
    };
  }

  let rawOfi = 0;
  let scaleDen = 0;
  const pBids = prevBook.bids.slice(0, levels);
  const pAsks = prevBook.asks.slice(0, levels);
  const compLevels = Math.min(levels, bids.length, asks.length, pBids.length, pAsks.length);

  for (let i = 0; i < compLevels; i++) {
    const w = 1 / (1 + i * 0.5);
    const currB = bids[i];
    const prevB = pBids[i];
    const currA = asks[i];
    const prevA = pAsks[i];

    let eBid = 0;
    if (currB.price > prevB.price) eBid = currB.qty;
    else if (currB.price === prevB.price) eBid = currB.qty - prevB.qty;
    else eBid = -prevB.qty;

    let eAsk = 0;
    if (currA.price < prevA.price) eAsk = -currA.qty;
    else if (currA.price === prevA.price) eAsk = -(currA.qty - prevA.qty);
    else eAsk = prevA.qty;

    rawOfi += (eBid + eAsk) * w;
    scaleDen += (currB.qty + prevB.qty + currA.qty + prevA.qty) * 0.5 * w;
  }

  const deltaOfi = scaleDen > 0 ? Math.tanh((rawOfi / scaleDen) * 2.2) : 0;
  const ofiNormalized = Number(Math.max(-1, Math.min(1, deltaOfi * 0.65 + staticWeightedObi * 0.35)).toFixed(4));

  return {
    ofiNormalized,
    vampPrice: Number(vampPrice.toFixed(6)),
    vampBiasBps,
    staticWeightedObi,
  };
}

/**
 * Volume-Synchronized Probability of Informed Trading (VPIN) proxy from recent klines + live OKX taker buy ratio.
 * Measures toxic directional order-flow surges so counter-trend strategies stand aside during sweeps.
 */
export function computeVpinToxicity(params: {
  klines: KlineBar[];
  takerBuyRatio?: number | null;
  windowBars?: number;
}): {
  vpin: number; // [0 .. 1]
  isToxicFlow: boolean;
  toxicDirection: 'BUY' | 'SELL' | 'NEUTRAL';
} {
  const { klines, takerBuyRatio, windowBars = 12 } = params;
  const recent = (klines || []).slice(-windowBars);
  if (recent.length === 0) {
    return { vpin: 0.35, isToxicFlow: false, toxicDirection: 'NEUTRAL' };
  }

  let absImbalanceVol = 0;
  let signedImbalanceVol = 0;
  let totalVol = 0;

  for (const bar of recent) {
    const vol = Math.max(0, Number(bar.volume) || 0);
    if (vol <= 0) continue;
    const range = Math.max(1e-9, bar.high - bar.low);
    // Bulk volume classification via standardized close-open location inside high-low range
    const rawImb = Math.max(-1, Math.min(1, (bar.close - bar.open) / range));
    absImbalanceVol += Math.abs(rawImb) * vol;
    signedImbalanceVol += rawImb * vol;
    totalVol += vol;
  }

  let klineVpin = totalVol > 0 ? absImbalanceVol / totalVol : 0.35;
  let signedBias = totalVol > 0 ? signedImbalanceVol / totalVol : 0;

  if (typeof takerBuyRatio === 'number' && Number.isFinite(takerBuyRatio) && takerBuyRatio >= 0 && takerBuyRatio <= 1) {
    const takerImb = Math.abs(takerBuyRatio - 0.5) * 2; // [0..1]
    klineVpin = klineVpin * 0.65 + takerImb * 0.35;
    signedBias = signedBias * 0.6 + (takerBuyRatio - 0.5) * 2 * 0.4;
  }

  const vpin = Number(Math.max(0, Math.min(1, klineVpin)).toFixed(3));
  const isToxicFlow = vpin >= 0.72;
  const toxicDirection: 'BUY' | 'SELL' | 'NEUTRAL' =
    !isToxicFlow ? 'NEUTRAL' : signedBias >= 0.12 ? 'BUY' : signedBias <= -0.12 ? 'SELL' : 'NEUTRAL';

  return { vpin, isToxicFlow, toxicDirection };
}

/**
 * 4-Quadrant Open Interest x Price x CVD Matrix + Absorption/Distribution Divergences.
 * Distinguishes true trend expansion from empty short squeezes & long capitulations.
 */
export function evaluateOiCvdRegime(params: {
  side: 'LONG' | 'SHORT';
  priceChangePct: number;
  oiChangePct: number;
  cvdDeltaPct?: number;
  takerBuyRatio?: number | null;
  hasDirectChannelSignal?: boolean;
}): {
  quadrant: OiPriceQuadrant;
  cvdDivergence: CvdDivergenceType;
  allowed: boolean;
  scoreBoost: number;
  reason?: string;
} {
  const {
    side,
    priceChangePct,
    oiChangePct,
    cvdDeltaPct = 0,
    takerBuyRatio = 0.5,
    hasDirectChannelSignal = false,
  } = params;

  const tbr = typeof takerBuyRatio === 'number' && Number.isFinite(takerBuyRatio) ? takerBuyRatio : 0.5;

  let quadrant: OiPriceQuadrant = 'NEUTRAL';
  if (priceChangePct >= 0.18 && oiChangePct >= 0.25) quadrant = 'TRUE_BULL_BUILD';
  else if (priceChangePct >= 0.22 && oiChangePct <= -0.25) quadrant = 'SHORT_SQUEEZE_TRAP';
  else if (priceChangePct <= -0.18 && oiChangePct >= 0.25) quadrant = 'AGGRESSIVE_SHORT_BUILD';
  else if (priceChangePct <= -0.22 && oiChangePct <= -0.25) quadrant = 'LONG_CAPITULATION_BOTTOM';

  let cvdDivergence: CvdDivergenceType = 'NONE';
  if (priceChangePct <= -0.15 && (tbr >= 0.55 || cvdDeltaPct >= 0.08)) {
    cvdDivergence = 'BULLISH_ABSORPTION';
  } else if (priceChangePct >= 0.15 && (tbr <= 0.45 || cvdDeltaPct <= -0.08)) {
    cvdDivergence = 'BEARISH_DISTRIBUTION';
  }

  // Hard vetoes against worst derivatives traps (unless overridden by direct TG setup)
  if (!hasDirectChannelSignal) {
    if (side === 'LONG' && quadrant === 'SHORT_SQUEEZE_TRAP' && tbr < 0.54) {
      return {
        quadrant,
        cvdDivergence,
        allowed: false,
        scoreBoost: -0.06,
        reason: `OI+CVD Guard: рост на падающем OI (${oiChangePct.toFixed(2)}%) — пустой шорт-сквиз без набора лонгов.`,
      };
    }
    if (side === 'LONG' && quadrant === 'AGGRESSIVE_SHORT_BUILD' && cvdDivergence !== 'BULLISH_ABSORPTION' && tbr < 0.44) {
      return {
        quadrant,
        cvdDivergence,
        allowed: false,
        scoreBoost: -0.08,
        reason: `OI+CVD Guard: падение с ростом OI (+${oiChangePct.toFixed(2)}%) и давлением продавцов (TakerBuy ${(tbr * 100).toFixed(0)}%).`,
      };
    }
    if (side === 'SHORT' && quadrant === 'TRUE_BULL_BUILD' && cvdDivergence !== 'BEARISH_DISTRIBUTION' && tbr > 0.56) {
      return {
        quadrant,
        cvdDivergence,
        allowed: false,
        scoreBoost: -0.08,
        reason: `OI+CVD Guard: истинный бычий набор OI (+${oiChangePct.toFixed(2)}%) и агрессивный спрос (TakerBuy ${(tbr * 100).toFixed(0)}%).`,
      };
    }
  }

  let scoreBoost = 0;
  if (side === 'LONG') {
    if (quadrant === 'TRUE_BULL_BUILD') scoreBoost += 0.05;
    if (cvdDivergence === 'BULLISH_ABSORPTION') scoreBoost += 0.06;
    if (quadrant === 'LONG_CAPITULATION_BOTTOM' && tbr >= 0.52) scoreBoost += 0.05;
  } else {
    if (quadrant === 'AGGRESSIVE_SHORT_BUILD') scoreBoost += 0.05;
    if (cvdDivergence === 'BEARISH_DISTRIBUTION') scoreBoost += 0.06;
    if (quadrant === 'SHORT_SQUEEZE_TRAP' && tbr <= 0.48) scoreBoost += 0.04;
  }

  return {
    quadrant,
    cvdDivergence,
    allowed: true,
    scoreBoost: Number(scoreBoost.toFixed(4)),
  };
}

/**
 * Liquidation Cascade Exhaustion Signal (Hawkes decay concept):
 * Looks for a large forced liquidation burst (>= minCascadeUsd) followed by cascade stabilization
 * and micro-flow absorption in the opposite direction.
 */
export function evaluateLiquidationCascadeSignal(params: {
  liqLongUsd15m: number;
  liqShortUsd15m: number;
  recentPeakLiqUsd: number;
  priceChange15mPct: number;
  ofiNormalized: number;
  takerBuyRatio?: number | null;
  minCascadeUsd?: number;
}): {
  action: 'LONG' | 'SHORT' | 'SKIP';
  confidence: number;
  reason: string;
} {
  const {
    liqLongUsd15m,
    liqShortUsd15m,
    recentPeakLiqUsd,
    priceChange15mPct,
    ofiNormalized,
    takerBuyRatio = 0.5,
    minCascadeUsd = 180_000,
  } = params;

  const tbr = typeof takerBuyRatio === 'number' && Number.isFinite(takerBuyRatio) ? takerBuyRatio : 0.5;

  // Long liquidation flush exhausted -> rebound LONG
  if (
    liqLongUsd15m >= minCascadeUsd &&
    liqLongUsd15m > liqShortUsd15m * 1.8 &&
    priceChange15mPct <= -0.35 &&
    (ofiNormalized >= 0.12 || tbr >= 0.51)
  ) {
    const exhaustionFactor = recentPeakLiqUsd > 0 ? Math.min(1, liqLongUsd15m / Math.max(minCascadeUsd, recentPeakLiqUsd)) : 0.8;
    const confidence = Number(Math.min(0.92, 0.52 + exhaustionFactor * 0.2 + Math.max(0, ofiNormalized) * 0.2).toFixed(3));
    return {
      action: 'LONG',
      confidence,
      reason: `Cascade-VPIN LONG: каскад ликвидаций лонгов ($${Math.round(liqLongUsd15m / 1000)}k) с поглощением в стакане (OFI ${ofiNormalized >= 0 ? '+' : ''}${ofiNormalized.toFixed(2)}).`,
    };
  }

  // Short liquidation squeeze exhausted -> fade SHORT
  if (
    liqShortUsd15m >= minCascadeUsd &&
    liqShortUsd15m > liqLongUsd15m * 1.8 &&
    priceChange15mPct >= 0.35 &&
    (ofiNormalized <= -0.12 || tbr <= 0.49)
  ) {
    const exhaustionFactor = recentPeakLiqUsd > 0 ? Math.min(1, liqShortUsd15m / Math.max(minCascadeUsd, recentPeakLiqUsd)) : 0.8;
    const confidence = Number(Math.min(0.92, 0.52 + exhaustionFactor * 0.2 + Math.max(0, -ofiNormalized) * 0.2).toFixed(3));
    return {
      action: 'SHORT',
      confidence,
      reason: `Cascade-VPIN SHORT: вынос шортов ($${Math.round(liqShortUsd15m / 1000)}k) с продавливанием спроса (OFI ${ofiNormalized.toFixed(2)}).`,
    };
  }

  return {
    action: 'SKIP',
    confidence: 0,
    reason: 'Нет выраженного каскада ликвидаций с подтверждением поглощения.',
  };
}

/**
 * 3-State HMM-style Volatility & Market Structure Regime Classifier.
 */
export function classifyQuantMarketRegime(params: {
  avgAtrPct: number;
  btcEmaTrendBps: number;
  avgSpreadBps: number;
  vpin: number;
  marketBreadthPct: number;
}): {
  regime: QuantMarketRegimeState;
  labelRu: string;
} {
  const { avgAtrPct, btcEmaTrendBps, avgSpreadBps, vpin, marketBreadthPct } = params;

  if (vpin >= 0.74 || avgAtrPct >= 5.2 || avgSpreadBps >= 8.5) {
    return {
      regime: 'LIQUIDATION_CHAOS',
      labelRu: 'Хаос / Каскад волатильности',
    };
  }

  if (
    Math.abs(btcEmaTrendBps) <= 3.5 &&
    avgAtrPct < 3.6 &&
    marketBreadthPct >= 36 &&
    marketBreadthPct <= 64
  ) {
    return {
      regime: 'CHOP_SIDEWAYS',
      labelRu: 'Боковая пила (Chop)',
    };
  }

  return {
    regime: 'QUIET_TREND',
    labelRu: 'Направленный тренд',
  };
}

/**
 * Secondary Meta-Labeling (Triple-Barrier Quality Gate):
 * Estimates probability that primary trade reaches TP before SL/Time-stop.
 * Calibrated for balanced filtering (~25-30% lowest-edge noise rejected).
 */
export function evaluateMetaLabelQualityGate(params: {
  side: 'LONG' | 'SHORT';
  compositeScore: number;
  confidenceThreshold: number;
  spreadBps: number;
  targetTpPct: number;
  atrPct: number;
  mtfAlignmentScore?: number; // [-1..1] or [0..100]
  oiQuadrant?: OiPriceQuadrant;
  cvdDivergence?: CvdDivergenceType;
  vpin: number;
  ofiNormalized: number;
  quantRegime: QuantMarketRegimeState;
  strategyFamily?: string;
  hasDirectChannelSignal?: boolean;
  recentSideWinRatePct?: number | null;
}): {
  passed: boolean;
  metaProbability: number;
  thresholdUsed: number;
  reason?: string;
} {
  const {
    side,
    compositeScore,
    confidenceThreshold,
    spreadBps,
    targetTpPct,
    atrPct,
    mtfAlignmentScore = 0,
    oiQuadrant = 'NEUTRAL',
    cvdDivergence = 'NONE',
    vpin,
    ofiNormalized,
    quantRegime,
    strategyFamily = '',
    hasDirectChannelSignal = false,
    recentSideWinRatePct = null,
  } = params;

  const dir = side === 'LONG' ? 1 : -1;
  const signalExcess = Math.max(0, Math.abs(compositeScore) - Math.max(0.14, confidenceThreshold));
  // Calibrated baseline: borderline noise (signalExcess ~0.01) starts below 0.50 and requires real confirmation
  let logit = -0.18 + signalExcess * 3.4;

  // 1. Execution friction vs TP target (Triple-Barrier cost ratio)
  const roundTripCostPct = (spreadBps / 10000) * 100 + 0.08;
  const costToTpRatio = roundTripCostPct / Math.max(1.5, targetTpPct);
  if (costToTpRatio > 0.14) {
    logit -= (costToTpRatio - 0.14) * 3.2;
  }

  // 2. MTF Alignment contribution
  const normMtf = Math.abs(mtfAlignmentScore) > 1.5 ? mtfAlignmentScore / 100 : mtfAlignmentScore;
  logit += Math.max(-0.4, Math.min(0.45, normMtf * 0.5));

  // 3. Dynamic OFI & VPIN toxicity check
  const ofiAlign = ofiNormalized * dir;
  if (ofiAlign >= 0.12) logit += 0.22;
  else if (ofiAlign >= 0.05) logit += 0.1;
  else if (ofiAlign <= -0.25) logit -= 0.35;

  const famLower = strategyFamily.toLowerCase();
  const isBreakoutOrMomentum =
    famLower.includes('breakout') ||
    famLower.includes('momentum') ||
    famLower.includes('trend') ||
    famLower.includes('squeeze') ||
    famLower.includes('rotation');
  const isMeanRev =
    famLower.includes('mean') ||
    famLower.includes('bounce') ||
    famLower.includes('crowd') ||
    famLower.includes('fade') ||
    famLower.includes('orderflow') ||
    famLower.includes('l2');

  // Strict CHOP_SIDEWAYS quiet-market guard: block trend/breakout/momentum whipsaws completely unless confirmed by direct TG channel alpha
  if (quantRegime === 'CHOP_SIDEWAYS' && isBreakoutOrMomentum && !hasDirectChannelSignal) {
    const blockedProb = Number((1 / (1 + Math.exp(-(logit - 0.85)))).toFixed(3));
    return {
      passed: false,
      metaProbability: blockedProb,
      thresholdUsed: 0.62,
      reason: `Chop Guard [CHOP_SIDEWAYS]: стратегия «${strategyFamily || 'Momentum/Breakout'}» отключена во флэте для защиты от ложных пробоев.`,
    };
  }

  // Toxic flow penalizes counter-trend catching severely
  if (vpin >= 0.72 && isMeanRev && ofiAlign < 0.1) {
    logit -= 0.55;
  }

  // 4. Regime compatibility (HMM switch)
  if (quantRegime === 'CHOP_SIDEWAYS' && isBreakoutOrMomentum) {
    logit -= 0.38;
  } else if (quantRegime === 'LIQUIDATION_CHAOS' && isMeanRev && cvdDivergence === 'NONE') {
    logit -= 0.34;
  } else if (quantRegime === 'QUIET_TREND' && isBreakoutOrMomentum) {
    logit += 0.14;
  }

  // 5. OI x CVD matrix alignment
  if (side === 'LONG') {
    if (oiQuadrant === 'TRUE_BULL_BUILD' || cvdDivergence === 'BULLISH_ABSORPTION') logit += 0.28;
    if (oiQuadrant === 'SHORT_SQUEEZE_TRAP') logit -= 0.42;
  } else {
    if (oiQuadrant === 'AGGRESSIVE_SHORT_BUILD' || cvdDivergence === 'BEARISH_DISTRIBUTION') logit += 0.28;
    if (oiQuadrant === 'TRUE_BULL_BUILD') logit -= 0.36;
  }

  // 6. Volatility sanity: dead market (<0.45% ATR) makes 2.7% TP unreachable before vertical time-stop
  if (atrPct < 0.45) {
    logit -= 0.35;
  }

  // 7. Recent empirical feedback on this direction
  if (typeof recentSideWinRatePct === 'number' && Number.isFinite(recentSideWinRatePct)) {
    if (recentSideWinRatePct < 32) logit -= 0.25;
    else if (recentSideWinRatePct >= 58) logit += 0.18;
  }

  if (hasDirectChannelSignal) {
    logit += 0.28;
  }

  const metaProbability = Number((1 / (1 + Math.exp(-logit))).toFixed(3));
  const thresholdUsed = hasDirectChannelSignal
    ? 0.5
    : quantRegime === 'CHOP_SIDEWAYS'
    ? isMeanRev
      ? 0.57
      : 0.62
    : 0.56;

  const passed = metaProbability >= thresholdUsed;
  return {
    passed,
    metaProbability,
    thresholdUsed,
    reason: passed
      ? undefined
      : `Meta-Filter [p=${(metaProbability * 100).toFixed(0)}% < ${(thresholdUsed * 100).toFixed(0)}%]: слабая вероятность достижения TP до SL (${quantRegime}, OI=${oiQuadrant}, OFI=${ofiNormalized.toFixed(2)}, VPIN=${vpin.toFixed(2)}).`,
  };
}

/**
 * Rolling Beta & Residual Relative-Strength Alpha vs BTC (for Beta-Neutral Rotation / Pairs).
 */
export function computeBetaRelativeStrength(params: {
  symbolBars: KlineBar[];
  btcBars: KlineBar[];
}): {
  beta: number;
  residualAlphaBps: number;
  zScore: number;
  signal: 'OUTPERFORMER_LONG' | 'LAGGARD_SHORT' | 'NEUTRAL';
} {
  const { symbolBars, btcBars } = params;
  const n = Math.min(symbolBars?.length || 0, btcBars?.length || 0, 24);
  if (n < 8) {
    return { beta: 1, residualAlphaBps: 0, zScore: 0, signal: 'NEUTRAL' };
  }

  const symSlice = symbolBars.slice(-n);
  const btcSlice = btcBars.slice(-n);
  const symRets: number[] = [];
  const btcRets: number[] = [];

  for (let i = 1; i < n; i++) {
    const sPrev = symSlice[i - 1].close;
    const bPrev = btcSlice[i - 1].close;
    if (sPrev > 0 && bPrev > 0) {
      symRets.push((symSlice[i].close - sPrev) / sPrev);
      btcRets.push((btcSlice[i].close - bPrev) / bPrev);
    }
  }

  if (symRets.length < 6) {
    return { beta: 1, residualAlphaBps: 0, zScore: 0, signal: 'NEUTRAL' };
  }

  const meanS = symRets.reduce((a, b) => a + b, 0) / symRets.length;
  const meanB = btcRets.reduce((a, b) => a + b, 0) / btcRets.length;

  let cov = 0;
  let varB = 0;
  for (let i = 0; i < symRets.length; i++) {
    const ds = symRets[i] - meanS;
    const db = btcRets[i] - meanB;
    cov += ds * db;
    varB += db * db;
  }

  const rawBeta = varB > 1e-10 ? cov / varB : 1;
  const beta = Number(Math.max(0.3, Math.min(2.4, rawBeta)).toFixed(3));

  const residuals = symRets.map((r, i) => r - beta * btcRets[i]);
  const meanRes = residuals.reduce((a, b) => a + b, 0) / residuals.length;
  const stdRes = Math.sqrt(
    residuals.reduce((a, r) => a + (r - meanRes) ** 2, 0) / Math.max(1, residuals.length)
  );
  const latestRes = residuals[residuals.length - 1] ?? 0;
  const recentCumRes = residuals.slice(-3).reduce((a, b) => a + b, 0);
  const residualAlphaBps = Number((recentCumRes * 10000).toFixed(2));
  const zScore = stdRes > 1e-7 ? Number(((latestRes - meanRes) / stdRes).toFixed(2)) : 0;

  let signal: 'OUTPERFORMER_LONG' | 'LAGGARD_SHORT' | 'NEUTRAL' = 'NEUTRAL';
  if (residualAlphaBps >= 35 && zScore >= 0.8) signal = 'OUTPERFORMER_LONG';
  else if (residualAlphaBps <= -35 && zScore <= -0.8) signal = 'LAGGARD_SHORT';

  return { beta, residualAlphaBps, zScore, signal };
}

/**
 * Smart Maker vs Market Execution Planner:
 * Uses Post-Only Maker limit order at best bid/ask when spread >= 1.2 bps and entry is not an emergency impulse,
 * cutting OKX exchange fee from 0.05% taker to 0.02% maker (~0.06% round-trip / ~0.24% ROE @ 4x saved).
 */
export function buildPostOnlyMakerPlan(params: {
  side: 'LONG' | 'SHORT';
  bestBid: number;
  bestAsk: number;
  tickSize: number;
  spreadBps: number;
  isUrgentImpulse?: boolean;
  maxWaitMs?: number;
}): {
  executionMode: 'POST_ONLY_MAKER' | 'MARKET';
  limitPrice: number;
  maxWaitMs: number;
  expectedFeeSavingsBps: number;
} {
  const {
    side,
    bestBid,
    bestAsk,
    tickSize,
    spreadBps,
    isUrgentImpulse = false,
    maxWaitMs = 3500,
  } = params;

  const validTick = tickSize > 0 ? tickSize : 0.0001;
  const prec = validTick >= 1 ? 0 : Math.min(8, Math.max(0, Math.ceil(-Math.log10(validTick) - 1e-9)));
  const roundTick = (px: number) => Number((Math.round(px / validTick) * validTick).toFixed(prec));

  if (isUrgentImpulse || spreadBps < 1.2 || bestBid <= 0 || bestAsk <= bestBid) {
    return {
      executionMode: 'MARKET',
      limitPrice: roundTick(side === 'LONG' ? bestAsk : bestBid),
      maxWaitMs: 0,
      expectedFeeSavingsBps: 0,
    };
  }

  // Place passive Post-Only right at top-of-book (never crossing opposite side)
  let rawPx = side === 'LONG' ? bestBid : bestAsk;
  if (side === 'LONG' && rawPx >= bestAsk) rawPx = bestAsk - validTick;
  if (side === 'SHORT' && rawPx <= bestBid) rawPx = bestBid + validTick;
  const limitPrice = roundTick(rawPx);

  return {
    executionMode: 'POST_ONLY_MAKER',
    limitPrice,
    maxWaitMs,
    expectedFeeSavingsBps: Number((3.0 + Math.min(4.0, spreadBps * 0.5)).toFixed(2)),
  };
}
