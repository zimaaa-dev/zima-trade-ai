import { normalizeWeights, type BotBrainState, type BotFeatureWeights } from './bot-learning-math.ts';

export type MarketEventKey =
  | 'BTC_BOUNCE_REVERSAL'
  | 'MARKET_FLUSH_SHORT'
  | 'BULL_EXPANSION'
  | 'LOW_VOL_RANGE'
  | 'CROWD_EUPHORIA_COUNTER'
  | 'MACRO_DEFENSE'
  | 'NIGHT_ASIA_SAFE';

export interface StrategySeedSpec {
  agentId: string;
  name: string;
  engineType: string;
  strategyFamily: string;
  preferredEvents: MarketEventKey[];
  directionBias: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY';
  riskPerTradePct: number;
  leverage: number;
  tpSlRatio: number;
  targetTpPct: number;
  maxConcurrentPositions: number;
  confidenceThreshold: number;
  atrMultiplier: number;
  maxSpreadBps: number;
  weights: BotFeatureWeights;
  allowedSymbols: string[];
  dynamicScreenerScan: boolean;
  defaultEnabled: boolean;
  defaultMode?: 'LIVE' | 'SHADOW';
}

export interface StrategyPerformanceInput {
  agentId: string;
  name: string;
  strategyFamily?: string;
  preferredEvents?: MarketEventKey[];
  directionBias?: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY';
  isEnabled: boolean;
  tradesCount: number;
  winRatePct: number;
  profitFactor: number;
  realizedPnlUsdt: number;
  riskPerTradePct: number;
  targetTpPct: number;
  confidenceThreshold: number;
  atrMultiplier: number;
  weights: BotFeatureWeights;
  mutationCount?: number;
  lastMutatedAt?: number;
  latestTradeClosedAt?: number;
}

export type AiAllowedDirectionMode = 'BOTH' | 'SHORT_PREFERRED' | 'LONG_PREFERRED' | 'DEFENSE_ONLY';

export interface MarketNewsSummaryItem {
  source: string;
  symbol: string;
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  headline: string;
}

export interface MarketSnapshotForAi {
  regimeLabel: string;
  primaryEvent: MarketEventKey;
  secondaryEvents: MarketEventKey[];
  eventLabelRu: string;
  btcPrice: number;
  btcChange24hPct: number;
  btcEmaTrendBps: number;
  btcVwapDevPct: number;
  marketBreadthPct: number;
  avgAtrPct: number;
  maxCrowdSharePct: number;
  crowdedSymbols: string[];
  isMacroBlocked: boolean;
  isNightSession: boolean;
  openPositionsCount: number;
  workingCapitalUsdt: number;
  newsBiasScore?: number;
  recentNewsSummary?: MarketNewsSummaryItem[];
  criticalRiskSymbols?: string[];
  microstructureContext?: {
    quantRegime: string;
    avgVpin: number;
    btcOiChangePct: number;
    btcTakerBuyRatio: number;
    totalLiqUsd15m: number;
  };
}

export interface StrategyMutationAction {
  agentId: string;
  reason: string;
  confidenceThresholdDelta?: number;
  riskPerTradePct?: number;
  targetTpPct?: number;
  atrMultiplier?: number;
  weightShift?: Partial<BotFeatureWeights>;
}

export type AiDecisionSource =
  | 'OLLAMA_AI'
  | 'GEMINI_AI'
  | 'GIGACHAT_AI'
  | 'ZHIPU_AI'
  | 'GROQ_AI'
  | 'OPENROUTER_AI'
  | 'QUANT_FALLBACK';

export interface AiConductorDecision {
  timestamp: number;
  source: AiDecisionSource;
  modelUsed: string;
  latencyMs: number;
  primaryEvent: MarketEventKey;
  eventLabelRu: string;
  summary: string;
  allowedDirectionMode?: AiAllowedDirectionMode;
  blockedSymbols?: string[];
  activeComboIds: string[];
  mutations: StrategyMutationAction[];
}

export const EVENT_LABELS_RU: Record<MarketEventKey, string> = {
  BTC_BOUNCE_REVERSAL: 'Отскок / разворот BTC вверх',
  MARKET_FLUSH_SHORT: 'Общерыночный пролив и давление продаж',
  BULL_EXPANSION: 'Устойчивый бычий тренд / альт-ралли',
  LOW_VOL_RANGE: 'Спокойный боковик / диапазон VWAP',
  CROWD_EUPHORIA_COUNTER: 'Сильный перекос толпы OKX (контр-вход)',
  MACRO_DEFENSE: 'Макро-окно США (ФРС / CPI / NFP)',
  NIGHT_ASIA_SAFE: 'Ночная сессия МСК (низкая ликвидность)',
};

const CORE_CRYPTO = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'NEARUSDT', 'SUIUSDT', 'DOGEUSDT'];
const MAJORS_AND_GOLD = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XAUUSDT'];

