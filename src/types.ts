export type ExecutionMode = 'LIVE'; // single mode: SHADOW removed

export type ExchangeId = 'BYBIT' | 'OKX';

export interface SystemHealth {
  status: string;
  mode: ExecutionMode;
  activeExchange?: ExchangeId;
  okxDemoTrading?: boolean;
  okxKeysConfigured?: boolean;
  okxPosMode?: 'net_mode' | 'long_short_mode';
  okxAccountEquityUsdt?: number;
  okxAvailableBalanceUsdt?: number;
  runtimePhase?: 'RECOVERY' | 'READY' | 'DEGRADED';
  dcaEnabled?: false;
  okxMarketDataHealthy?: boolean;
  okxInstrumentCatalogVerified?: boolean;
  lastRecoveryAt?: number | null;
  orphanedPositionsCount?: number;
  orphanedSymbols?: string[];
  unverifiedProtectionSymbols?: string[];
  exchangeOrdersCount?: number;
  virtualPortfoliosCount?: number;
  activeOwnershipCount?: number;
  shadowCandidatesCount?: number;
  mtfServiceReady?: boolean;
  totalOpenStopRiskPct?: number;
  killSwitchPolicy?: 'BLOCK_NEW_ENTRIES_ONLY' | 'EMERGENCY_CLOSE_AND_BLOCK';
  riskEventsCount?: number;
  systemRecoveryLog?: Array<{
    timestamp: number;
    phase: 'RECOVERY' | 'READY' | 'DEGRADED';
    okxSynced: boolean;
    instrumentCatalogVerified: boolean;
    matchedPositionsCount: number;
    orphanedExchangePositions: string[];
    missingLocalPositions: string[];
    note: string;
  }>;
  isKillSwitchActive: boolean;
  killSwitchTriggerReason: string | null;
  capitalUsdt: number;
  tradingCapitalCapUsdt?: number | null;
  nightModeEnabled?: boolean;
  sessionProfile?: {
    mskHour: number;
    mskMinute: number;
    mskTimeLabel: string;
    sessionKey: 'UTC_ROLLOVER_WINDOW' | 'NIGHT_ASIA' | 'DAY_EU_US';
    sessionLabel: string;
    isNightSession: boolean;
    isRolloverWindow: boolean;
    nightModeEnabled: boolean;
    maxSpreadBpsLimit: number;
    riskMultiplier: number;
    maxConcurrentPositionsCap: number | null;
  };
  macroGuardEnabled?: boolean;
  macroWindowStatus?: {
    macroGuardEnabled: boolean;
    isBlocked: boolean;
    activeEventTitle: string | null;
    activeWindowLabel: string | null;
    minutesRemaining: number;
    etTimeLabel: string;
    mskTimeLabel: string;
    nextScheduledLabel: string;
  };
  crowdGuardEnabled?: boolean;
  maxCrowdSharePct?: number;
  crowdRatioSnapshot?: Array<{
    symbol: string;
    ratio: number;
    longSharePct: number;
    shortSharePct: number;
    crowdedSide: 'LONG' | 'SHORT' | 'BALANCED';
  }>;
  goldTradingEnabled?: boolean;
  rolling24hPnlUsdt: number;
  drawdownPct: number;
  totalRealizedPnlUsdt: number;
  pings: { bybit: number; okx: number; mexc: number };
  nodes: {
    nodeA: { name: string; vcpu0_status: string; vcpu1_status: string; ram_mb: number; ram_limit_mb: number; shm_buffer_kb: number };
    nodeB: { name: string; status: string; sync_limit_mbps: number; last_export_sha: string };
    nodeC: { name: string; status: string; models: string[]; active_account_idx: number };
    nodeD: { name: string; status: string; provider: string };
    nodeE: { name: string; status: string; cron_interval: string; dead_man_failures: number };
  };
  activePositionsCount: number;
  activeLimitOrdersCount: number;
  activeBotProfile?: {
    id: 'SAFE' | 'BALANCED' | 'ACTIVE' | 'CUSTOM';
    label: string;
    riskPerTradePct: number;
    leverage: number;
    tpSlRatio: number;
    botTradingEnabled: boolean;
  };
  quantRegime?: {
    state: 'QUIET_TREND' | 'CHOP_SIDEWAYS' | 'LIQUIDATION_CHAOS';
    labelRu: string;
    avgVpin: number;
  };
  microstructureSummary?: {
    btcOiChangePct: number;
    btcTakerBuyRatio: number;
    btcQuadrant: string;
    btcOfiNormalized: number;
    btcVampBiasBps: number;
    totalLiqUsd15m: number;
    updatedAt: number;
  };
  metaFilterStats?: {
    totalEvaluated: number;
    passedCount: number;
    rejectedCount: number;
    lastRejectReason?: string;
    lastMetaProbability?: number;
  };
  makerExecutionStats?: {
    makerFillsCount: number;
    takerFallbacksCount: number;
    directMarketCount: number;
    estimatedFeeSavedUsdt: number;
  };
  shadowLabSummary?: {
    openShadowPositionsCount: number;
    shadowTradesCount: number;
    shadowNetPnlUsdt: number;
  };
}

export const DEFAULT_SYSTEM_HEALTH: SystemHealth = {
  status: 'ONLINE',
  mode: 'LIVE',
  activeExchange: 'OKX',
  okxDemoTrading: true,
  okxKeysConfigured: false,
  okxPosMode: 'net_mode',
  runtimePhase: 'RECOVERY',
  dcaEnabled: false,
  okxMarketDataHealthy: true,
  okxInstrumentCatalogVerified: false,
  lastRecoveryAt: null,
  orphanedPositionsCount: 0,
  orphanedSymbols: [],
  unverifiedProtectionSymbols: [],
  exchangeOrdersCount: 0,
  systemRecoveryLog: [],
  isKillSwitchActive: false,
  killSwitchTriggerReason: null,
  capitalUsdt: 10,
  rolling24hPnlUsdt: 0,
  drawdownPct: 0,
  totalRealizedPnlUsdt: 0,
  pings: { bybit: 24, okx: 32, mexc: 35 },
  nodes: {
    nodeA: {
      name: 'Node A: web-app-prod (Cloud.ru ru.AZ-1)',
      vcpu0_status: 'HEALTHY',
      vcpu1_status: 'HEALTHY',
      ram_mb: 480,
      ram_limit_mb: 4096,
      shm_buffer_kb: 512,
    },
    nodeB: {
      name: 'Node B: Модуль калибровки весов',
      status: 'STANDBY',
      sync_limit_mbps: 5.0,
      last_export_sha: '9f7b9a9e49a248fc...',
    },
    nodeC: {
      name: 'Node C: Поток сигналов',
      status: 'READY',
      models: ['regex-filter', 'sentiment-index'],
      active_account_idx: 1,
    },
    nodeD: {
      name: 'Node D: Индексатор стакана L2',
      status: 'ACTIVE',
      provider: 'Квантовый L2-анализатор',
    },
    nodeE: {
      name: 'Node E: Cloudflare Shield',
      status: 'WATCHING',
      cron_interval: '60s',
      dead_man_failures: 0,
    },
  },
  activePositionsCount: 0,
  activeLimitOrdersCount: 0,
  activeBotProfile: {
    id: 'BALANCED',
    label: 'Сбалансированный (1.5% · 10x)',
    riskPerTradePct: 1.5,
    leverage: 10,
    tpSlRatio: 1.8,
    botTradingEnabled: true,
  },
};

export interface OrderbookItem {
  price: number;
  qty: number;
  total?: number;
}

export interface OrderbookData {
  timestamp: number;
  seqId: number;
  bids: OrderbookItem[];
  asks: OrderbookItem[];
}

export interface ScreenerPair {
  symbol: string;
  turnover24h: number;
  spreadBps: number;
  atrPct: number;
  status: 'READY' | 'WARMING_UP' | 'TREND';
  price: number;
  priceChangePct?: number;
  trendDirection?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  isTrendHot?: boolean;
}

export interface Position {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryVwap: number;
  currentPrice: number;
  unrealizedPnl: number;
  leverage: number;
  marginType: string;
  mode: ExecutionMode;
  exchange?: ExchangeId;
  okxDemo?: boolean;
  slPrice: number;
  tpGrid: { price: number; qty: number }[];
  safetyOrders?: {
    stepIndex: number;
    triggerPrice: number;
    qty: number;
    stepPctFromEntry: number;
    filled: boolean;
    filledAt?: number;
    fillPrice?: number;
  }[];
  tpTargetPct?: number;
  fundingPaid: number;
  openedAt: number;
  botId?: string;
  botName?: string;
  virtualPortfolioId?: string;
  mtfSummary?: {
    globalMacroBias: string;
    primaryTrend4h: string;
    structure1h: string;
    setup15m: string;
    confirm5m: string;
    alignmentScore: number;
  };
  isBreakEven?: boolean;
  isTrailing?: boolean;
  /** Stop price at entry: anchors the 1R distance for BE (+1R) and trailing (+1.5R) rules. */
  initialSlPrice?: number;
}