export const STRATEGY_CATALOG_14: StrategySeedSpec[] = [
  {
    agentId: 'agent-onnx-ppo-v2',
    name: 'Delta-L2 · Стакан и Объемы',
    engineType: 'ONNX_RL',
    strategyFamily: 'L2 Orderflow',
    preferredEvents: ['LOW_VOL_RANGE', 'MARKET_FLUSH_SHORT', 'BULL_EXPANSION'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.95,
    leverage: 4,
    tpSlRatio: 1.5,
    targetTpPct: 2.75,
    maxConcurrentPositions: 2,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.4,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.42, momentumWeight: 0.28, vwapWeight: 0.18, sentimentWeight: 0.12 },
    allowedSymbols: [...CORE_CRYPTO, 'XAUUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: true,
  },
  {
    agentId: 'agent-lgbm-nightly',
    name: 'Momentum · Импульсный Скальпер',
    engineType: 'LIGHTGBM',
    strategyFamily: 'Momentum Breakout',
    preferredEvents: ['BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL', 'MARKET_FLUSH_SHORT'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.95,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 2.9,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.28,
    atrMultiplier: 1.35,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.24, momentumWeight: 0.38, vwapWeight: 0.28, sentimentWeight: 0.1 },
    allowedSymbols: [...CORE_CRYPTO, 'XAUUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'agent-tg-crypto-alpha',
    name: 'Alpha-Signal · Индекс Каналов',
    engineType: 'TG_CHANNEL',
    strategyFamily: 'Channel Confluence',
    preferredEvents: ['MARKET_FLUSH_SHORT', 'BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL'],
    directionBias: 'BOTH',
    riskPerTradePct: 1.0,
    leverage: 4,
    tpSlRatio: 1.5,
    targetTpPct: 2.8,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.45,
    maxSpreadBps: 12,
    weights: { obiWeight: 0.22, momentumWeight: 0.2, vwapWeight: 0.14, sentimentWeight: 0.44 },
    allowedSymbols: [...CORE_CRYPTO, 'XAUUSDT'],
    dynamicScreenerScan: false,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-btc-bounce-hunter',
    name: 'Bounce-Hunter · Отскок от дна',
    engineType: 'MEAN_REVERSION',
    strategyFamily: 'Bounce Reversal',
    preferredEvents: ['BTC_BOUNCE_REVERSAL', 'LOW_VOL_RANGE'],
    directionBias: 'LONG_ONLY',
    riskPerTradePct: 0.9,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 2.85,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.35,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.34, momentumWeight: 0.24, vwapWeight: 0.32, sentimentWeight: 0.1 },
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'NEARUSDT', 'SUIUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: true,
  },
  {
    agentId: 'strat-vwap-mean-reverter',
    name: 'VWAP-Magnet · Возврат к среднему',
    engineType: 'VWAP_MR',
    strategyFamily: 'Mean Reversion',
    preferredEvents: ['LOW_VOL_RANGE', 'NIGHT_ASIA_SAFE'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.85,
    leverage: 4,
    tpSlRatio: 1.4,
    targetTpPct: 2.45,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.3,
    maxSpreadBps: 8,
    weights: { obiWeight: 0.26, momentumWeight: 0.18, vwapWeight: 0.44, sentimentWeight: 0.12 },
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'XAUUSDT'],
    dynamicScreenerScan: false,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-crowd-contrarian',
    name: 'Anti-FOMO · Контр-Толпа OKX',
    engineType: 'CROWD_COUNTER',
    strategyFamily: 'Crowd Fade',
    preferredEvents: ['CROWD_EUPHORIA_COUNTER', 'BTC_BOUNCE_REVERSAL'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.9,
    leverage: 4,
    tpSlRatio: 1.5,
    targetTpPct: 2.75,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.26,
    atrMultiplier: 1.4,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.36, momentumWeight: 0.22, vwapWeight: 0.24, sentimentWeight: 0.18 },
    allowedSymbols: ['DOGEUSDT', 'SUIUSDT', 'SOLUSDT', 'BTCUSDT', 'XRPUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-trend-flush-rider',
    name: 'Flush-Rider · Каскад Сброса',
    engineType: 'TREND_SHORT',
    strategyFamily: 'Dump Trend',
    preferredEvents: ['MARKET_FLUSH_SHORT'],
    directionBias: 'SHORT_ONLY',
    riskPerTradePct: 1.0,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 2.85,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.28,
    atrMultiplier: 1.45,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.32, momentumWeight: 0.36, vwapWeight: 0.18, sentimentWeight: 0.14 },
    allowedSymbols: [...CORE_CRYPTO],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-bull-breakout-pro',
    name: 'Breakout-Pro · Пробой Вверх',
    engineType: 'BREAKOUT_LONG',
    strategyFamily: 'Upside Breakout',
    preferredEvents: ['BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL'],
    directionBias: 'LONG_ONLY',
    riskPerTradePct: 1.0,
    leverage: 4,
    tpSlRatio: 1.7,
    targetTpPct: 3.1,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.28,
    atrMultiplier: 1.4,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.3, momentumWeight: 0.4, vwapWeight: 0.2, sentimentWeight: 0.1 },
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'SUIUSDT', 'AVAXUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-gold-safe-haven',
    name: 'Aurum-Shield · Защита Золото XAU',
    engineType: 'MACRO_GOLD',
    strategyFamily: 'Safe-Haven Gold',
    preferredEvents: ['MACRO_DEFENSE', 'NIGHT_ASIA_SAFE', 'MARKET_FLUSH_SHORT'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.85,
    leverage: 4,
    tpSlRatio: 1.4,
    targetTpPct: 2.4,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.26,
    atrMultiplier: 1.35,
    maxSpreadBps: 6,
    weights: { obiWeight: 0.34, momentumWeight: 0.28, vwapWeight: 0.26, sentimentWeight: 0.12 },
    allowedSymbols: ['XAUUSDT', 'BTCUSDT'],
    dynamicScreenerScan: false,
    defaultEnabled: true,
  },
  {
    agentId: 'strat-night-scalper-msk',
    name: 'Night-Owl · Ночной Скальпер МСК',
    engineType: 'NIGHT_SCALP',
    strategyFamily: 'Night Low-Vol',
    preferredEvents: ['NIGHT_ASIA_SAFE', 'LOW_VOL_RANGE'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.85,
    leverage: 3,
    tpSlRatio: 1.4,
    targetTpPct: 2.35,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.3,
    maxSpreadBps: 5,
    weights: { obiWeight: 0.4, momentumWeight: 0.2, vwapWeight: 0.32, sentimentWeight: 0.08 },
    allowedSymbols: MAJORS_AND_GOLD,
    dynamicScreenerScan: false,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-funding-harvester',
    name: 'Funding-Edge · Перекос Фандинга',
    engineType: 'FUNDING_ARB',
    strategyFamily: 'Funding Contrarian',
    preferredEvents: ['CROWD_EUPHORIA_COUNTER', 'LOW_VOL_RANGE'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.9,
    leverage: 4,
    tpSlRatio: 1.5,
    targetTpPct: 2.55,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.35,
    maxSpreadBps: 8,
    weights: { obiWeight: 0.32, momentumWeight: 0.2, vwapWeight: 0.34, sentimentWeight: 0.14 },
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', 'XRPUSDT'],
    dynamicScreenerScan: false,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-alt-rotation-alpha',
    name: 'Alt-Rotation · Сила к BTC',
    engineType: 'REL_STRENGTH',
    strategyFamily: 'Altcoin Rotation',
    preferredEvents: ['BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.95,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 3.0,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.28,
    atrMultiplier: 1.4,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.26, momentumWeight: 0.34, vwapWeight: 0.22, sentimentWeight: 0.18 },
    allowedSymbols: ['SOLUSDT', 'SUIUSDT', 'NEARUSDT', 'AVAXUSDT', 'LINKUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-volatility-squeeze',
    name: 'Squeeze-Hunter · Выход из сжатия',
    engineType: 'VOL_SQUEEZE',
    strategyFamily: 'Volatility Squeeze',
    preferredEvents: ['LOW_VOL_RANGE', 'BULL_EXPANSION', 'MARKET_FLUSH_SHORT'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.95,
    leverage: 4,
    tpSlRatio: 1.7,
    targetTpPct: 3.05,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.28,
    atrMultiplier: 1.4,
    maxSpreadBps: 10,
    weights: { obiWeight: 0.3, momentumWeight: 0.38, vwapWeight: 0.22, sentimentWeight: 0.1 },
    allowedSymbols: [...CORE_CRYPTO],
    dynamicScreenerScan: true,
    defaultEnabled: false,
  },
  {
    agentId: 'strat-macro-hedge-guard',
    name: 'Macro-Hedge · Баланс Риска',
    engineType: 'MACRO_HEDGE',
    strategyFamily: 'Defensive Hedge',
    preferredEvents: ['MACRO_DEFENSE', 'BTC_BOUNCE_REVERSAL', 'MARKET_FLUSH_SHORT'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.85,
    leverage: 3,
    tpSlRatio: 1.4,
    targetTpPct: 2.45,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.35,
    maxSpreadBps: 6,
    weights: { obiWeight: 0.36, momentumWeight: 0.22, vwapWeight: 0.28, sentimentWeight: 0.14 },
    allowedSymbols: MAJORS_AND_GOLD,
    dynamicScreenerScan: false,
    defaultEnabled: false,
  },
];

export const NEXT_GEN_ALPHA_STRATEGIES_3: StrategySeedSpec[] = [
  {
    agentId: 'strat-liq-cascade-hunter',
    name: 'Cascade-VPIN · Отлов ликвидаций',
    engineType: 'LIQ_EXHAUSTION',
    strategyFamily: 'Liquidation Rebound',
    preferredEvents: ['MARKET_FLUSH_SHORT', 'BTC_BOUNCE_REVERSAL', 'CROWD_EUPHORIA_COUNTER'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.7,
    leverage: 4,
    tpSlRatio: 1.7,
    targetTpPct: 2.95,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.4,
    maxSpreadBps: 9,
    weights: { obiWeight: 0.44, momentumWeight: 0.22, vwapWeight: 0.24, sentimentWeight: 0.1 },
    allowedSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'SUIUSDT', 'NEARUSDT', 'DOGEUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: true,
    defaultMode: 'SHADOW',
  },
  {
    agentId: 'strat-oi-cvd-divergence',
    name: 'OI-CVD · Поток Деривативов',
    engineType: 'OI_CVD_DIV',
    strategyFamily: 'OI CVD Orderflow',
    preferredEvents: ['BULL_EXPANSION', 'MARKET_FLUSH_SHORT', 'LOW_VOL_RANGE'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.75,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 2.85,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.27,
    atrMultiplier: 1.38,
    maxSpreadBps: 9,
    weights: { obiWeight: 0.38, momentumWeight: 0.3, vwapWeight: 0.22, sentimentWeight: 0.1 },
    allowedSymbols: [...CORE_CRYPTO],
    dynamicScreenerScan: true,
    defaultEnabled: true,
    defaultMode: 'SHADOW',
  },
  {
    agentId: 'strat-btc-beta-rotation',
    name: 'Beta-Pairs · Спред к BTC',
    engineType: 'BETA_SPREAD',
    strategyFamily: 'Beta Neutral Rotation',
    preferredEvents: ['LOW_VOL_RANGE', 'BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL'],
    directionBias: 'BOTH',
    riskPerTradePct: 0.75,
    leverage: 4,
    tpSlRatio: 1.6,
    targetTpPct: 2.75,
    maxConcurrentPositions: 1,
    confidenceThreshold: 0.26,
    atrMultiplier: 1.35,
    maxSpreadBps: 8,
    weights: { obiWeight: 0.28, momentumWeight: 0.36, vwapWeight: 0.26, sentimentWeight: 0.1 },
    allowedSymbols: ['SOLUSDT', 'SUIUSDT', 'NEARUSDT', 'AVAXUSDT', 'LINKUSDT', 'XRPUSDT'],
    dynamicScreenerScan: true,
    defaultEnabled: true,
    defaultMode: 'SHADOW',
  },
];

export const FULL_STRATEGY_CATALOG: StrategySeedSpec[] = [
  ...STRATEGY_CATALOG_14,
  ...NEXT_GEN_ALPHA_STRATEGIES_3,
];

/**
 * Classifies live market conditions into structured trading events so the AI Conductor
 * selects event-compatible strategy combinations rather than letting static short grids fight a BTC bounce.
 */
export function detectActiveMarketEvents(input: {
  btcChange24hPct: number;
  btcEmaTrendBps: number;
  btcVwapDevPct: number;
  marketBreadthPct: number;
  avgAtrPct: number;
  maxCrowdSharePct: number;
  isMacroBlocked: boolean;
  isNightSession: boolean;
  newsSentimentBias?: number;
}): {
  primaryEvent: MarketEventKey;
  secondaryEvents: MarketEventKey[];
  eventLabelRu: string;
} {
  const secondary: MarketEventKey[] = [];
  if (input.isMacroBlocked) secondary.push('MACRO_DEFENSE');
  if (input.isNightSession) secondary.push('NIGHT_ASIA_SAFE');
  if (input.maxCrowdSharePct >= 75) secondary.push('CROWD_EUPHORIA_COUNTER');

  const newsBias = Number.isFinite(input.newsSentimentBias) ? Number(input.newsSentimentBias) : 0;
  // Require stronger BTC recovery (EMA >= +5 bps and VWAP >= +0.30%, not overwhelmed by bearish news) before declaring bounce
  const isBtcBouncingUp = input.btcEmaTrendBps >= 5.0 && input.btcVwapDevPct >= 0.30 && newsBias > -0.45;
  const isBtcRollingOver =
    (input.btcEmaTrendBps <= -3.0 && input.btcVwapDevPct <= -0.25) ||
    (newsBias <= -0.45 && input.btcEmaTrendBps <= -1.5);

  let primaryEvent: MarketEventKey = 'LOW_VOL_RANGE';
  if (input.isMacroBlocked) {
    primaryEvent = 'MACRO_DEFENSE';
  } else if (isBtcRollingOver) {
    primaryEvent =
      input.marketBreadthPct <= 52 || input.btcEmaTrendBps <= -6.0 || newsBias <= -0.45
        ? 'MARKET_FLUSH_SHORT'
        : 'LOW_VOL_RANGE';
  } else if (isBtcBouncingUp && input.marketBreadthPct <= 60) {
    primaryEvent = 'BTC_BOUNCE_REVERSAL';
  } else if (!isBtcRollingOver && (input.marketBreadthPct >= 62 || input.btcChange24hPct >= 2.5)) {
    primaryEvent = 'BULL_EXPANSION';
  } else if (input.marketBreadthPct <= 38 && !isBtcBouncingUp) {
    primaryEvent = 'MARKET_FLUSH_SHORT';
  } else if (input.isNightSession && input.avgAtrPct < 4.5) {
    primaryEvent = 'NIGHT_ASIA_SAFE';
  } else if (input.maxCrowdSharePct >= 77) {
    primaryEvent = 'CROWD_EUPHORIA_COUNTER';
  }

  return {
    primaryEvent,
    secondaryEvents: Array.from(new Set(secondary.filter((e) => e !== primaryEvent))),
    eventLabelRu: EVENT_LABELS_RU[primaryEvent],
  };
}

export function computeLiveBtcImpulseMetrics(params: {
  bars15m: Array<{ open: number; close: number; high?: number; low?: number }>;
  livePrice?: number;
}): {
  currentCandlePct: number;
  twoBarImpulsePct: number;
  maxUpImpulsePct: number;
  maxDownImpulsePct: number;
} {
  const { bars15m, livePrice } = params;
  if (!bars15m || bars15m.length === 0) {
    return { currentCandlePct: 0, twoBarImpulsePct: 0, maxUpImpulsePct: 0, maxDownImpulsePct: 0 };
  }
  const last = bars15m[bars15m.length - 1];
  const prev = bars15m.length >= 2 ? bars15m[bars15m.length - 2] : last;
  const px = typeof livePrice === 'number' && livePrice > 0 ? livePrice : last.close;
  const currentCandlePct = last.open > 0 ? ((px - last.open) / last.open) * 100 : 0;
  const twoBarImpulsePct = prev.open > 0 ? ((px - prev.open) / prev.open) * 100 : currentCandlePct;
  const maxUpImpulsePct = Number(Math.max(currentCandlePct, twoBarImpulsePct, 0).toFixed(3));
  const maxDownImpulsePct = Number(Math.min(currentCandlePct, twoBarImpulsePct, 0).toFixed(3));
  return {
    currentCandlePct: Number(currentCandlePct.toFixed(3)),
    twoBarImpulsePct: Number(twoBarImpulsePct.toFixed(3)),
    maxUpImpulsePct,
    maxDownImpulsePct,
  };
}

/**
 * Prevents crypto SHORT entries when Bitcoin itself is bouncing above VWAP & short EMA
 * OR spiking violently on the live unclosed candle (eliminating 15m lag short-squeeze losses).
 */
export function evaluateBtcBounceShortVeto(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  btcEmaTrendBps: number;
  btcVwapDevPct: number;
  btcLiveUpImpulsePct?: number;
  btcSqueezePauseActive?: boolean;
  primaryEvent?: MarketEventKey;
  aiAllowedDirectionMode?: AiAllowedDirectionMode;
}): { allowed: boolean; reason?: string } {
  const {
    symbol,
    side,
    btcEmaTrendBps,
    btcVwapDevPct,
    btcLiveUpImpulsePct = 0,
    btcSqueezePauseActive = false,
    primaryEvent,
    aiAllowedDirectionMode,
  } = params;
  if (symbol === 'XAUUSDT') return { allowed: true };

  if (side === 'SHORT') {
    if (btcLiveUpImpulsePct >= 0.45) {
      return {
        allowed: false,
        reason: `BTC Live Squeeze Guard: запрет SHORT ${symbol} на живом выносе BTC (+${btcLiveUpImpulsePct.toFixed(2)}% за 15–30м).`,
      };
    }
    if (btcSqueezePauseActive) {
      return {
        allowed: false,
        reason: `BTC Squeeze Cooldown: запрет SHORT ${symbol} в течение 25м после резкого импульса BTC вверх.`,
      };
    }

    const isShortTrendMode =
      primaryEvent === 'MARKET_FLUSH_SHORT' || aiAllowedDirectionMode === 'SHORT_PREFERRED';
    const minEmaBps = isShortTrendMode ? 5.0 : 3.5;
    const minVwapPct = isShortTrendMode ? 0.30 : 0.28;

    if (btcEmaTrendBps >= minEmaBps && btcVwapDevPct >= minVwapPct) {
      return {
        allowed: false,
        reason: `BTC Bounce Veto: запрет SHORT ${symbol} при сильном отскоке BTC вверх (EMA +${btcEmaTrendBps.toFixed(1)} bps, VWAP +${btcVwapDevPct.toFixed(2)}%).`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Consecutive StoplossGuard:
 * - 2 consecutive losses in the same direction (LONG or SHORT) -> pause that direction for 45 min.
 * - 3 consecutive losses overall -> pause ALL new entries for 60 min.
 * Any profitable trade or manual/auto Kill-Switch reset breaks the streak.
 */
export function evaluateConsecutiveLossGuard(params: {
  side: 'LONG' | 'SHORT';
  closedTrades: Array<{
    side: 'LONG' | 'SHORT';
    exitReason?: string;
    netPnlUsdt: number;
    closedAt: number;
  }>;
  nowTs?: number;
  minSinceTs?: number;
  directionLossStreakLimit?: number;
  directionPauseMinutes?: number;
  globalLossStreakLimit?: number;
  globalPauseMinutes?: number;
}): {
  allowed: boolean;
  guardType?: 'GLOBAL_STREAK' | 'DIRECTION_STREAK';
  minutesRemaining?: number;
  reason?: string;
} {
  const {
    side,
    closedTrades,
    nowTs = Date.now(),
    minSinceTs = 0,
    directionLossStreakLimit = 2,
    directionPauseMinutes = 45,
    globalLossStreakLimit = 3,
    globalPauseMinutes = 60,
  } = params;

  const recentSorted = (closedTrades || [])
    .filter((t) => (t.closedAt || 0) >= minSinceTs)
    .slice()
    .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));

  // 1. Global streak check
  let globalLosses = 0;
  for (const t of recentSorted) {
    if ((Number(t.netPnlUsdt) || 0) < -0.15) {
      globalLosses += 1;
    } else {
      break;
    }
  }
  if (globalLosses >= globalLossStreakLimit && recentSorted[0]) {
    const unlockAt = recentSorted[0].closedAt + globalPauseMinutes * 60 * 1000;
    if (nowTs < unlockAt) {
      const remMin = Math.max(1, Math.ceil((unlockAt - nowTs) / 60000));
      return {
        allowed: false,
        guardType: 'GLOBAL_STREAK',
        minutesRemaining: remMin,
        reason: `StoplossGuard (${globalLosses} стопа подряд): общая пауза новых входов ещё ${remMin} мин.`,
      };
    }
  }

  // 2. Per-direction streak check
  const sideSorted = recentSorted.filter((t) => t.side === side);
  let dirLosses = 0;
  for (const t of sideSorted) {
    if ((Number(t.netPnlUsdt) || 0) < -0.15) {
      dirLosses += 1;
    } else {
      break;
    }
  }
  if (dirLosses >= directionLossStreakLimit && sideSorted[0]) {
    const unlockAt = sideSorted[0].closedAt + directionPauseMinutes * 60 * 1000;
    if (nowTs < unlockAt) {
      const remMin = Math.max(1, Math.ceil((unlockAt - nowTs) / 60000));
      return {
        allowed: false,
        guardType: 'DIRECTION_STREAK',
        minutesRemaining: remMin,
        reason: `Direction StoplossGuard (${dirLosses} убытка подряд в ${side}): направление ${side} на паузе ещё ${remMin} мин.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Prevents stacking 3+ correlated crypto positions in the same direction simultaneously.
 */
export function evaluateSameDirectionCorrelationCap(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  activePositions: Array<{ symbol: string; side: 'LONG' | 'SHORT' }>;
  maxSameDirectionCrypto?: number;
}): { allowed: boolean; reason?: string } {
  const { symbol, side, activePositions, maxSameDirectionCrypto = 2 } = params;
  if (symbol === 'XAUUSDT') return { allowed: true };
  const sameSideCryptoCount = activePositions.filter(
    (p) => p.symbol !== 'XAUUSDT' && p.side === side
  ).length;
  if (sameSideCryptoCount >= maxSameDirectionCrypto) {
    return {
      allowed: false,
      reason: `Анти-корреляция: уже открыто ${sameSideCryptoCount}/${maxSameDirectionCrypto} крипто-позиций в сторону ${side}.`,
    };
  }
  return { allowed: true };
}

/**
 * Dynamic same-direction crypto correlation cap scaled with total slot budget.
 * Strictly caps correlated one-way crypto exposure at <= 3 positions during the day (<= 2 at night)
 * so BTC sell-offs never drag 4–5+ simultaneous LONGs into correlated drawdown.
 */
export function resolveCorrelationCapBySlots(
  maxAllowedOpenPositions: number,
  isNightSession?: boolean
): number {
  if (maxAllowedOpenPositions <= 2) {
    return 1;
  }
  if (isNightSession) {
    return 2;
  }
  if (maxAllowedOpenPositions >= 4) return 3;
  return 2;
}

/**
 * Prevents positions from sitting open 14–40h+ in stagnation and locking up trading slots.
 */
export function evaluateStalePositionExit(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  currentPrice: number;
  openedAt: number;
  nowTs?: number;
  primaryEvent?: MarketEventKey;
}): {
  shouldExit: boolean;
  reason?: string;
  holdHours: number;
  rawProfitPct: number;
} {
  const {
    symbol,
    side,
    entryPrice,
    currentPrice,
    openedAt,
    nowTs = Date.now(),
    primaryEvent,
  } = params;

  const dirSign = side === 'LONG' ? 1 : -1;
  const rawProfitPct =
    entryPrice > 0 ? ((currentPrice - entryPrice) / entryPrice) * dirSign * 100 : 0;
  const holdHours = Math.max(0, (nowTs - (openedAt || nowTs)) / (1000 * 3600));

  // 1. 14h+ flat/near-breakeven stagnation: free slot only when real profit reached (+0.90% .. +1.35%), never micro-TPs
  if (holdHours >= 14 && rawProfitPct >= 0.90 && rawProfitPct <= 1.35) {
    return {
      shouldExit: true,
      reason: `Ротация зависшей позиции ${symbol} (${holdHours.toFixed(1)}ч в зоне +${rawProfitPct.toFixed(2)}%): фиксация прибыли и освобождение слота.`,
      holdHours,
      rawProfitPct,
    };
  }

  // 2. 20h+ counter-event deadweight: exit cleanly only when meaningful profit reached (+0.85% .. +1.25%)
  const isCounterEvent =
    (primaryEvent === 'BULL_EXPANSION' && side === 'SHORT') ||
    (primaryEvent === 'MARKET_FLUSH_SHORT' && side === 'LONG');
  if (holdHours >= 20 && isCounterEvent && rawProfitPct >= 0.85 && rawProfitPct <= 1.25) {
    return {
      shouldExit: true,
      reason: `Ротация контр-трендовой позиции ${symbol} (${holdHours.toFixed(1)}ч против события ${primaryEvent}, +${rawProfitPct.toFixed(2)}%).`,
      holdHours,
      rawProfitPct,
    };
  }

  // 3. 36h+ hard stagnation cap if not in deep DCA recovery
  if (holdHours >= 36 && rawProfitPct > -1.2) {
    return {
      shouldExit: true,
      reason: `Тайм-стоп застоя ${symbol} (${holdHours.toFixed(1)}ч удержания): возврат капитала в оборот.`,
      holdHours,
      rawProfitPct,
    };
  }

  return {
    shouldExit: false,
    holdHours,
    rawProfitPct,
  };
}

/**
 * Enforces directional constraint on specialized strategies (e.g., Bounce-Hunter LONG_ONLY vs Flush-Rider SHORT_ONLY).
 */
export function evaluateStrategyDirectionBias(
  directionBias: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY' | undefined,
  side: 'LONG' | 'SHORT'
): { allowed: boolean; reason?: string } {
  if (directionBias === 'LONG_ONLY' && side === 'SHORT') {
    return { allowed: false, reason: 'Стратегия настроена только на LONG-отскоки/тренд.' };
  }
  if (directionBias === 'SHORT_ONLY' && side === 'LONG') {
    return { allowed: false, reason: 'Стратегия настроена только на SHORT-импульсы.' };
  }
  return { allowed: true };
}

export function resolveDefaultDirectionModeForEvent(primaryEvent: MarketEventKey): AiAllowedDirectionMode {
  if (primaryEvent === 'MARKET_FLUSH_SHORT') return 'SHORT_PREFERRED';
  if (primaryEvent === 'BULL_EXPANSION' || primaryEvent === 'BTC_BOUNCE_REVERSAL') return 'LONG_PREFERRED';
  if (primaryEvent === 'MACRO_DEFENSE') return 'DEFENSE_ONLY';
  return 'BOTH';
}

export interface UnifiedTradePolicyInput {
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategyId: string;
  strategyName: string;
  directionBias?: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY';
  primaryEvent: MarketEventKey;
  aiAllowedDirectionMode?: AiAllowedDirectionMode;
  aiBlockedSymbols?: string[];
  btcEmaTrendBps: number;
  btcVwapDevPct: number;
  macroBlocked: boolean;
  goldAllowed: boolean;
  symbolNewsScore?: number; // [-1 .. +1]
  marketNewsScore?: number; // [-1 .. +1]
  hasCriticalRiskNewsOnSymbol?: boolean;
  criticalRiskTag?: string;
}

export interface UnifiedTradePolicyVerdict {
  allowed: boolean;
  vetoSource?: 'SETTINGS' | 'NEWS' | 'AI_POLICY' | 'RULE';
  reason?: string;
}

/**
 * Hybrid pre-trade decision gate uniting User Settings + Live News Risk/Sentiment + AI Conductor Policy + Trend Rules.
 * Eliminates counter-trend LONG knife-catching during MARKET_FLUSH_SHORT and protects against bad news shocks.
 */
export function evaluateUnifiedTradePolicy(input: UnifiedTradePolicyInput): UnifiedTradePolicyVerdict {
  const {
    symbol,
    side,
    directionBias,
    primaryEvent,
    aiAllowedDirectionMode,
    aiBlockedSymbols = [],
    btcEmaTrendBps,
    btcVwapDevPct,
    macroBlocked,
    goldAllowed,
    symbolNewsScore = 0,
    marketNewsScore = 0,
    hasCriticalRiskNewsOnSymbol = false,
    criticalRiskTag,
  } = input;

  // 1. User Settings Enforcement
  if (!goldAllowed && symbol === 'XAUUSDT') {
    return {
      allowed: false,
      vetoSource: 'SETTINGS',
      reason: 'Настройка пользователя: торговля золотом (XAUUSDT) отключена.',
    };
  }
  if (macroBlocked && symbol !== 'XAUUSDT') {
    return {
      allowed: false,
      vetoSource: 'NEWS',
      reason: 'Макро-новостной блок (ФРС/CPI/NFP): крипто-входы на паузе.',
    };
  }

  // 2. Strategy internal directional constraint
  const dirBiasCheck = evaluateStrategyDirectionBias(directionBias, side);
  if (!dirBiasCheck.allowed) {
    return {
      allowed: false,
      vetoSource: 'RULE',
      reason: dirBiasCheck.reason,
    };
  }

  // 3. News Risk & Sentiment Guard
  if (hasCriticalRiskNewsOnSymbol && symbol !== 'XAUUSDT') {
    return {
      allowed: false,
      vetoSource: 'NEWS',
      reason: `Новостной стоп по ${symbol}: критическая новость риска (${criticalRiskTag || 'HACK/DELIST/SEC'}).`,
    };
  }
  if (symbol !== 'XAUUSDT') {
    if (side === 'LONG' && (symbolNewsScore <= -0.58 || marketNewsScore <= -0.62)) {
      return {
        allowed: false,
        vetoSource: 'NEWS',
        reason: `Новостной фильтр: сильный медвежий фон (монета ${symbolNewsScore.toFixed(2)}, рынок ${marketNewsScore.toFixed(2)}) — LONG ${symbol} запрещён.`,
      };
    }
    if (side === 'SHORT' && symbolNewsScore >= 0.65) {
      return {
        allowed: false,
        vetoSource: 'NEWS',
        reason: `Новостной фильтр: сильный бычий драйвер по ${symbol} (+${symbolNewsScore.toFixed(2)}) — SHORT запрещён.`,
      };
    }
  }

  // 4. AI Conductor Policy & Blocked Symbols
  if (aiBlockedSymbols.includes(symbol)) {
    return {
      allowed: false,
      vetoSource: 'AI_POLICY',
      reason: `ИИ-цензор временно заблокировал ${symbol} на текущий цикл.`,
    };
  }

  const effectiveMode = aiAllowedDirectionMode || resolveDefaultDirectionModeForEvent(primaryEvent);
  const strongBtcRecovery = btcEmaTrendBps >= 5.0 && btcVwapDevPct >= 0.30;
  const strongBtcRollover = btcEmaTrendBps <= -3.5 && btcVwapDevPct <= -0.25;

  if (symbol !== 'XAUUSDT') {
    if (effectiveMode === 'DEFENSE_ONLY') {
      return {
        allowed: false,
        vetoSource: 'AI_POLICY',
        reason: `Политика ИИ (DEFENSE_ONLY): входы в крипту приостановлены на период риска.`,
      };
    }
    if (
      (primaryEvent === 'MARKET_FLUSH_SHORT' || effectiveMode === 'SHORT_PREFERRED') &&
      side === 'LONG' &&
      !strongBtcRecovery
    ) {
      return {
        allowed: false,
        vetoSource: 'AI_POLICY',
        reason: `Защита от ножей (${primaryEvent}/${effectiveMode}): LONG ${symbol} запрещён при слабом BTC (EMA ${btcEmaTrendBps.toFixed(1)} bps, VWAP ${btcVwapDevPct.toFixed(2)}%).`,
      };
    }
    if (
      (primaryEvent === 'BULL_EXPANSION' || effectiveMode === 'LONG_PREFERRED') &&
      side === 'SHORT' &&
      !strongBtcRollover
    ) {
      return {
        allowed: false,
        vetoSource: 'AI_POLICY',
        reason: `Защита по тренду (${primaryEvent}/${effectiveMode}): контртрендовый SHORT ${symbol} запрещён при росте BTC.`,
      };
    }
  }

  // 5. Symmetrical intraday BTC bounce short veto aligned with strongBtcRecovery during flush
  const btcBounceVeto = evaluateBtcBounceShortVeto({
    symbol,
    side,
    btcEmaTrendBps,
    btcVwapDevPct,
    primaryEvent,
    aiAllowedDirectionMode: effectiveMode,
  });
  if (!btcBounceVeto.allowed) {
    return {
      allowed: false,
      vetoSource: 'RULE',
      reason: btcBounceVeto.reason,
    };
  }

  return { allowed: true };
}

export interface CounterTrendDefenseInput {
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  currentPrice: number;
  openedAt: number;
  nowTs?: number;
  primaryEvent: MarketEventKey;
  aiAllowedDirectionMode?: AiAllowedDirectionMode;
  symbolNewsScore?: number;
  marketNewsScore?: number;
  hasCriticalRiskNewsOnSymbol?: boolean;
}

export interface CounterTrendDefenseResult {
  isCounterTrendOrNews: boolean;
  blockDca: boolean;
  shouldExit: boolean;
  reason?: string;
}

/**
 * Protects open positions when AI regime or breaking news shifts against them:
 * 1) Blocks DCA safety-order averaging (SO1/SO2) so losing counter-trend positions never triple margin.
 * 2) If held >= 20m and sitting near breakeven or soft profit (-0.45% .. +1.05%), closes cleanly before a flush deepens.
 *    Deep losses (<-0.45%) are NOT panic-closed and remain protected by the exchange SL.
 */
export function evaluateCounterTrendDefenseExit(input: CounterTrendDefenseInput): CounterTrendDefenseResult {
  const {
    symbol,
    side,
    entryPrice,
    currentPrice,
    openedAt,
    nowTs = Date.now(),
    primaryEvent,
    aiAllowedDirectionMode,
    symbolNewsScore = 0,
    marketNewsScore = 0,
    hasCriticalRiskNewsOnSymbol = false,
  } = input;

  if (symbol === 'XAUUSDT' && !hasCriticalRiskNewsOnSymbol) {
    return { isCounterTrendOrNews: false, blockDca: false, shouldExit: false };
  }

  const effectiveMode = aiAllowedDirectionMode || resolveDefaultDirectionModeForEvent(primaryEvent);
  const fightsRegime =
    ((primaryEvent === 'MARKET_FLUSH_SHORT' || effectiveMode === 'SHORT_PREFERRED') && side === 'LONG') ||
    ((primaryEvent === 'BULL_EXPANSION' || effectiveMode === 'LONG_PREFERRED') && side === 'SHORT');

  const fightsNews =
    hasCriticalRiskNewsOnSymbol ||
    (side === 'LONG' && (symbolNewsScore <= -0.60 || marketNewsScore <= -0.62)) ||
    (side === 'SHORT' && (symbolNewsScore >= 0.65 || marketNewsScore >= 0.65));

  if (!fightsRegime && !fightsNews) {
    return { isCounterTrendOrNews: false, blockDca: false, shouldExit: false };
  }

  const dirSign = side === 'LONG' ? 1 : -1;
  const rawProfitPct = entryPrice > 0 ? ((currentPrice - entryPrice) / entryPrice) * dirSign * 100 : 0;
  const holdMinutes = Math.max(0, (nowTs - (openedAt || nowTs)) / 60000);

  // Never cut normal winning trades (+0.35%..+1.35%): let Stage 1 BE (+1.25%), Stage 2 Trailing (+1.95%), and TP (+2.4%..+3.25%) run.
  // Only unload early on verified critical symbol risk news (hack / delisting / regulatory halt) near breakeven.
  if (
    holdMinutes >= 30 &&
    hasCriticalRiskNewsOnSymbol &&
    rawProfitPct >= -0.45 &&
    rawProfitPct <= 0.65
  ) {
    return {
      isCounterTrendOrNews: true,
      blockDca: true,
      shouldExit: true,
      reason: `Защита по критической новости (${symbol}): досрочная разгрузка ${side} в зоне ${rawProfitPct >= 0 ? '+' : ''}${rawProfitPct.toFixed(2)}% (удержание ${Math.round(holdMinutes)}м).`,
    };
  }

  return {
    isCounterTrendOrNews: true,
    blockDca: true,
    shouldExit: false,
    reason: `Запрет добора ${side} ${symbol}: позиция против режима ${primaryEvent}/новостей (прибыль сопровождается по BE/Трейлу/TP).`,
  };
}

export function buildAiConductorPrompt(
  snapshot: MarketSnapshotForAi,
  strategies: StrategyPerformanceInput[]
): string {
  const rows = strategies.map((s) => ({
    id: s.agentId,
    name: s.name,
    family: s.strategyFamily || 'General',
    bias: s.directionBias || 'BOTH',
    events: s.preferredEvents || [],
    enabled: s.isEnabled,
    trades: s.tradesCount,
    winRate: Number(s.winRatePct.toFixed(1)),
    pf: Number(s.profitFactor.toFixed(2)),
    pnl: Number(s.realizedPnlUsdt.toFixed(2)),
    riskPct: s.riskPerTradePct,
    tpPct: s.targetTpPct,
    thr: s.confidenceThreshold,
  }));

  const newsBlock =
    Array.isArray(snapshot.recentNewsSummary) && snapshot.recentNewsSummary.length > 0
      ? `Свежие новости и сигналы (bias=${(snapshot.newsBiasScore ?? 0).toFixed(2)}): ${JSON.stringify(snapshot.recentNewsSummary.slice(0, 8))}`
      : 'Свежие новости: нейтральный фон без экстренных заголовков.';

  const microBlock = snapshot.microstructureContext
    ? `Микроструктура OKX: режим=${snapshot.microstructureContext.quantRegime}, VPIN=${snapshot.microstructureContext.avgVpin.toFixed(2)}, BTC OI Δ=${snapshot.microstructureContext.btcOiChangePct.toFixed(2)}%, TakerBuy=${(snapshot.microstructureContext.btcTakerBuyRatio * 100).toFixed(0)}%, Ликвидации 15м=$${Math.round(snapshot.microstructureContext.totalLiqUsd15m / 1000)}k.`
    : 'Микроструктура OKX: базовый L2 срез.';

  return [
    'Ты — главный ИИ-дирижёр портфеля алготрейдинговых стратегий OKX.',
    'Используй протокол дебатов "Бык против Медведя + Риск-Вето" строго по числовым метрикам (без домыслов): сначала сопоставь бычьи аргументы (OI, TakerBuy, новости) против медвежьих рисков (VPIN-токсичность, каскады ликвидаций, перекос толпы), затем выбери сфокусированную связку ровно из 3 самых сильных стратегий (без распыления капитала) + 1–2 точечные мутации (TP 2.2–3.4%, риск 0.65–1.05%).',
    `Текущий рынок: ${JSON.stringify({ ...snapshot, recentNewsSummary: undefined })}`,
    microBlock,
    newsBlock,
    `Матрица стратегий: ${JSON.stringify(rows)}`,
    'Правила ответа:',
    '1) Ответь ТОЛЬКО валидным JSON объектом без markdown-обёртки.',
    '2) Формат JSON: {"summary":"краткий синтез дебата Бык vs Медведь (2-3 предложения)","allowedDirectionMode":"BOTH|SHORT_PREFERRED|LONG_PREFERRED|DEFENSE_ONLY","blockedSymbols":[],"activeComboIds":["id1","id2","id3"],"mutations":[{"agentId":"id","reason":"причина","confidenceThresholdDelta":0.01,"riskPerTradePct":0.95,"targetTpPct":2.75}]}',
    '3) В activeComboIds обязательно включи ровно 3 реально существующих agentId из списка выше (без распыления на 4–5+ ботов), строго соответствующих событию primaryEvent и микроструктуре.',
    '4) Поле blockedSymbols оставь пустым [], если по монете нет критических негативных новостей (взлом/делистинг/иск SEC) или явного перекоса толпы >75%. Не блокируй BTCUSDT, ETHUSDT, XAUUSDT без критического риска.',
  ].join('\n');
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function isStrategyCompatibleWithDirection(
  directionBias: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY' | undefined,
  primaryEvent: MarketEventKey,
  allowedDirectionMode?: AiAllowedDirectionMode
): boolean {
  const effectiveMode = allowedDirectionMode || resolveDefaultDirectionModeForEvent(primaryEvent);
  if (directionBias === 'LONG_ONLY' && (effectiveMode === 'SHORT_PREFERRED' || primaryEvent === 'MARKET_FLUSH_SHORT')) {
    return false;
  }
  if (
    directionBias === 'SHORT_ONLY' &&
    (effectiveMode === 'LONG_PREFERRED' ||
      primaryEvent === 'BULL_EXPANSION' ||
      primaryEvent === 'BTC_BOUNCE_REVERSAL')
  ) {
    return false;
  }
  return true;
}

export function parseAiConductorResponse(
  rawText: string,
  strategies: StrategyPerformanceInput[],
  snapshot: MarketSnapshotForAi,
  meta: {
    modelUsed: string;
    latencyMs: number;
    nowTs?: number;
    source?: AiDecisionSource;
  }
): AiConductorDecision | null {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    const strategyById = new Map(strategies.map((s) => [s.agentId, s]));
    const validIds = new Set(strategies.map((s) => s.agentId));

    const validDirectionModes = new Set<AiAllowedDirectionMode>([
      'BOTH',
      'SHORT_PREFERRED',
      'LONG_PREFERRED',
      'DEFENSE_ONLY',
    ]);
    const allowedDirectionMode: AiAllowedDirectionMode =
      typeof parsed.allowedDirectionMode === 'string' &&
      validDirectionModes.has(parsed.allowedDirectionMode as AiAllowedDirectionMode)
        ? (parsed.allowedDirectionMode as AiAllowedDirectionMode)
        : resolveDefaultDirectionModeForEvent(snapshot.primaryEvent);

    const rawValidComboIds: string[] = Array.isArray(parsed.activeComboIds)
      ? Array.from(
          new Set(
            parsed.activeComboIds
              .map((x: unknown) => String(x || '').trim())
              .filter((id: string) => validIds.has(id))
          )
        ) as string[]
      : [];

    if (rawValidComboIds.length < 2) {
      return null;
    }

    // Filter out strategies whose hard directionBias opposes the active regime/direction policy
    const comboIds: string[] = rawValidComboIds
      .filter((id) => {
        const strat = strategyById.get(id);
        return isStrategyCompatibleWithDirection(strat?.directionBias, snapshot.primaryEvent, allowedDirectionMode);
      })
      .slice(0, 3);

    const minComboTarget = Math.min(3, strategies.length);
    if (comboIds.length < minComboTarget) {
      const ranked = rankStrategiesForSnapshot(snapshot, strategies, allowedDirectionMode);
      for (const candidate of ranked) {
        if (comboIds.length >= minComboTarget) break;
        if (
          !comboIds.includes(candidate.agentId) &&
          isStrategyCompatibleWithDirection(candidate.directionBias, snapshot.primaryEvent, allowedDirectionMode)
        ) {
          comboIds.push(candidate.agentId);
        }
      }
      for (const candidate of ranked) {
        if (comboIds.length >= minComboTarget) break;
        if (!comboIds.includes(candidate.agentId)) {
          comboIds.push(candidate.agentId);
        }
      }
    }

    const anchorSymbols = new Set(['BTCUSDT', 'ETHUSDT', 'XAUUSDT']);
    const criticalSet = new Set((snapshot.criticalRiskSymbols || []).map((s) => s.toUpperCase()));
    const justifiedBlockSet = new Set<string>([
      ...criticalSet,
      ...(snapshot.crowdedSymbols || []).map((c) => String(c).split(/\s+/)[0].toUpperCase()),
      ...(snapshot.recentNewsSummary || [])
        .filter((n) => n.sentiment === 'BEARISH')
        .map((n) => String(n.symbol || '').toUpperCase()),
    ]);
    const hasRiskContext =
      Array.isArray(snapshot.recentNewsSummary) || Array.isArray(snapshot.criticalRiskSymbols);

    const blockedSymbols: string[] = Array.isArray(parsed.blockedSymbols)
      ? Array.from(
          new Set(
            parsed.blockedSymbols
              .map((s: unknown) => String(s || '').toUpperCase().trim())
              .filter((s: string) => {
                if (!s.endsWith('USDT') || s.length < 6) return false;
                if (anchorSymbols.has(s) && !criticalSet.has(s)) return false;
                if (hasRiskContext && !justifiedBlockSet.has(s)) return false;
                return true;
              })
          )
        ).slice(0, 3) as string[]
      : [];

    // Guard LLM mutations identically to deterministic fallback:
    // prevent repeated +0.01 threshold bumps when a strategy has 0 trades or no new closed trades since lastMutatedAt.
    const mutations: StrategyMutationAction[] = Array.isArray(parsed.mutations)
      ? parsed.mutations
          .filter((m: any) => {
            if (!m) return false;
            const agentId = String(m.agentId || '');
            const strat = strategyById.get(agentId);
            if (!strat) return false;
            if (strat.tradesCount <= 0) return false;
            const hasNewTradesSinceMutation =
              !strat.lastMutatedAt ||
              (typeof strat.latestTradeClosedAt === 'number' && strat.latestTradeClosedAt > strat.lastMutatedAt);
            return hasNewTradesSinceMutation;
          })
          .slice(0, 4)
          .map((m: any) => ({
            agentId: String(m.agentId),
            reason: String(m.reason || 'Адаптация по результатам сделок').slice(0, 140),
            confidenceThresholdDelta:
              typeof m.confidenceThresholdDelta === 'number'
                ? clampNum(m.confidenceThresholdDelta, -0.03, 0.03)
                : undefined,
            riskPerTradePct:
              typeof m.riskPerTradePct === 'number'
                ? Number(clampNum(m.riskPerTradePct, 0.65, 1.05).toFixed(2))
                : undefined,
            targetTpPct:
              typeof m.targetTpPct === 'number'
                ? Number(clampNum(m.targetTpPct, 2.2, 3.5).toFixed(2))
                : undefined,
            atrMultiplier:
              typeof m.atrMultiplier === 'number'
                ? Number(clampNum(m.atrMultiplier, 1.2, 1.85).toFixed(2))
                : undefined,
          }))
      : [];

    const summary =
      typeof parsed.summary === 'string' && parsed.summary.trim().length > 10
        ? parsed.summary.trim().slice(0, 420)
        : `ИИ активировал связку из ${comboIds.length} стратегий (${allowedDirectionMode}) под событие «${snapshot.eventLabelRu}».`;

    return {
      timestamp: meta.nowTs ?? Date.now(),
      source: meta.source || 'OLLAMA_AI',
      modelUsed: meta.modelUsed,
      latencyMs: meta.latencyMs,
      primaryEvent: snapshot.primaryEvent,
      eventLabelRu: snapshot.eventLabelRu,
      summary,
      allowedDirectionMode,
      blockedSymbols,
      activeComboIds: comboIds,
      mutations,
    };
  } catch {
    return null;
  }
}

export function rankStrategiesForSnapshot(
  snapshot: MarketSnapshotForAi,
  strategies: StrategyPerformanceInput[],
  allowedDirectionMode?: AiAllowedDirectionMode
): StrategyPerformanceInput[] {
  return [...strategies].sort((a, b) => {
    const aCompat = isStrategyCompatibleWithDirection(a.directionBias, snapshot.primaryEvent, allowedDirectionMode) ? 1 : 0;
    const bCompat = isStrategyCompatibleWithDirection(b.directionBias, snapshot.primaryEvent, allowedDirectionMode) ? 1 : 0;
    if (aCompat !== bCompat) return bCompat - aCompat;

    const aEventMatch = (a.preferredEvents || []).includes(snapshot.primaryEvent) ? 2.5 : 0;
    const bEventMatch = (b.preferredEvents || []).includes(snapshot.primaryEvent) ? 2.5 : 0;
    const aSecMatch = (a.preferredEvents || []).some((e) => snapshot.secondaryEvents.includes(e)) ? 0.8 : 0;
    const bSecMatch = (b.preferredEvents || []).some((e) => snapshot.secondaryEvents.includes(e)) ? 0.8 : 0;

    let aBiasScore = 0;
    let bBiasScore = 0;
    if (snapshot.primaryEvent === 'BTC_BOUNCE_REVERSAL' || snapshot.primaryEvent === 'BULL_EXPANSION') {
      if (a.directionBias === 'SHORT_ONLY') aBiasScore -= 3.5;
      if (b.directionBias === 'SHORT_ONLY') bBiasScore -= 3.5;
      if (a.directionBias === 'LONG_ONLY') aBiasScore += 1.4;
      if (b.directionBias === 'LONG_ONLY') bBiasScore += 1.4;
    } else if (snapshot.primaryEvent === 'MARKET_FLUSH_SHORT') {
      if (a.directionBias === 'LONG_ONLY') aBiasScore -= 3.5;
      if (b.directionBias === 'LONG_ONLY') bBiasScore -= 3.5;
      if (a.directionBias === 'SHORT_ONLY') aBiasScore += 2.2;
      if (b.directionBias === 'SHORT_ONLY') bBiasScore += 2.2;
    }

    const aPerf = a.tradesCount > 0 ? a.profitFactor * 0.6 + a.realizedPnlUsdt * 0.3 : 0.7;
    const bPerf = b.tradesCount > 0 ? b.profitFactor * 0.6 + b.realizedPnlUsdt * 0.3 : 0.7;
    return bEventMatch + bSecMatch + bBiasScore + bPerf - (aEventMatch + aSecMatch + aBiasScore + aPerf);
  });
}

export function applyDeterministicEvolutionFallback(
  snapshot: MarketSnapshotForAi,
  strategies: StrategyPerformanceInput[],
  meta?: { modelUsed?: string; latencyMs?: number; nowTs?: number }
): AiConductorDecision {
  const allowedDirectionMode = resolveDefaultDirectionModeForEvent(snapshot.primaryEvent);
  const ranked = rankStrategiesForSnapshot(snapshot, strategies, allowedDirectionMode);

  const activeComboIds = ranked.slice(0, 3).map((s) => s.agentId);

  const mutations: StrategyMutationAction[] = [];
  for (const s of strategies) {
    // Only mutate when a strategy has new closed trades since its previous mutation (prevents runaway loops on old losses)
    const hasNewTradesSinceMutation =
      !s.lastMutatedAt ||
      (typeof s.latestTradeClosedAt === 'number' && s.latestTradeClosedAt > s.lastMutatedAt);
    if (!hasNewTradesSinceMutation) continue;

    if (s.tradesCount >= 2 && (s.realizedPnlUsdt < -0.8 || s.winRatePct < 45)) {
      mutations.push({
        agentId: s.agentId,
        reason: `Просадка (${s.realizedPnlUsdt.toFixed(2)} USDT, WR ${s.winRatePct.toFixed(0)}%): повышаем порог входа, снижаем риск и поджимаем TP ближе к рынку.`,
        confidenceThresholdDelta: 0.02,
        riskPerTradePct: Number(clampNum(s.riskPerTradePct - 0.1, 0.7, 1.0).toFixed(2)),
        targetTpPct: Number(clampNum(s.targetTpPct - 0.15, 2.25, 3.2).toFixed(2)),
      });
    } else if (s.tradesCount >= 2 && s.realizedPnlUsdt > 0.5 && s.winRatePct >= 65) {
      mutations.push({
        agentId: s.agentId,
        reason: `Лидер по результату (+${s.realizedPnlUsdt.toFixed(2)} USDT, WR ${s.winRatePct.toFixed(0)}%): закрепляем оптимальный R:R.`,
        targetTpPct: Number(clampNum(s.targetTpPct + 0.1, 2.35, 3.3).toFixed(2)),
      });
    }
    if (mutations.length >= 3) break;
  }

  const activeNames = ranked
    .slice(0, 3)
    .map((s) => s.name.split('·')[0].trim())
    .join(', ');

  return {
    timestamp: meta?.nowTs ?? Date.now(),
    source: 'QUANT_FALLBACK',
    modelUsed: meta?.modelUsed || 'quant-rule-fallback',
    latencyMs: meta?.latencyMs ?? 0,
    primaryEvent: snapshot.primaryEvent,
    eventLabelRu: snapshot.eventLabelRu,
    summary: `Событие «${snapshot.eventLabelRu}» (${allowedDirectionMode}, BTC ${snapshot.btcChange24hPct >= 0 ? '+' : ''}${snapshot.btcChange24hPct.toFixed(1)}%, широта ${snapshot.marketBreadthPct.toFixed(0)}%). Выбрана сфокусированная связка из 3 стратегий: ${activeNames}.${mutations.length > 0 ? ` Скорректировано стратегий: ${mutations.length}.` : ''}`,
    allowedDirectionMode,
    blockedSymbols: [],
    activeComboIds,
    mutations,
  };
}

export function applyConductorDecisionToAgents<
  T extends {
    agentId: string;
    name: string;
    isEnabled?: boolean;
    riskPerTradePct?: number;
    targetTpPct?: number;
    tpSlRatio?: number;
    mutationCount?: number;
    lastMutatedReason?: string;
    lastMutatedAt?: number;
    brain?: BotBrainState;
  }
>(agents: T[], decision: AiConductorDecision): { updatedCount: number; mutatedIds: string[] } {
  const comboSet = new Set(decision.activeComboIds);
  const mutationMap = new Map(decision.mutations.map((m) => [m.agentId, m]));
  let updatedCount = 0;
  const mutatedIds: string[] = [];

  for (const agent of agents) {
    const shouldEnable = comboSet.has(agent.agentId);
    if (agent.isEnabled !== shouldEnable) {
      agent.isEnabled = shouldEnable;
      updatedCount++;
    }

    const mut = mutationMap.get(agent.agentId);
    if (!mut && agent.brain) {
      if (agent.brain.confidenceThreshold > 0.29) {
        agent.brain.confidenceThreshold = 0.29;
        updatedCount++;
      } else if (agent.brain.confidenceThreshold < 0.25) {
        agent.brain.confidenceThreshold = 0.26;
        updatedCount++;
      }
    }
    if (mut) {
      if (!agent.brain) continue;
      if (typeof mut.confidenceThresholdDelta === 'number') {
        agent.brain.confidenceThreshold = Number(
          clampNum(agent.brain.confidenceThreshold + mut.confidenceThresholdDelta, 0.25, 0.29).toFixed(3)
        );
      } else if (agent.brain.confidenceThreshold > 0.29) {
        agent.brain.confidenceThreshold = 0.29;
      } else if (agent.brain.confidenceThreshold < 0.25) {
        agent.brain.confidenceThreshold = 0.26;
      }
      if (typeof mut.riskPerTradePct === 'number') {
        agent.riskPerTradePct = Number(clampNum(mut.riskPerTradePct, 0.65, 1.05).toFixed(2));
      }
      if (typeof mut.targetTpPct === 'number') {
        agent.targetTpPct = Number(clampNum(mut.targetTpPct, 2.2, 3.5).toFixed(2));
        agent.tpSlRatio = Number(clampNum(agent.targetTpPct / 1.45, 1.4, 2.4).toFixed(1));
      }
      if (typeof mut.atrMultiplier === 'number') {
        agent.brain.atrMultiplier = Number(clampNum(mut.atrMultiplier, 1.2, 1.85).toFixed(2));
      }
      if (mut.weightShift) {
        agent.brain.weights = normalizeWeights({
          obiWeight: agent.brain.weights.obiWeight + (mut.weightShift.obiWeight || 0),
          momentumWeight: agent.brain.weights.momentumWeight + (mut.weightShift.momentumWeight || 0),
          vwapWeight: agent.brain.weights.vwapWeight + (mut.weightShift.vwapWeight || 0),
          sentimentWeight: agent.brain.weights.sentimentWeight + (mut.weightShift.sentimentWeight || 0),
        });
      }
      agent.mutationCount = (agent.mutationCount || 0) + 1;
      agent.lastMutatedReason = mut.reason;
      agent.lastMutatedAt = decision.timestamp;
      mutatedIds.push(agent.agentId);
      updatedCount++;
    }
  }

  return { updatedCount, mutatedIds };
}