export interface BotLogEntry {
  id: string;
  timestamp: number;
  botId: string;
  botName: string;
  action: 'ORDER_OPEN' | 'TP_HIT' | 'SL_HIT' | 'SCAN_PASS' | 'RISK_GUARD' | 'MANUAL_CLOSE' | 'LIMIT_FILL';
  symbol: string;
  side?: 'LONG' | 'SHORT';
  price?: number;
  pnl?: number;
  message: string;
  rttMs: number;
}

export interface LimitOrder {
  id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  limitPrice: number;
  qty: number;
  queueAheadQty: number;
  volumeSincePlacement: number;
  status: string;
  createdTs: number;
}

export type NewsSourceType = 'TELEGRAM' | 'RSS' | 'TWITTER' | 'EXCHANGE_ANN';

export interface ChannelItem {
  channelId: number;
  title: string;
  username: string;
  sourceType?: NewsSourceType;
  category?: string;
  influenceWeight?: number;
  isEnabled?: boolean;
  lastSignalText?: string;
  lastParsedAt?: number;
  status: 'QUARANTINE' | 'APPROVED' | 'BANNED';
  trustScore: number;
  scamEditCount: number;
  totalSignals: number;
  winRateShadow: number;
  profitFactor: number;
  maxDrawdownPct: number;
  daysInQuarantine: number;
}

export interface ParsedNewsFeedItem {
  id: string;
  channelId: number;
  sourceTitle: string;
  sourceHandle: string;
  sourceType: NewsSourceType;
  timestamp: number;
  rawText: string;
  symbol: string;
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  sentimentScore: number;
  impactWeight: number;
  dataSource?: 'LIVE_TELEGRAM_WEB' | 'LIVE_BYBIT_API' | 'LIVE_RSS_FEED' | 'L2_ORDERBOOK_SIGNAL';
  sourceUrl?: string;
  extractedSetup?: {
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    stopLoss: number;
    tp1: number;
  };
}

export interface BotFeatureWeights {
  obiWeight: number;
  momentumWeight: number;
  vwapWeight: number;
  sentimentWeight: number;
}

export interface RewardHistoryPoint {
  timestamp: number;
  label: string;
  reward: number;
  cumulativeReward: number;
  sha256: string;
}

export interface BotBrainState {
  weights: BotFeatureWeights;
  lastWeightDelta: BotFeatureWeights;
  confidenceThreshold: number;
  learningRate: number;
  atrMultiplier: number;
  maxSpreadBps: number;
  epochsTrained: number;
  onlineUpdatesCount: number;
  cumulativeReward: number;
  lastTrainedAt: number;
  rewardHistory: RewardHistoryPoint[];
}

export interface XaiDecisionRecord {
  id: string;
  timestamp: number;
  botId: string;
  botName: string;
  engineType: string;
  symbol: string;
  action: 'LONG' | 'SHORT' | 'SKIP';
  entryPrice: number;
  compositeScore: number;
  confidenceThreshold: number;
  atrPct: number;
  slDistancePct: number;
  spreadBps: number;
  factors: {
    obi: number;
    rsi14: number;
    emaTrendBps: number;
    vwapDevPct: number;
    sentiment: number;
  };
  contributions: {
    obi: number;
    momentum: number;
    vwap: number;
    sentiment: number;
  };
  reasonSummary: string;
  positionId?: string;
  virtualPortfolioId?: string;
  mtfSummary?: {
    globalMacroBias: string;
    primaryTrend4h: string;
    structure1h: string;
    setup15m: string;
    confirm5m: string;
    alignmentScore: number;
  };
  rlOutcome?: {
    closedAt: number;
    exitReason: string;
    netPnlUsdt: number;
    reward: number;
    weightDelta: BotFeatureWeights;
    newThreshold: number;
  };
}

export type MarketEventKey =
  | 'BTC_BOUNCE_REVERSAL'
  | 'MARKET_FLUSH_SHORT'
  | 'BULL_EXPANSION'
  | 'LOW_VOL_RANGE'
  | 'CROWD_EUPHORIA_COUNTER'
  | 'MACRO_DEFENSE'
  | 'NIGHT_ASIA_SAFE';

export type AiAllowedDirectionMode = 'BOTH' | 'SHORT_PREFERRED' | 'LONG_PREFERRED' | 'DEFENSE_ONLY';

export interface MarketNewsSummaryItem {
  source: string;
  symbol: string;
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  headline: string;
}

export interface PolicyEvaluationStats {
  totalChecks: number;
  allowedCount: number;
  blockedByAiPolicy: number;
  blockedByNews: number;
  blockedByRules: number;
  blockedBySettings: number;
  lastBlockedReason?: string;
  lastBlockedAt?: number;
}

export interface RecalibrationStats {
  cutoffTs: number;
  sinceLabel: string;
  tradesCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlUsdt: number;
}

export interface StrategyMutationRecord {
  agentId: string;
  reason: string;
  confidenceThresholdDelta?: number;
  riskPerTradePct?: number;
  targetTpPct?: number;
  atrMultiplier?: number;
}

export interface AiConductorDecisionItem {
  timestamp: number;
  source: 'OLLAMA_AI' | 'GEMINI_AI' | 'GIGACHAT_AI' | 'ZHIPU_AI' | 'GROQ_AI' | 'OPENROUTER_AI' | 'QUANT_FALLBACK';
  modelUsed: string;
  latencyMs: number;
  primaryEvent: MarketEventKey;
  eventLabelRu: string;
  summary: string;
  allowedDirectionMode?: AiAllowedDirectionMode;
  blockedSymbols?: string[];
  activeComboIds: string[];
  mutations: StrategyMutationRecord[];
}

export interface AiConductorStatusPayload {
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt: number | null;
  currentEvent: MarketEventKey;
  currentEventLabelRu: string;
  secondaryEvents: MarketEventKey[];
  allowedDirectionMode: AiAllowedDirectionMode;
  blockedSymbols: string[];
  newsContext: {
    marketNewsScore: number;
    freshCount6h: number;
    criticalRiskSymbols: string[];
    summaryItems: MarketNewsSummaryItem[];
  };
  policyStats: PolicyEvaluationStats;
  recalibrationStats: RecalibrationStats;
  activeComboIds: string[];
  totalStrategiesCount: number;
  latestDecision: AiConductorDecisionItem | null;
  history: AiConductorDecisionItem[];
}

export interface AgentItem {
  agentId: string;
  name: string;
  engineType: string;
  strategyFamily?: string;
  preferredEvents?: MarketEventKey[];
  directionBias?: 'BOTH' | 'LONG_ONLY' | 'SHORT_ONLY';
  mode: 'SHADOW' | 'QUARANTINE' | 'LIVE' | 'DISABLED';
  sha256: string;
  tradesCount: number;
  profitFactor: number;
  sharpeRatio: number;
  maxDrawdownPct: number;
  virtualBalance: number;
  liveAllocation: number;
  isEnabled?: boolean;
  riskPerTradePct?: number;
  leverage?: number;
  allowedSymbols?: string[];
  dynamicScreenerScan?: boolean;
  tpSlRatio?: number;
  targetTpPct?: number;
  maxConcurrentPositions?: number;
  autoMarketAdaptationEnabled?: boolean;
  lastAutoAdaptedAt?: number;
  currentRegime?: string;
  mutationCount?: number;
  lastMutatedReason?: string;
  lastMutatedAt?: number;
  brain?: BotBrainState;
}

export interface MarketTrendAuditResult {
  timestamp: number;
  regime: 'ALT_SEASON_EXPANSION' | 'MARKET_WIDE_DUMP' | 'SELECTIVE_PUMPS' | 'STRONG_BULL' | 'STRONG_BEAR' | 'HIGH_VOLATILITY' | 'RANGE_CHOP';
  regimeTitle: string;
  regimeSummary: string;
  totalPairsScanned: number;
  advancersCount: number;
  declinersCount: number;
  marketBreadthPct: number;
  topGainers: Array<{ symbol: string; priceChangePct: number; turnover24h: number; atrPct: number; price: number }>;
  topLosers: Array<{ symbol: string; priceChangePct: number; turnover24h: number; atrPct: number; price: number }>;
  topTrendingSymbols: string[];
  btcChange24hPct: number;
  ethChange24hPct: number;
  solChange24hPct: number;
  avgAtrPct: number;
  isRetrainingRecommended: boolean;
  retrainingReason: string;
  hoursSinceLastTrain: number;
  recommendedCommand: string;
  autoAdaptationActive?: boolean;
  lastAutoAdaptedAt?: number;
}

export interface PersistenceStatus {
  enabled: boolean;
  storageFile: string;
  lastSavedAt: number;
  recordsCount: number;
}

export interface TelegramSubscriber {
  chatId: string;
  username?: string;
  firstName?: string;
  type: 'private' | 'group' | 'supergroup' | 'channel' | 'manual';
  connectedAt: number;
  lastInteractionAt: number;
  dndUntil?: number | null;
}

export interface TelegramNotificationToggles {
  notifyOnOpen: boolean;
  notifyOnScaleOut: boolean;
  notifyOnClose: boolean;
  notifyOnKillSwitch: boolean;
  notifyOnAiTrain: boolean;
  notifyOnSignals: boolean;
}

export interface TelegramDispatchedMessage {
  id: string;
  timestamp: number;
  category: 'OPEN' | 'SCALE_OUT' | 'CLOSE' | 'KILL_SWITCH' | 'AI_TRAIN' | 'SIGNAL' | 'TEST' | 'COMMAND_REPLY';
  title: string;
  textPreview: string;
  symbol?: string;
  deliveredCount: number;
  status: 'DELIVERED' | 'QUEUED_NO_CHAT_ID' | 'API_ERROR';
  errorText?: string;
}

export interface TelegramBotStatus {
  enabled: boolean;
  botUsername: string;
  maskedToken: string;
  hasToken: boolean;
  verified: boolean;
  botId?: number;
  botFirstName?: string;
  chatId?: string;
  lastCheckedAt: number;
  lastError?: string | null;
  dndUntil?: number | null;
  dndActive?: boolean;
  dndRemainingSeconds?: number;
  profileSanitizedAt?: number;
  subscribers: TelegramSubscriber[];
  toggles: TelegramNotificationToggles;
  recentMessages: TelegramDispatchedMessage[];
}

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  metadata?: {
    model?: string;
    tokens?: number;
    latencyMs?: number;
    contextIncluded?: boolean;
    analyticsType?: 'portfolio' | 'trends' | 'bots' | 'risk' | 'system' | 'general';
    suggestedFollowUps?: string[];
  };
}

export interface AiQuickPrompt {
  id: string;
  category: 'Аналитика' | 'Рынок и Тренды' | 'Нейро-Боты' | 'Риск-Контроль' | 'Архитектура';
  icon: string;
  title: string;
  prompt: string;
  description: string;
}

export interface GitCommitItem {
  hash: string;
  author: string;
  relativeTime: string;
  message: string;
  date?: string;
}

export interface GitHubSyncStatus {
  repoUrl: string;
  branch: string;
  currentCommit: GitCommitItem;
  remoteCommit?: GitCommitItem;
  isUpToDate: boolean;
  commitsBehind: number;
  commitsAhead: number;
  isClean: boolean;
  recentCommits: GitCommitItem[];
  incomingCommits: GitCommitItem[];
  lastCheckedAt: number;
  autoSyncEnabled: boolean;
  error?: string | null;
}

export type NotificationSeverity = 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL';
export type NotificationCategory =
  | 'TRADE'
  | 'TRADE_OPEN'
  | 'SCALE_OUT'
  | 'TAKE_PROFIT'
  | 'CLOSE'
  | 'TRADE_CLOSE'
  | 'STOP_LOSS'
  | 'AI_TRAIN'
  | 'SYSTEM_UPDATE'
  | 'KILL_SWITCH'
  | 'RISK_FIREWALL'
  | 'RISK_ALERT'
  | 'TELEGRAM'
  | 'TEST';

export interface AppNotification {
  id: string;
  timestamp: number;
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  symbol?: string;
  botName?: string;
  pnl?: number;
  readInApp: boolean;
  readInAppAt?: number;
  telegramStatus: 'PENDING_DELAY' | 'DELIVERED' | 'DISMISSED' | 'DIRECT_SENT';
  telegramDeliverAt?: number;
  deliveredToTelegramAt?: number;
}
