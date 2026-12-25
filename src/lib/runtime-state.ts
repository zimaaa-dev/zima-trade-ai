// Runtime state: AppSystemState, seeded defaults, systemState singleton and the
// debounced disk WAL (buildPayload/load/save). Extracted verbatim from server.ts.
import fs from 'fs';
import path from 'path';

import {
  getMskDayWindow,
} from './engine-math.ts';
import {
  computeBrainSha256,
  createDefaultBotBrain,
  normalizeWeights,
  isSyntheticBrainHistoryLabel,
  isEligibleDynamicCryptoSymbol,
  type SymbolCooldownEntry,
  type XaiDecisionRecord,
} from './bot-learning-math.ts';
import {
  FULL_STRATEGY_CATALOG,
  isRetiredStrategyId,
  type AiConductorDecision,
  type StrategySeedSpec,
} from './ai-strategy-conductor.ts';
import { type ConductorJournalEntry } from './conductor-decider.ts';
import {
  type ClosedTradeRecord,
  type WalletLedgerEntry,
  computeWorkingCapitalUsdt,
} from './wallet-math.ts';
import {
  parseMarketNewsHeadline,
  parseTelegramSignalPost,
} from './telegram-signal-parser.ts';
import {
  DEFAULT_TG_BOT_TOKEN,
  DEFAULT_TG_BOT_USERNAME,
  isKeyValid,
  isValidTelegramBotToken,
  isValidTelegramChatId,
} from './telegram-defaults.ts';
import { INSTITUTIONAL_WHITELIST_SET } from './symbol-whitelist.ts';
import { type OkxPositionMode } from './okx-exchange.ts';
import { type NormalizedOkxOpenPosition } from './bot-engine-resilience.ts';
import { type SystemRuntimePhase, type SystemRecoveryLogEntry } from './trade-reconciliation.ts';
import { type ExchangeOrderRecord } from './okx-execution-service.ts';
import { type PolicyEvaluationStats, type AppNotification } from '../types.ts';
import {
  type PortfolioLedgerRecord,
  type ExchangeFillRecord,
  type RiskEventRecord,
} from './portfolio-ledger.ts';
import {
  type PositionOwnershipRecord,
  acquirePositionOwnership,
} from './position-ownership.ts';
import {
  type ShadowCandidate,
  type ShadowTradeRecord,
  type ShadowEvaluationReport,
  createDefaultShadowCandidates,
} from './shadow-learning.ts';
import { type QuantMarketRegimeState } from './microstructure-alpha.ts';
import { type KillSwitchPolicyMode } from './global-risk-manager.ts';
import {
  createDefaultVirtualPortfolios,
  resolvePortfolioIdForStrategy,
  syncPortfoliosWithAccount,
  type VirtualPortfolio,
} from './virtual-portfolio.ts';
import {
  initialClosedTrades,
  initialWalletLedger,
} from './trade-history-seed.ts';

export interface TelegramSubscriberState {
  chatId: string;
  username?: string;
  firstName?: string;
  type: 'private' | 'group' | 'supergroup' | 'channel' | 'manual';
  connectedAt: number;
  lastInteractionAt: number;
  dndUntil?: number | null;
}

export interface TelegramNotificationTogglesState {
  notifyOnOpen: boolean;
  notifyOnScaleOut: boolean;
  notifyOnClose: boolean;
  notifyOnKillSwitch: boolean;
  notifyOnAiTrain: boolean;
  notifyOnSignals: boolean;
}

export interface TelegramDispatchedMessageState {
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

export interface TelegramBotRuntimeState {
  enabled: boolean;
  botToken: string;
  botUsername: string;
  verified: boolean;
  botId?: number;
  botFirstName?: string;
  lastCheckedAt: number;
  lastUpdateOffset: number;
  lastError: string | null;
  dndUntil?: number | null;
  profileSanitizedAt?: number;
  lastDailyDigestMskDate?: string | null;
  subscribers: TelegramSubscriberState[];
  toggles: TelegramNotificationTogglesState;
  recentMessages: TelegramDispatchedMessageState[];
}

// In-Memory System State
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

export interface AppSystemState {
  mode: 'LIVE';
  activeExchange: 'BYBIT' | 'OKX';
  okxDemoTrading: boolean;
  okxPosMode: OkxPositionMode;
  okxAccountLevel?: string;
  okxAccountEquityUsdt?: number;
  okxAvailableBalanceUsdt?: number;
  okxLastSyncedAt?: number;
  okxCachedOpenPositions?: NormalizedOkxOpenPosition[];
  runtimePhase: SystemRuntimePhase;
  dcaEnabled: false;
  okxMarketDataHealthy: boolean;
  lastRecoveryAt: number | null;
  orphanedSymbols: string[];
  unverifiedProtectionSymbols: string[];
  exchangeOrders: ExchangeOrderRecord[];
  systemRecoveryLog: SystemRecoveryLogEntry[];
  isKillSwitchActive: boolean;
  killSwitchTriggerReason: string | null;
  killSwitchAutoTriggered?: boolean;
  killSwitchTriggeredAt?: number | null;
  lastUnblockedAt?: number;
  capitalUsdt: number;
  tradingCapitalCapUsdt: number | null;
  rolling24hPnlUsdt: number;
  totalRealizedPnlUsdt: number;
  dailyPeakPnlUsdt?: number;
  dailyPeakMskDate?: string;
  drawdownThrottleLevel?: 'NORMAL' | 'YELLOW_THROTTLE' | 'KILL_SWITCH';
  btcSqueezeShortPauseUntilTs?: number;
  btcDumpLongPauseUntilTs?: number;
  activePositions: any[];
  limitOrdersQueue: any[];
  pings: { bybit: number; okx: number; mexc: number };
  screenerSymbols: any[];
  channels: any[];
  parsedNewsFeed: any[];
  agents: any[];
  botTradingEnabled: boolean;
  nightModeEnabled: boolean;
  macroGuardEnabled: boolean;
  crowdGuardEnabled: boolean;
  maxCrowdSharePct: number;
  goldTradingEnabled: boolean;
  autoMarketAdaptationEnabled?: boolean;
  lastAutoAdaptedAt?: number;
  currentMarketRegime?: string;
  aiConductorEnabled?: boolean;
  lastAiConductorRunAt?: number;
  currentAiConductorDecision?: AiConductorDecision | null;
  aiConductorHistory?: AiConductorDecision[];
  rssDefaultsSeeded?: boolean;
  recalibrationCutoffTs?: number;
  lastBootCommitHash?: string;
  policyStats?: PolicyEvaluationStats;
  botEngineSpeedMs: number;
  botTradeLogs: BotLogEntry[];
  closedTrades: ClosedTradeRecord[];
  walletLedger: WalletLedgerEntry[];
  xaiDecisions: XaiDecisionRecord[];
  conductorJournal: ConductorJournalEntry[];
  telegramBot: TelegramBotRuntimeState;
  notifications: AppNotification[];
  virtualPortfolios: VirtualPortfolio[];
  portfolioLedger: PortfolioLedgerRecord[];
  exchangeFills: ExchangeFillRecord[];
  positionOwnership: PositionOwnershipRecord[];
  riskEvents: RiskEventRecord[];
  shadowCandidates: ShadowCandidate[];
  shadowTrades: ShadowTradeRecord[];
  shadowEvaluations: ShadowEvaluationReport[];
  shadowOpenPositions?: any[];
  quantRegime?: {
    state: QuantMarketRegimeState;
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
  killSwitchPolicy: KillSwitchPolicyMode;
}


const isDemoSeedMode = process.env.DEMO_SEED === 'true';

const demoInitialLogs: BotLogEntry[] = [
  {
    id: 'log-init-01',
    timestamp: Date.now() - 35000,
    botId: 'agent-onnx-ppo-v2',
    botName: 'Delta-L2 · Стакан и Объемы',
    action: 'ORDER_OPEN',
    symbol: 'BTCUSDT',
    side: 'LONG',
    price: 68420.5,
    message: 'Дисбаланс стакана L2-50 (OBI = +0.34). Открыта позиция LONG по $68,420.5. SL: $67,420, TP: $69,500.',
    rttMs: 24,
  },
];


const initialLogs: BotLogEntry[] = isDemoSeedMode ? demoInitialLogs : [];
const initialXaiDecisions: XaiDecisionRecord[] = [];

function buildDefaultAgentFromSpec(spec: StrategySeedSpec) {
  const brain = createDefaultBotBrain(spec.engineType, spec.agentId);
  brain.weights = normalizeWeights(spec.weights);
  brain.confidenceThreshold = spec.confidenceThreshold;
  brain.atrMultiplier = spec.atrMultiplier;
  brain.maxSpreadBps = spec.maxSpreadBps;
  return {
    agentId: spec.agentId,
    name: spec.name,
    engineType: spec.engineType,
    strategyFamily: spec.strategyFamily,
    preferredEvents: [...spec.preferredEvents],
    directionBias: spec.directionBias,
    mode: ((spec.defaultMode === 'SHADOW' ? 'LIVE' : spec.defaultMode) || 'LIVE') as 'LIVE' | 'QUARANTINE' | 'DISABLED',
    sha256: computeBrainSha256(spec.agentId, brain.weights, 1),
    tradesCount: 0,
    profitFactor: 1.5,
    sharpeRatio: 1.5,
    maxDrawdownPct: 0,
    virtualBalance: 20.0,
    liveAllocation: 20.0,
    isEnabled: spec.defaultEnabled,
    riskPerTradePct: spec.riskPerTradePct,
    leverage: spec.leverage,
    allowedSymbols: [...spec.allowedSymbols],
    dynamicScreenerScan: spec.dynamicScreenerScan,
    tpSlRatio: spec.tpSlRatio,
    targetTpPct: spec.targetTpPct,
    maxConcurrentPositions: spec.maxConcurrentPositions,
    mutationCount: 0,
    brain,
  };
}

export const systemState: AppSystemState = {
  mode: 'LIVE',
  activeExchange: 'OKX',
  okxDemoTrading: process.env.OKX_DEMO_TRADING !== 'false',
  okxPosMode: 'net_mode',
  okxCachedOpenPositions: [],
  runtimePhase: 'RECOVERY',
  dcaEnabled: false,
  okxMarketDataHealthy: true,
  lastRecoveryAt: null,
  orphanedSymbols: [],
  unverifiedProtectionSymbols: [],
  exchangeOrders: [],
  systemRecoveryLog: [],
  isKillSwitchActive: false,
  killSwitchTriggerReason: null,
  killSwitchAutoTriggered: false,
  killSwitchTriggeredAt: null,
  lastUnblockedAt: 0,
  capitalUsdt: 10.0,
  tradingCapitalCapUsdt: process.env.OKX_DEMO_TRADING !== 'false' ? 1000.0 : null,
  rolling24hPnlUsdt: 0.0,
  totalRealizedPnlUsdt: 0.0,
  dailyPeakPnlUsdt: 0.0,
  dailyPeakMskDate: getMskDayWindow().mskDateKey,
  drawdownThrottleLevel: 'NORMAL',
  btcSqueezeShortPauseUntilTs: 0,
  btcDumpLongPauseUntilTs: 0,
  pings: { bybit: 24, okx: 32, mexc: 31 },
  botTradingEnabled: true,
  nightModeEnabled: true,
  macroGuardEnabled: true,
  crowdGuardEnabled: true,
  maxCrowdSharePct: 78,
  goldTradingEnabled: true,
  autoMarketAdaptationEnabled: true,
  lastAutoAdaptedAt: Date.now(),
  currentMarketRegime: '🔄 Боковой диапазон (Range / Choppy)',
  aiConductorEnabled: true,
  lastAiConductorRunAt: 0,
  rssDefaultsSeeded: true,
  recalibrationCutoffTs: Date.UTC(2026, 10, 24, 13, 30, 0),
  policyStats: {
    totalChecks: 0,
    allowedCount: 0,
    blockedByAiPolicy: 0,
    blockedByNews: 0,
    blockedByRules: 0,
    blockedBySettings: 0,
  },
  currentAiConductorDecision: null,
  aiConductorHistory: [],
  botEngineSpeedMs: 3500,
  botTradeLogs: initialLogs,
  closedTrades: initialClosedTrades,
  walletLedger: initialWalletLedger,
  xaiDecisions: initialXaiDecisions,
  conductorJournal: [],
  activePositions: [],
  limitOrdersQueue: [],
  screenerSymbols: [
    { symbol: 'BTCUSDT', turnover24h: 3420000000, spreadBps: 0.8, atrPct: 2.8, status: 'READY', price: 68650.0 },
    { symbol: 'ETHUSDT', turnover24h: 1850000000, spreadBps: 1.2, atrPct: 3.4, status: 'READY', price: 3485.5 },
    { symbol: 'SOLUSDT', turnover24h: 920000000, spreadBps: 1.5, atrPct: 4.9, status: 'READY', price: 176.2 },
    { symbol: 'XAUUSDT', turnover24h: 1100000000, spreadBps: 0.4, atrPct: 1.9, status: 'READY', price: 3536.5 },
    { symbol: 'DOGEUSDT', turnover24h: 480000000, spreadBps: 2.1, atrPct: 6.2, status: 'READY', price: 0.1645 },
    { symbol: 'AVAXUSDT', turnover24h: 210000000, spreadBps: 2.4, atrPct: 5.1, status: 'READY', price: 28.4 },
    { symbol: 'SUIUSDT', turnover24h: 180000000, spreadBps: 2.0, atrPct: 7.4, status: 'WARMING_UP', price: 2.045 },
    { symbol: 'NEARUSDT', turnover24h: 145000000, spreadBps: 2.3, atrPct: 5.8, status: 'READY', price: 4.88 },
  ],
  channels: [
    {
      channelId: 1007,
      title: 'НЕ ИНВЕСТОР · Олег Артемьев',
      username: '@ne_investor',
      sourceType: 'TELEGRAM',
      category: 'Авторские сигналы и уровни',
      influenceWeight: 0.95,
      isEnabled: true,
      lastSignalText: 'Сейчас хорошая точка зайти в бот по SOL, NVIDIA, XAU. У вас будет отличная точка входа. SOLANA',
      lastParsedAt: Date.now() - 60000,
      status: 'APPROVED',
      trustScore: 94.0,
      scamEditCount: 0,
      totalSignals: 18,
      winRateShadow: 0.76,
      profitFactor: 2.12,
      maxDrawdownPct: 3.2,
      daysInQuarantine: 30,
    },
    {
      channelId: 1002,
      title: 'Watcher.Guru Crypto News',
      username: '@WatcherGuru',
      sourceType: 'TELEGRAM',
      category: 'Макро и срочные новости',
      influenceWeight: 0.85,
      isEnabled: true,
      lastSignalText: 'JUST IN: Институциональный приток в спотовые крипто-фонды превысил $420M за сутки. Рост спроса на BTC и ETH.',
      lastParsedAt: Date.now() - 320000,
      status: 'APPROVED',
      trustScore: 91.0,
      scamEditCount: 0,
      totalSignals: 64,
      winRateShadow: 0.71,
      profitFactor: 1.94,
      maxDrawdownPct: 3.9,
      daysInQuarantine: 30,
    },
    {
      channelId: 1003,
      title: 'Wu Blockchain News',
      username: '@wublockchainenglish',
      sourceType: 'TELEGRAM',
      category: 'Ончейн и биржевая аналитика',
      influenceWeight: 0.8,
      isEnabled: true,
      lastSignalText: 'Синхронизация ленты @wublockchainenglish...',
      lastParsedAt: Date.now() - 540000,
      status: 'APPROVED',
      trustScore: 84.5,
      scamEditCount: 0,
      totalSignals: 38,
      winRateShadow: 0.65,
      profitFactor: 1.74,
      maxDrawdownPct: 4.5,
      daysInQuarantine: 21,
    },
    {
      channelId: 1005,
      title: 'Bybit Official Announcements',
      username: 'announcements.bybit.com',
      sourceType: 'EXCHANGE_ANN',
      category: 'Официальные листинги и фандинг',
      influenceWeight: 0.9,
      isEnabled: true,
      lastSignalText: 'Bybit V5: Обновление лимитов риска и расширение пула ликвидности для бессрочных контрактов USDT.',
      lastParsedAt: Date.now() - 1200000,
      status: 'APPROVED',
      trustScore: 96.0,
      scamEditCount: 0,
      totalSignals: 29,
      winRateShadow: 0.74,
      profitFactor: 2.05,
      maxDrawdownPct: 3.1,
      daysInQuarantine: 45,
    },
    {
      channelId: 1008,
      title: 'CoinDesk News RSS',
      username: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
      sourceType: 'RSS',
      category: 'Свежие мировые криптоновости (RSS)',
      influenceWeight: 0.78,
      isEnabled: true,
      lastSignalText: 'Синхронизация ленты CoinDesk RSS...',
      lastParsedAt: Date.now() - 120000,
      status: 'APPROVED',
      trustScore: 90.0,
      scamEditCount: 0,
      totalSignals: 0,
      winRateShadow: 0.68,
      profitFactor: 1.82,
      maxDrawdownPct: 3.6,
      daysInQuarantine: 30,
    },
    {
      channelId: 1009,
      title: 'Cointelegraph RSS',
      username: 'https://cointelegraph.com/rss',
      sourceType: 'RSS',
      category: 'Оперативные новости крипторынка (RSS)',
      influenceWeight: 0.76,
      isEnabled: true,
      lastSignalText: 'Синхронизация ленты Cointelegraph RSS...',
      lastParsedAt: Date.now() - 120000,
      status: 'APPROVED',
      trustScore: 88.0,
      scamEditCount: 0,
      totalSignals: 0,
      winRateShadow: 0.66,
      profitFactor: 1.78,
      maxDrawdownPct: 3.8,
      daysInQuarantine: 30,
    },
    {
      channelId: 1006,
      title: 'Moon Pumper Signals',
      username: '@moon_pump_100x',
      sourceType: 'TELEGRAM',
      category: 'Высокорисковые пампы',
      influenceWeight: 0.0,
      isEnabled: false,
      lastSignalText: '🔥 VIP КАНАЛ 95% ВИНРЕЙТ! Заходи сейчас на памп 100x!',
      lastParsedAt: Date.now() - 3600000,
      status: 'BANNED',
      trustScore: 12.0,
      scamEditCount: 4,
      totalSignals: 28,
      winRateShadow: 0.32,
      profitFactor: 0.74,
      maxDrawdownPct: 18.5,
      daysInQuarantine: 15,
    },
  ],
  parsedNewsFeed: [],
  agents: FULL_STRATEGY_CATALOG.map((spec) => buildDefaultAgentFromSpec(spec)),
  telegramBot: {
    enabled: true,
    botToken: DEFAULT_TG_BOT_TOKEN,
    botUsername: DEFAULT_TG_BOT_USERNAME,
    verified: true,
    botId: 9239315632,
    botFirstName: 'ZimaTrade Bot',
    lastCheckedAt: Date.now(),
    lastUpdateOffset: 0,
    lastError: null,
    lastDailyDigestMskDate: null,
    subscribers: process.env.TELEGRAM_CHAT_ID
      ? [
          {
            chatId: process.env.TELEGRAM_CHAT_ID.trim(),
            username: 'operator',
            firstName: 'Оператор ZimaTrade',
            type: 'manual',
            connectedAt: Date.now(),
            lastInteractionAt: Date.now(),
          },
        ]
      : [],
    toggles: {
      notifyOnOpen: true,
      notifyOnScaleOut: true,
      notifyOnClose: true,
      notifyOnKillSwitch: true,
      notifyOnAiTrain: true,
      notifyOnSignals: true,
    },
    recentMessages: [
      {
        id: 'tg-msg-init-1',
        timestamp: Date.now() - 120000,
        category: 'OPEN',
        title: '🟢 ОТКРЫТА СДЕЛКА · BTCUSDT LONG 10x',
        textPreview: 'Delta-L2 · Стакан и Объемы открыл позицию LONG BTCUSDT по $68,420.5 (SL $67,420, TP1 $69,500). Оценка сигнала: +0.34.',
        symbol: 'BTCUSDT',
        deliveredCount: 1,
        status: 'DELIVERED',
      },
      {
        id: 'tg-msg-init-2',
        timestamp: Date.now() - 65000,
        category: 'SIGNAL',
        title: '📡 НОВЫЙ СИГНАЛ · @crypto_alpha_vip (#BTCUSDT)',
        textPreview: 'Парсер обработал сигнал #BTCUSDT LONG (Entry: $68,450, SL: $67,600, TP1: $69,800). Индекс: +78% БЫЧИЙ.',
        symbol: 'BTCUSDT',
        deliveredCount: 1,
        status: 'DELIVERED',
      },
    ],
  },
  notifications: [
    {
      id: 'notif-init-01',
      timestamp: Date.now() - 45000,
      category: 'SYSTEM_UPDATE',
      severity: 'SUCCESS',
      title: '🟢 Терминал ZimaTrade активен',
      message: 'Подсистемы синхронизированы: Bybit L2-50, Risk Firewall, алгоритмические стратегии и Telegram-шлюз.',
      readInApp: false,
      telegramStatus: 'DELIVERED',
      deliveredToTelegramAt: Date.now() - 45000,
    },
  ],
  virtualPortfolios: createDefaultVirtualPortfolios(10.0),
  portfolioLedger: [],
  exchangeFills: [],
  positionOwnership: [],
  riskEvents: [],
  shadowCandidates: createDefaultShadowCandidates(),
  shadowTrades: [],
  shadowEvaluations: [],
  shadowOpenPositions: [],
  quantRegime: {
    state: 'CHOP_SIDEWAYS',
    labelRu: 'Боковая пила (Chop)',
    avgVpin: 0.35,
  },
  microstructureSummary: {
    btcOiChangePct: 0,
    btcTakerBuyRatio: 0.5,
    btcQuadrant: 'NEUTRAL',
    btcOfiNormalized: 0,
    btcVampBiasBps: 0,
    totalLiqUsd15m: 0,
    updatedAt: Date.now(),
  },
  metaFilterStats: {
    totalEvaluated: 0,
    passedCount: 0,
    rejectedCount: 0,
  },
  makerExecutionStats: {
    makerFillsCount: 0,
    takerFallbacksCount: 0,
    directMarketCount: 0,
    estimatedFeeSavedUsdt: 0,
  },
  killSwitchPolicy: 'BLOCK_NEW_ENTRIES_ONLY',
};

// Persistent Disk Storage Engine (High-Performance Debounced JSON WAL Store)
const PERSIST_DIR = path.resolve(process.cwd(), 'data');
export const PERSIST_FILE = path.join(PERSIST_DIR, 'runtime_state.json');
export let lastSavedAtTs = Date.now();
let persistDebounceTimer: NodeJS.Timeout | null = null;
let isPersistingToDisk = false;
let persistTmpSeq = 0;

function buildPersistPayload() {
  return {
    savedAt: Date.now(),
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
    okxDemoTrading: systemState.okxDemoTrading,
    okxPosMode: systemState.okxPosMode,
    okxAccountLevel: systemState.okxAccountLevel,
    okxAccountEquityUsdt: systemState.okxAccountEquityUsdt,
    okxAvailableBalanceUsdt: systemState.okxAvailableBalanceUsdt,
    migratedToOkxDefault: true,
    capitalUsdt: systemState.capitalUsdt,
    tradingCapitalCapUsdt: systemState.tradingCapitalCapUsdt,
    rolling24hPnlUsdt: systemState.rolling24hPnlUsdt,
    totalRealizedPnlUsdt: systemState.totalRealizedPnlUsdt,
    dailyPeakPnlUsdt: systemState.dailyPeakPnlUsdt || 0,
    dailyPeakMskDate: systemState.dailyPeakMskDate || getMskDayWindow().mskDateKey,
    drawdownThrottleLevel: systemState.drawdownThrottleLevel || 'NORMAL',
    btcSqueezeShortPauseUntilTs: systemState.btcSqueezeShortPauseUntilTs || 0,
    btcDumpLongPauseUntilTs: systemState.btcDumpLongPauseUntilTs || 0,
    isKillSwitchActive: systemState.isKillSwitchActive,
    killSwitchTriggerReason: systemState.killSwitchTriggerReason,
    killSwitchAutoTriggered: Boolean(systemState.killSwitchAutoTriggered),
    killSwitchTriggeredAt: systemState.killSwitchTriggeredAt || null,
    lastUnblockedAt: systemState.lastUnblockedAt || 0,
    botTradingEnabled: systemState.botTradingEnabled,
    nightModeEnabled: systemState.nightModeEnabled !== false,
    macroGuardEnabled: systemState.macroGuardEnabled !== false,
    crowdGuardEnabled: systemState.crowdGuardEnabled !== false,
    maxCrowdSharePct: systemState.maxCrowdSharePct || 78,
    goldTradingEnabled: systemState.goldTradingEnabled !== false,
    autoMarketAdaptationEnabled: systemState.autoMarketAdaptationEnabled !== false,
    lastAutoAdaptedAt: systemState.lastAutoAdaptedAt || Date.now(),
    currentMarketRegime: systemState.currentMarketRegime,
    aiConductorEnabled: systemState.aiConductorEnabled !== false,
    lastAiConductorRunAt: systemState.lastAiConductorRunAt || 0,
    currentAiConductorDecision: systemState.currentAiConductorDecision || null,
    aiConductorHistory: (systemState.aiConductorHistory || []).slice(0, 24),
    rssDefaultsSeeded: Boolean(systemState.rssDefaultsSeeded),
    recalibrationCutoffTs: systemState.recalibrationCutoffTs || Date.UTC(2026, 10, 24, 13, 30, 0),
    lastBootCommitHash: systemState.lastBootCommitHash || '',
    policyStats: systemState.policyStats,
    activePositions: systemState.activePositions,
    limitOrdersQueue: systemState.limitOrdersQueue,
    closedTrades: systemState.closedTrades,
    walletLedger: systemState.walletLedger,
    agents: systemState.agents,
    channels: systemState.channels,
    parsedNewsFeed: systemState.parsedNewsFeed,
    botTradeLogs: systemState.botTradeLogs,
    xaiDecisions: systemState.xaiDecisions,
    conductorJournal: (systemState.conductorJournal || []).slice(0, 500),
    exchangeOrders: (systemState.exchangeOrders || []).slice(0, 200),
    systemRecoveryLog: (systemState.systemRecoveryLog || []).slice(0, 40),
    unverifiedProtectionSymbols: systemState.unverifiedProtectionSymbols || [],
    telegramBot: systemState.telegramBot,
    notifications: systemState.notifications.slice(0, 50),
    virtualPortfolios: systemState.virtualPortfolios || [],
    portfolioLedger: (systemState.portfolioLedger || []).slice(0, 300),
    exchangeFills: (systemState.exchangeFills || []).slice(0, 200),
    positionOwnership: systemState.positionOwnership || [],
    riskEvents: (systemState.riskEvents || []).slice(0, 150),
    shadowCandidates: systemState.shadowCandidates || [],
    shadowTrades: (systemState.shadowTrades || []).slice(0, 300),
    shadowEvaluations: (systemState.shadowEvaluations || []).slice(0, 40),
    shadowOpenPositions: (systemState.shadowOpenPositions || []).slice(0, 30),
    quantRegime: systemState.quantRegime,
    microstructureSummary: systemState.microstructureSummary,
    metaFilterStats: systemState.metaFilterStats,
    makerExecutionStats: systemState.makerExecutionStats,
    killSwitchPolicy: systemState.killSwitchPolicy || 'BLOCK_NEW_ENTRIES_ONLY',
  };
}

export function savePersistedState(immediate: boolean = false): void {
  // If immediate (e.g. order filled, trade closed, kill-switch triggered), write synchronously without waiting
  if (immediate) {
    if (persistDebounceTimer) {
      clearTimeout(persistDebounceTimer);
      persistDebounceTimer = null;
    }
    try {
      if (!fs.existsSync(PERSIST_DIR)) {
        fs.mkdirSync(PERSIST_DIR, { recursive: true });
      }
      const payload = buildPersistPayload();
      // Unique temp name: a sync write must never rename/delete the temp file of an
      // in-flight async write (that race caused ENOENT rename errors).
      const tmpFile = `${PERSIST_FILE}.tmp-${process.pid}-${++persistTmpSeq}`;
      fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmpFile, PERSIST_FILE);
      lastSavedAtTs = payload.savedAt;
    } catch (err) {
      console.warn('Failed to persist runtime state immediately to disk:', err);
    }
    return;
  }

  // Otherwise, debounce writes: coalesce rapid events into a single asynchronous write every 2000ms
  if (persistDebounceTimer) return;

  persistDebounceTimer = setTimeout(async () => {
    persistDebounceTimer = null;
    if (isPersistingToDisk) return;
    isPersistingToDisk = true;
    try {
      if (!fs.existsSync(PERSIST_DIR)) {
        await fs.promises.mkdir(PERSIST_DIR, { recursive: true });
      }
      const payload = buildPersistPayload();
      const tmpFile = `${PERSIST_FILE}.tmp-${process.pid}-${++persistTmpSeq}`;
      await fs.promises.writeFile(tmpFile, JSON.stringify(payload), 'utf-8');
      await fs.promises.rename(tmpFile, PERSIST_FILE);
      lastSavedAtTs = payload.savedAt;
    } catch (err) {
      console.warn('Async persist state warning:', err);
    } finally {
      isPersistingToDisk = false;
    }
  }, 2000);
}

const CLEAN_AGENT_NAMES: Record<string, string> = {
  'agent-onnx-ppo-v2': 'Delta-L2 · Стакан и Объемы',
  'agent-lgbm-nightly': 'Momentum · Импульсный Скальпер',
  'agent-tg-crypto-alpha': 'Alpha-Signal · Индекс Каналов',
};

export function sanitizeBotName(agentId?: string, currentName?: string): string {
  if (agentId && CLEAN_AGENT_NAMES[agentId]) {
    return CLEAN_AGENT_NAMES[agentId];
  }
  const raw = String(currentName || '').trim();
  if (!raw) return 'Торговый алгоритм';
  return sanitizeCleanText(raw);
}

export function sanitizeCleanText(input?: string): string {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/\[Ollama Cloud\s*\/[^\]]*\]:\s*/gi, '')
    .replace(/ONNX PyTorch RL \(PPO\+LSTM\)/gi, 'Delta-L2 · Стакан и Объемы')
    .replace(/ONNX PyTorch RL Agent/gi, 'Delta-L2 · Стакан и Объемы')
    .replace(/ONNX PyTorch RL/gi, 'Delta-L2 · Стакан и Объемы')
    .replace(/ONNX RL/gi, 'Delta-L2 · Стакан и Объемы')
    .replace(/PPO LSTM Policy/gi, 'Алгоритмические стратегии')
    .replace(/LightGBM Nightly L2 Momentum/gi, 'Momentum · Импульсный Скальпер')
    .replace(/LightGBM Micro-Scalper/gi, 'Momentum · Импульсный Скальпер')
    .replace(/LightGBM/gi, 'Momentum · Скальпер')
    .replace(/TG Channel Alpha Parser Agent/gi, 'Alpha-Signal · Индекс Каналов')
    .replace(/DeepSeek LLM Sentiment Agent/gi, 'Alpha-Signal · Индекс Каналов')
    .replace(/TG Alpha Parser/gi, 'Alpha-Signal · Парсер')
    .replace(/ZimaTrade AI Bot/gi, 'ZimaTrade Bot')
    .replace(/ZimaTrade AI/gi, 'ZimaTrade')
    .replace(/ИИ открыл сделку:/gi, 'Открыта сделка:')
    .replace(/ИИ-оценка:/gi, 'Оценка сигнала:')
    .replace(/Сентимент ИИ:/gi, 'Индекс сентимента:')
    .replace(/Вектор ИИ/gi, 'Сигнал')
    .replace(/порога ИИ/gi, 'порога сигнала')
    .replace(/Порог ИИ/gi, 'Порог')
    .replace(/Нейро-боты ИИ-Арены/gi, 'Торговые боты')
    .replace(/ИИ-Арены/gi, 'системы')
    .replace(/ИИ-Арена/gi, 'Торговые боты')
    .replace(/Обучение ИИ:/gi, 'Калибровка параметров:')
    .replace(/ЭПОХА ОБУЧЕНИЯ ИИ ЗАВЕРШЕНА/gi, 'КАЛИБРОВКА ПАРАМЕТРОВ ЗАВЕРШЕНА')
    .replace(/РЕКОМЕНДАЦИЯ К ДООБУЧЕНИЮ ИИ-БОТОВ/gi, 'РЕКОМЕНДАЦИЯ К ПЕРЕКАЛИБРОВКЕ СТРАТЕГИЙ')
    .replace(/Рекомендация к дообучению ИИ-ботов/gi, 'Рекомендация к перекалибровке стратегий')
    .replace(/Рекомендация дообучить ИИ:/gi, 'Рекомендация перекалибровки:')
    .replace(/нейро-агентам/gi, 'торговым ботам')
    .replace(/Нейро-боты/gi, 'Торговые боты')
    .replace(/нейро-боты/gi, 'торговые боты')
    .replace(/нейро-ботов/gi, 'торговых ботов')
    .replace(/ИИ-боты/gi, 'Торговые боты')
    .replace(/ИИ-ботов/gi, 'торговых ботов')
    .replace(/ИИ-ботам/gi, 'торговым ботам')
    .replace(/ИИ-бот/gi, 'Торговый бот')
    .replace(/нейро-веса/gi, 'веса факторов')
    .replace(/Нейро-веса/gi, 'Веса факторов')
    .replace(/веса ИИ/gi, 'параметры стратегий')
    .replace(/RL-Адаптация весов/gi, 'Адаптация весов')
    .replace(/Веса RL скорректированы/gi, 'Веса скорректированы')
    .replace(/Подкрепление весов RL выполнено/gi, 'Обновление весов выполнено')
    .replace(/Эпоха #/gi, 'Цикл #')
    .replace(/эпоха #/gi, 'цикл #')
    .replace(/\bИИ\b/g, 'алгоритма');
}

export function loadPersistedState(): void {
  try {
    if (fs.existsSync(PERSIST_FILE)) {
      const raw = fs.readFileSync(PERSIST_FILE, 'utf-8');
      const parsed = JSON.parse(raw);

      // Backup runtime_state.json before cleaning if it contains legacy synthetic seed data
      const hasLegacySeeds =
        !isDemoSeedMode &&
        ((Array.isArray(parsed.closedTrades) &&
          parsed.closedTrades.some((t: any) => t?.isSynthetic || String(t?.id || '').startsWith('trd-seed-'))) ||
          (Array.isArray(parsed.activePositions) &&
            parsed.activePositions.some((p: any) => p?.id === 'pos-btc-01' || p?.id === 'pos-sol-02')) ||
          (Array.isArray(parsed.agents) &&
            parsed.agents.some((a: any) =>
              Array.isArray(a?.brain?.rewardHistory) &&
              a.brain.rewardHistory.some((pt: any) => isSyntheticBrainHistoryLabel(pt?.label))
            )));

      if (hasLegacySeeds) {
        try {
          const backupFile = path.join(PERSIST_DIR, 'runtime_state.backup.json');
          if (!fs.existsSync(backupFile)) {
            fs.writeFileSync(backupFile, raw, 'utf-8');
          }
        } catch {
          // ignore backup write error
        }
      }

      if (!parsed.migratedToOkxDefault) {
        systemState.activeExchange = 'OKX';
      } else if (parsed.activeExchange === 'OKX' || parsed.activeExchange === 'BYBIT') {
        systemState.activeExchange = parsed.activeExchange;
      }
      if (typeof parsed.okxDemoTrading === 'boolean') {
        systemState.okxDemoTrading = parsed.okxDemoTrading;
      }
      if (parsed.okxPosMode === 'net_mode' || parsed.okxPosMode === 'long_short_mode') {
        systemState.okxPosMode = parsed.okxPosMode;
      }
      if (typeof parsed.okxAccountLevel === 'string') {
        systemState.okxAccountLevel = parsed.okxAccountLevel;
      }
      if (typeof parsed.okxAccountEquityUsdt === 'number' && Number.isFinite(parsed.okxAccountEquityUsdt)) {
        systemState.okxAccountEquityUsdt = parsed.okxAccountEquityUsdt;
      }
      if (typeof parsed.okxAvailableBalanceUsdt === 'number' && Number.isFinite(parsed.okxAvailableBalanceUsdt)) {
        systemState.okxAvailableBalanceUsdt = parsed.okxAvailableBalanceUsdt;
      }
      if (parsed.tradingCapitalCapUsdt === null) {
        systemState.tradingCapitalCapUsdt = null;
      } else if (
        typeof parsed.tradingCapitalCapUsdt === 'number' &&
        Number.isFinite(parsed.tradingCapitalCapUsdt) &&
        parsed.tradingCapitalCapUsdt >= 10
      ) {
        systemState.tradingCapitalCapUsdt = Number(parsed.tradingCapitalCapUsdt.toFixed(2));
      } else {
        systemState.tradingCapitalCapUsdt = systemState.okxDemoTrading !== false ? 1000.0 : null;
      }
      // Single LIVE mode: saved SHADOW is migrated; missing keys are handled by entry gates, not a mode demotion.
      systemState.mode = 'LIVE';
      const isLegacy10k =
        !parsed.migratedToOkxDefault &&
        hasLegacySeeds &&
        typeof parsed.capitalUsdt === 'number' &&
        parsed.capitalUsdt >= 9500;
      if (typeof parsed.capitalUsdt === 'number' && !isLegacy10k) {
        systemState.capitalUsdt = parsed.capitalUsdt;
      } else {
        systemState.capitalUsdt = 10.0;
      }
      if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX') {
        if (
          typeof systemState.okxAccountEquityUsdt !== 'number' &&
          typeof parsed.capitalUsdt === 'number' &&
          parsed.capitalUsdt >= 1000 &&
          !isLegacy10k
        ) {
          systemState.okxAccountEquityUsdt = Number(parsed.capitalUsdt.toFixed(2));
        }
        systemState.capitalUsdt = computeWorkingCapitalUsdt({
          mode: systemState.mode,
          activeExchange: systemState.activeExchange,
          exchangeEquityUsdt: systemState.okxAccountEquityUsdt,
          fallbackCapitalUsdt: systemState.capitalUsdt,
          capitalCapUsdt: systemState.tradingCapitalCapUsdt,
        });
      }
      if (typeof parsed.botTradingEnabled === 'boolean') systemState.botTradingEnabled = parsed.botTradingEnabled;
      if (typeof parsed.nightModeEnabled === 'boolean') systemState.nightModeEnabled = parsed.nightModeEnabled;
      if (typeof parsed.macroGuardEnabled === 'boolean') systemState.macroGuardEnabled = parsed.macroGuardEnabled;
      if (typeof parsed.crowdGuardEnabled === 'boolean') systemState.crowdGuardEnabled = parsed.crowdGuardEnabled;
      if (typeof parsed.maxCrowdSharePct === 'number' && parsed.maxCrowdSharePct >= 60 && parsed.maxCrowdSharePct <= 95) {
        systemState.maxCrowdSharePct = parsed.maxCrowdSharePct;
      }
      if (typeof parsed.goldTradingEnabled === 'boolean') systemState.goldTradingEnabled = parsed.goldTradingEnabled;
      if (typeof parsed.autoMarketAdaptationEnabled === 'boolean') systemState.autoMarketAdaptationEnabled = parsed.autoMarketAdaptationEnabled;
      if (typeof parsed.lastAutoAdaptedAt === 'number') systemState.lastAutoAdaptedAt = parsed.lastAutoAdaptedAt;
      if (typeof parsed.currentMarketRegime === 'string') systemState.currentMarketRegime = parsed.currentMarketRegime;
      if (typeof parsed.aiConductorEnabled === 'boolean') systemState.aiConductorEnabled = parsed.aiConductorEnabled;
      if (typeof parsed.lastAiConductorRunAt === 'number') systemState.lastAiConductorRunAt = parsed.lastAiConductorRunAt;
      if (parsed.currentAiConductorDecision && typeof parsed.currentAiConductorDecision === 'object') {
        systemState.currentAiConductorDecision = parsed.currentAiConductorDecision;
      }
      if (Array.isArray(parsed.aiConductorHistory)) {
        systemState.aiConductorHistory = parsed.aiConductorHistory.slice(0, 24);
      }
      if (typeof parsed.recalibrationCutoffTs === 'number' && parsed.recalibrationCutoffTs > 0) {
        systemState.recalibrationCutoffTs = parsed.recalibrationCutoffTs;
      }
      if (typeof parsed.lastBootCommitHash === 'string') {
        systemState.lastBootCommitHash = parsed.lastBootCommitHash;
      }
      if (parsed.policyStats && typeof parsed.policyStats === 'object') {
        systemState.policyStats = {
          totalChecks: Number(parsed.policyStats.totalChecks) || 0,
          allowedCount: Number(parsed.policyStats.allowedCount) || 0,
          blockedByAiPolicy: Number(parsed.policyStats.blockedByAiPolicy) || 0,
          blockedByNews: Number(parsed.policyStats.blockedByNews) || 0,
          blockedByRules: Number(parsed.policyStats.blockedByRules) || 0,
          blockedBySettings: Number(parsed.policyStats.blockedBySettings) || 0,
          lastBlockedReason: parsed.policyStats.lastBlockedReason,
          lastBlockedAt: parsed.policyStats.lastBlockedAt,
        };
      }
      if (Array.isArray(parsed.exchangeOrders)) {
        systemState.exchangeOrders = parsed.exchangeOrders.slice(0, 200);
      }
      if (Array.isArray(parsed.systemRecoveryLog)) {
        systemState.systemRecoveryLog = parsed.systemRecoveryLog.slice(0, 40);
      }
      if (Array.isArray(parsed.unverifiedProtectionSymbols)) {
        systemState.unverifiedProtectionSymbols = parsed.unverifiedProtectionSymbols.map((s: any) => String(s));
      }
      systemState.dcaEnabled = false;
      systemState.runtimePhase = systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX' ? 'RECOVERY' : 'READY';
      if (typeof parsed.lastUnblockedAt === 'number') systemState.lastUnblockedAt = parsed.lastUnblockedAt;
      if (typeof parsed.dailyPeakPnlUsdt === 'number' && Number.isFinite(parsed.dailyPeakPnlUsdt)) {
        systemState.dailyPeakPnlUsdt = parsed.dailyPeakPnlUsdt;
      }
      if (typeof parsed.dailyPeakMskDate === 'string' && parsed.dailyPeakMskDate.length === 10) {
        systemState.dailyPeakMskDate = parsed.dailyPeakMskDate;
      }
      if (
        parsed.drawdownThrottleLevel === 'NORMAL' ||
        parsed.drawdownThrottleLevel === 'YELLOW_THROTTLE' ||
        parsed.drawdownThrottleLevel === 'KILL_SWITCH'
      ) {
        systemState.drawdownThrottleLevel = parsed.drawdownThrottleLevel;
      }
      if (typeof parsed.btcSqueezeShortPauseUntilTs === 'number') {
        systemState.btcSqueezeShortPauseUntilTs = parsed.btcSqueezeShortPauseUntilTs;
      }
      if (typeof parsed.btcDumpLongPauseUntilTs === 'number') {
        systemState.btcDumpLongPauseUntilTs = parsed.btcDumpLongPauseUntilTs;
      }
      if (typeof parsed.isKillSwitchActive === 'boolean' && !isLegacy10k) {
        systemState.isKillSwitchActive = parsed.isKillSwitchActive;
      } else {
        systemState.isKillSwitchActive = false;
      }
      if (parsed.killSwitchTriggerReason !== undefined && !isLegacy10k) {
        systemState.killSwitchTriggerReason = parsed.killSwitchTriggerReason;
      } else {
        systemState.killSwitchTriggerReason = null;
      }
      if (!isLegacy10k && systemState.isKillSwitchActive) {
        const inferredAuto =
          typeof parsed.killSwitchAutoTriggered === 'boolean'
            ? parsed.killSwitchAutoTriggered
            : String(systemState.killSwitchTriggerReason || '').startsWith('Auto-triggered:');
        systemState.killSwitchAutoTriggered = inferredAuto;
        systemState.killSwitchTriggeredAt =
          typeof parsed.killSwitchTriggeredAt === 'number'
            ? parsed.killSwitchTriggeredAt
            : Number(parsed.savedAt) || Date.now();
      } else {
        systemState.killSwitchAutoTriggered = false;
        systemState.killSwitchTriggeredAt = null;
      }

      if (isLegacy10k) {
        // Clean migration from $10,000 to $10.00 micro-capital account
        systemState.activePositions = [];
        systemState.limitOrdersQueue = [];
        systemState.closedTrades = [];
        systemState.totalRealizedPnlUsdt = 0.0;
        systemState.rolling24hPnlUsdt = 0.0;
        systemState.dailyPeakPnlUsdt = 0.0;
        systemState.dailyPeakMskDate = getMskDayWindow().mskDateKey;
        systemState.drawdownThrottleLevel = 'NORMAL';
        systemState.btcSqueezeShortPauseUntilTs = 0;
        systemState.btcDumpLongPauseUntilTs = 0;
        systemState.lastUnblockedAt = Date.now();
        systemState.walletLedger = [
          {
            id: `led-init-10-${Date.now()}`,
            timestamp: Date.now(),
            type: 'DEPOSIT_RESET',
            amountUsdt: 10.0,
            balanceAfterUsdt: 10.0,
            description: 'Стартовый депозит торгового счета: $10.00 USDT',
            mode: systemState.mode,
          },
        ];
      } else {
        if (Array.isArray(parsed.activePositions)) {
          systemState.activePositions = parsed.activePositions
            .filter((p: any) => isDemoSeedMode || (p?.id !== 'pos-btc-01' && p?.id !== 'pos-sol-02'))
            .map((p: any) => ({
              ...p,
              botName: p.botName ? sanitizeBotName(p.botId, p.botName) : p.botName,
            }));
        }
        if (Array.isArray(parsed.limitOrdersQueue)) {
          systemState.limitOrdersQueue = parsed.limitOrdersQueue.filter(
            (o: any) => isDemoSeedMode || o?.id !== 'ord-limit-eth-01'
          );
        }

        if (Array.isArray(parsed.closedTrades)) {
          systemState.closedTrades = parsed.closedTrades
            .filter(
              (t: any) =>
                isDemoSeedMode || (!t?.isSynthetic && !String(t?.id || '').startsWith('trd-seed-'))
            )
            .map((t: any) => ({
              ...t,
              botName: sanitizeBotName(t.botId, t.botName),
            }));
        }

        if (Array.isArray(parsed.walletLedger)) {
          const filteredLedger = parsed.walletLedger
            .filter(
              (l: any) =>
                isDemoSeedMode || (!l?.isSynthetic && !String(l?.id || '').startsWith('led-seed-trd-seed'))
            )
            .map((l: any) => ({
              ...l,
              description: sanitizeCleanText(l.description),
            }));
          systemState.walletLedger =
            filteredLedger.length > 0
              ? filteredLedger
              : [
                  {
                    id: 'led-init-10',
                    timestamp: Date.now() - 3600000,
                    type: 'DEPOSIT_RESET',
                    amountUsdt: 10.0,
                    balanceAfterUsdt: 10.0,
                    description: 'Стартовый депозит торгового счета: $10.00 USDT',
                    mode: systemState.mode,
                  },
                ];
        }

        if (systemState.closedTrades.length > 0) {
          systemState.totalRealizedPnlUsdt = Number(
            systemState.closedTrades.reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0).toFixed(2)
          );
          recalculateRolling24hPnl();
        } else {
          systemState.totalRealizedPnlUsdt = 0.0;
          systemState.rolling24hPnlUsdt = 0.0;
        }
      }
      if (Array.isArray(parsed.botTradeLogs)) {
        systemState.botTradeLogs = parsed.botTradeLogs
          .filter((log: any) => isDemoSeedMode || !String(log?.id || '').startsWith('log-init-'))
          .map((log: any) => ({
            ...log,
            botName: sanitizeBotName(log.botId, log.botName),
            message: sanitizeCleanText(log.message),
          }));
      }
      if (Array.isArray(parsed.xaiDecisions)) {
        systemState.xaiDecisions = parsed.xaiDecisions
          .filter(
            (d: any) =>
              (isDemoSeedMode || !String(d?.id || '').startsWith('xai-init-')) &&
              (!d?.symbol || isEligibleDynamicCryptoSymbol(String(d.symbol), true))
          )
          .map((d: any) => ({
            ...d,
            botName: sanitizeBotName(d.botId, d.botName),
            reasonSummary: sanitizeCleanText(d.reasonSummary),
          }));
      }
      if (Array.isArray(parsed.conductorJournal)) {
        systemState.conductorJournal = parsed.conductorJournal
          .filter((e: any) => e && typeof e.symbol === 'string' && typeof e.entryPrice === 'number')
          .slice(0, 500);
      }
      if (Array.isArray(parsed.notifications)) {
        systemState.notifications = parsed.notifications.map((n: any) => ({
          ...n,
          title: sanitizeCleanText(n.title),
          message: sanitizeCleanText(n.message),
          botName: n.botName ? sanitizeBotName(undefined, n.botName) : undefined,
        }));
      }
      if (Array.isArray(parsed.channels) && parsed.channels.length > 0) {
        // Remove defunct non-existent placeholder channels (@crypto_alpha_vip, @bybit_whale_calls) and ensure @ne_investor + default RSS feeds are present
        const filteredChannels = parsed.channels.filter(
          (c: any) =>
            c.username !== '@crypto_alpha_vip' &&
            c.username !== '@bybit_whale_calls'
        );
        const hasNeInvestor = filteredChannels.some(
          (c: any) => String(c.username || '').toLowerCase() === '@ne_investor'
        );
        if (!hasNeInvestor) {
          filteredChannels.unshift({
            channelId: 1007,
            title: 'НЕ ИНВЕСТОР · Олег Артемьев',
            username: '@ne_investor',
            sourceType: 'TELEGRAM',
            category: 'Авторские сигналы и уровни',
            influenceWeight: 0.95,
            isEnabled: true,
            lastSignalText: 'Синхронизация сигналов с https://t.me/ne_investor...',
            lastParsedAt: Date.now(),
            status: 'APPROVED',
            trustScore: 94.0,
            scamEditCount: 0,
            totalSignals: 0,
            winRateShadow: 0.76,
            profitFactor: 2.12,
            maxDrawdownPct: 3.2,
            daysInQuarantine: 30,
          });
        } else {
          for (const c of filteredChannels) {
            const uname = String(c.username || '').toLowerCase();
            if (uname === '@ne_investor') {
              c.status = 'APPROVED';
              c.isEnabled = true;
              c.influenceWeight = Math.max(0.9, Number(c.influenceWeight) || 0.95);
              if (String(c.lastSignalText || '').includes('Квантовый срез Bybit L2')) {
                c.lastSignalText = 'Синхронизация сигналов с https://t.me/ne_investor...';
              }
            } else if (uname === '@wublockchain' || uname === '@wublockchainenglish') {
              c.username = '@wublockchainenglish';
              c.title = 'Wu Blockchain News';
              if (String(c.lastSignalText || '').includes('Аномальный рост открытого интереса')) {
                c.lastSignalText = 'Синхронизация ленты @wublockchainenglish...';
              }
            }
          }
        }
        if (!parsed.rssDefaultsSeeded) {
          const defaultRssToSeed = [
            {
              channelId: 1008,
              title: 'CoinDesk News RSS',
              username: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
              sourceType: 'RSS',
              category: 'Свежие мировые криптоновости (RSS)',
              influenceWeight: 0.78,
              isEnabled: true,
              lastSignalText: 'Синхронизация ленты CoinDesk RSS...',
              lastParsedAt: Date.now(),
              status: 'APPROVED',
              trustScore: 90.0,
              scamEditCount: 0,
              totalSignals: 0,
              winRateShadow: 0.68,
              profitFactor: 1.82,
              maxDrawdownPct: 3.6,
              daysInQuarantine: 30,
            },
            {
              channelId: 1009,
              title: 'Cointelegraph RSS',
              username: 'https://cointelegraph.com/rss',
              sourceType: 'RSS',
              category: 'Оперативные новости крипторынка (RSS)',
              influenceWeight: 0.76,
              isEnabled: true,
              lastSignalText: 'Синхронизация ленты Cointelegraph RSS...',
              lastParsedAt: Date.now(),
              status: 'APPROVED',
              trustScore: 88.0,
              scamEditCount: 0,
              totalSignals: 0,
              winRateShadow: 0.66,
              profitFactor: 1.78,
              maxDrawdownPct: 3.8,
              daysInQuarantine: 30,
            },
          ];
          for (const rssItem of defaultRssToSeed) {
            const exists = filteredChannels.some(
              (c: any) =>
                String(c.username || '').toLowerCase().includes(rssItem.username.includes('coindesk') ? 'coindesk' : 'cointelegraph')
            );
            if (!exists) {
              filteredChannels.push(rssItem);
            }
          }
        }
        systemState.rssDefaultsSeeded = true;
        systemState.channels = filteredChannels;
      }
      if (Array.isArray(parsed.parsedNewsFeed) && parsed.parsedNewsFeed.length > 0) {
        // Purge synthetic/noise entries and re-sanitize symbol & sentiment scores on boot
        const NEWS_ONLY_SET = new Set([
          '@watcherguru',
          '@wublockchain',
          '@wublockchainenglish',
          '@cointelegraph',
          '@unfolded',
          '@whale_alert_io',
          'announcements.bybit.com',
        ]);
        const sanitizedFeed: any[] = [];
        const seenBootPrefixes = new Set<string>();
        for (const f of parsed.parsedNewsFeed) {
          const text = String(f?.rawText || '');
          const prefix = text.slice(0, 96).toLowerCase();
          if (
            !text ||
            seenBootPrefixes.has(prefix) ||
            String(f?.id || '').startsWith('news-init-') ||
            f?.sourceHandle === '@crypto_alpha_vip' ||
            f?.sourceHandle === '@bybit_whale_calls' ||
            (f?.sourceType === 'TELEGRAM' && f?.dataSource === 'L2_ORDERBOOK_SIGNAL') ||
            text.includes('Квантовый срез Bybit L2')
          ) {
            continue;
          }
          seenBootPrefixes.add(prefix);
          const isNewsItem =
            Boolean(f?.isNewsOnly) ||
            f?.sourceType === 'RSS' ||
            f?.sourceType === 'EXCHANGE_ANN' ||
            f?.dataSource === 'LIVE_RSS_FEED' ||
            f?.dataSource === 'LIVE_BYBIT_API' ||
            NEWS_ONLY_SET.has(String(f?.sourceHandle || '').toLowerCase());

          if (isNewsItem) {
            const reparsedNews = parseMarketNewsHeadline(text, { fallbackSymbol: 'BTCUSDT' });
            if (!reparsedNews.isRelevantNews) continue;
            const cleanSym = INSTITUTIONAL_WHITELIST_SET.has(reparsedNews.symbol) ? reparsedNews.symbol : 'BTCUSDT';
            sanitizedFeed.push({
              ...f,
              isNewsOnly: true,
              extractedSetup: undefined,
              symbol: cleanSym,
              sentiment: reparsedNews.sentiment,
              sentimentScore: reparsedNews.sentimentScore,
            });
          } else {
            const reparsedSig = parseTelegramSignalPost(text, { fallbackSymbol: 'BTCUSDT' });
            if (reparsedSig.isActionableSignal && (reparsedSig.sentiment === 'BULLISH' || reparsedSig.sentiment === 'BEARISH')) {
              const cleanSym = INSTITUTIONAL_WHITELIST_SET.has(reparsedSig.symbol) ? reparsedSig.symbol : 'BTCUSDT';
              sanitizedFeed.push({
                ...f,
                isNewsOnly: false,
                symbol: cleanSym,
                sentiment: reparsedSig.sentiment,
                sentimentScore: reparsedSig.sentimentScore,
              });
            } else {
              const reparsedNews = parseMarketNewsHeadline(text, { fallbackSymbol: 'BTCUSDT' });
              if (!reparsedNews.isRelevantNews) continue;
              const cleanSym = INSTITUTIONAL_WHITELIST_SET.has(reparsedNews.symbol) ? reparsedNews.symbol : 'BTCUSDT';
              sanitizedFeed.push({
                ...f,
                isNewsOnly: true,
                extractedSetup: undefined,
                symbol: cleanSym,
                sentiment: reparsedNews.sentiment,
                sentimentScore: reparsedNews.sentimentScore,
              });
            }
          }
        }
        systemState.parsedNewsFeed = sanitizedFeed;
      }
      if (parsed.telegramBot && typeof parsed.telegramBot === 'object') {
        const sanitizedToken = isValidTelegramBotToken(parsed.telegramBot.botToken)
          ? parsed.telegramBot.botToken.trim()
          : DEFAULT_TG_BOT_TOKEN;
        const sanitizedUsername = isKeyValid(parsed.telegramBot.botUsername)
          ? parsed.telegramBot.botUsername.trim()
          : DEFAULT_TG_BOT_USERNAME;
        const rawSubs = Array.isArray(parsed.telegramBot.subscribers)
          ? parsed.telegramBot.subscribers
          : systemState.telegramBot.subscribers;
        const validSubs = rawSubs.filter((s: any) => s && isValidTelegramChatId(s.chatId));

        const rawRecent = Array.isArray(parsed.telegramBot.recentMessages)
          ? parsed.telegramBot.recentMessages
          : systemState.telegramBot.recentMessages;

        systemState.telegramBot = {
          ...systemState.telegramBot,
          ...parsed.telegramBot,
          botToken: sanitizedToken,
          botUsername: sanitizedUsername.startsWith('@') ? sanitizedUsername : `@${sanitizedUsername}`,
          botFirstName: sanitizeCleanText(parsed.telegramBot.botFirstName || 'ZimaTrade Bot'),
          verified: isValidTelegramBotToken(sanitizedToken) ? Boolean(parsed.telegramBot.verified ?? true) : false,
          lastError: isValidTelegramBotToken(sanitizedToken) ? null : parsed.telegramBot.lastError || null,
          toggles: {
            ...systemState.telegramBot.toggles,
            ...(parsed.telegramBot.toggles || {}),
          },
          subscribers: validSubs,
          recentMessages: rawRecent.map((m: any) => ({
            ...m,
            title: sanitizeCleanText(m.title),
            textPreview: sanitizeCleanText(m.textPreview),
          })),
        };
      }
      if (Array.isArray(parsed.shadowTrades)) {
        systemState.shadowTrades = parsed.shadowTrades.slice(0, 300);
      }
      if (Array.isArray(parsed.shadowEvaluations)) {
        systemState.shadowEvaluations = parsed.shadowEvaluations.slice(0, 40);
      }
      if (Array.isArray(parsed.shadowOpenPositions)) {
        systemState.shadowOpenPositions = parsed.shadowOpenPositions.slice(0, 30);
      }
      if (parsed.quantRegime && typeof parsed.quantRegime === 'object') {
        systemState.quantRegime = parsed.quantRegime;
      }
      if (parsed.microstructureSummary && typeof parsed.microstructureSummary === 'object') {
        systemState.microstructureSummary = parsed.microstructureSummary;
      }
      if (parsed.metaFilterStats && typeof parsed.metaFilterStats === 'object') {
        systemState.metaFilterStats = parsed.metaFilterStats;
      }
      if (parsed.makerExecutionStats && typeof parsed.makerExecutionStats === 'object') {
        systemState.makerExecutionStats = parsed.makerExecutionStats;
      }
      if (Array.isArray(parsed.agents) && parsed.agents.length > 0) {
        const catalogDefaults = FULL_STRATEGY_CATALOG.map((spec) => buildDefaultAgentFromSpec(spec));
        systemState.agents = catalogDefaults.map((defaultAgent) => {
          const spec = FULL_STRATEGY_CATALOG.find((s) => s.agentId === defaultAgent.agentId)!;
          const saved = parsed.agents.find((a: any) => a.agentId === defaultAgent.agentId);
          if (!saved) return defaultAgent;
          const freshDefaultBrain = defaultAgent.brain;
          const rawSavedHistory: any[] = Array.isArray(saved.brain?.rewardHistory)
            ? saved.brain.rewardHistory
            : [];

          const hasLegacySeedPrefix =
            rawSavedHistory.length >= 7 &&
            isSyntheticBrainHistoryLabel(rawSavedHistory[0]?.label);

          const postPrefixHistory = hasLegacySeedPrefix
            ? rawSavedHistory.slice(7)
            : rawSavedHistory;

          const cleanHistoryRaw = postPrefixHistory.filter(
            (pt: any) => pt && !isSyntheticBrainHistoryLabel(pt.label)
          );

          let runningCumReward = 0;
          const cleanHistory = cleanHistoryRaw.map((pt: any) => {
            const r = Number(pt.reward) || 0;
            runningCumReward = Number((runningCumReward + r).toFixed(3));
            return {
              ...pt,
              label: sanitizeCleanText(pt.label),
              reward: r,
              cumulativeReward: runningCumReward,
            };
          });

          const realEpochsCount = cleanHistory.filter((pt: any) =>
            String(pt.label || '').startsWith('Цикл #')
          ).length;
          const realOnlineUpdatesCount = cleanHistory.length - realEpochsCount;

          const resolvedMode: 'LIVE' | 'QUARANTINE' | 'DISABLED' =
            saved.mode === 'QUARANTINE' || saved.mode === 'DISABLED'
              ? saved.mode
              : 'LIVE'; // SHADOW agents migrated to LIVE (single mode)

          const realAgentTrades = systemState.closedTrades.filter(
            (t) => t.botId === defaultAgent.agentId
          );
          const shadowAgentTrades = (systemState.shadowTrades || []).filter(
            (t) => t.baseStrategyId === defaultAgent.agentId
          );

          const rawMutationCount = Math.max(0, Number(saved.mutationCount) || 0);
          const hasRunawayLegacyMutations = rawMutationCount > 10;

          return {
            ...defaultAgent,
            ...saved,
            mode: resolvedMode,
            strategyFamily: spec.strategyFamily,
            preferredEvents: [...spec.preferredEvents],
            directionBias: spec.directionBias,
            targetTpPct:
              typeof saved.targetTpPct === 'number' &&
              Number.isFinite(saved.targetTpPct) &&
              saved.targetTpPct >= 2.15 &&
              saved.targetTpPct <= 3.55 &&
              !hasRunawayLegacyMutations
                ? saved.targetTpPct
                : spec.targetTpPct,
            tpSlRatio:
              typeof saved.tpSlRatio === 'number' &&
              Number.isFinite(saved.tpSlRatio) &&
              saved.tpSlRatio >= 1.2 &&
              saved.tpSlRatio <= 2.3 &&
              !hasRunawayLegacyMutations
                ? saved.tpSlRatio
                : spec.tpSlRatio,
            riskPerTradePct:
              hasRunawayLegacyMutations ||
              typeof saved.riskPerTradePct !== 'number' ||
              saved.riskPerTradePct > 1.05 ||
              saved.riskPerTradePct < 0.65
                ? spec.riskPerTradePct
                : saved.riskPerTradePct,
            mutationCount: hasRunawayLegacyMutations ? 1 : rawMutationCount,
            leverage:
              typeof saved.leverage === 'number' && saved.leverage >= 2 && saved.leverage <= 5
                ? saved.leverage
                : spec.leverage,
            allowedSymbols:
              Array.isArray(saved.allowedSymbols) && saved.allowedSymbols.length > 0
                ? saved.allowedSymbols
                : [...spec.allowedSymbols],
            dynamicScreenerScan:
              typeof saved.dynamicScreenerScan === 'boolean'
                ? saved.dynamicScreenerScan
                : spec.dynamicScreenerScan,
            tradesCount: realAgentTrades.length,
            virtualBalance:
              isLegacy10k || typeof saved.virtualBalance !== 'number' || saved.virtualBalance > 500
                ? 20.0
                : saved.virtualBalance,
            name: sanitizeBotName(defaultAgent.agentId, saved.name || spec.name),
            isEnabled: isRetiredStrategyId(defaultAgent.agentId) ? false : Boolean(saved.isEnabled),
            brain: saved.brain
              ? {
                  ...freshDefaultBrain,
                  ...saved.brain,
                  weights: saved.brain.weights ? normalizeWeights(saved.brain.weights) : freshDefaultBrain.weights,
                  confidenceThreshold:
                    typeof saved.brain.confidenceThreshold === 'number'
                      ? hasRunawayLegacyMutations
                        ? Math.max(0.26, Math.min(0.28, saved.brain.confidenceThreshold))
                        : Math.max(0.26, saved.brain.confidenceThreshold)
                      : Math.max(0.26, freshDefaultBrain.confidenceThreshold),
                  atrMultiplier:
                    typeof saved.brain.atrMultiplier === 'number'
                      ? saved.brain.atrMultiplier
                      : freshDefaultBrain.atrMultiplier,
                  epochsTrained: hasLegacySeedPrefix
                    ? realEpochsCount
                    : Math.max(0, Number(saved.brain.epochsTrained) || 0),
                  onlineUpdatesCount: hasLegacySeedPrefix
                    ? realOnlineUpdatesCount
                    : Math.max(0, Number(saved.brain.onlineUpdatesCount) || 0),
                  rewardHistory: cleanHistory,
                  cumulativeReward: hasLegacySeedPrefix
                    ? runningCumReward
                    : cleanHistory.length > 0
                    ? runningCumReward
                    : 0,
                }
              : freshDefaultBrain,
          };
        });
      }
      if (Array.isArray(parsed.virtualPortfolios) && parsed.virtualPortfolios.length > 0) {
        systemState.virtualPortfolios = parsed.virtualPortfolios;
      }
      if (Array.isArray(parsed.portfolioLedger)) {
        systemState.portfolioLedger = parsed.portfolioLedger.slice(0, 300);
      }
      if (Array.isArray(parsed.exchangeFills)) {
        systemState.exchangeFills = parsed.exchangeFills.slice(0, 200);
      }
      if (Array.isArray(parsed.positionOwnership)) {
        systemState.positionOwnership = parsed.positionOwnership;
      }
      if (Array.isArray(parsed.riskEvents)) {
        systemState.riskEvents = parsed.riskEvents.slice(0, 150);
      }
      if (Array.isArray(parsed.shadowCandidates) && parsed.shadowCandidates.length > 0) {
        systemState.shadowCandidates = parsed.shadowCandidates.map((c: any) => ({
          ...c,
          autoApplyAllowed: false as const,
          params: { ...(c.params || {}), dcaEnabled: false as const },
        }));
      }
      if (
        parsed.killSwitchPolicy === 'BLOCK_NEW_ENTRIES_ONLY' ||
        parsed.killSwitchPolicy === 'EMERGENCY_CLOSE_AND_BLOCK'
      ) {
        systemState.killSwitchPolicy = parsed.killSwitchPolicy;
      }
      syncVirtualPortfolioAndOwnershipState();
      if (typeof parsed.savedAt === 'number') {
        lastSavedAtTs = parsed.savedAt;
      }
      savePersistedState();
    } else {
      savePersistedState();
    }
  } catch (err) {
    console.warn('Failed to load persisted state, using defaults:', err);
  }
}


// --- state-derived helpers (moved verbatim from server.ts) ---
export function recalculateRolling24hPnl(): number {
  const unblockCutoff = systemState.lastUnblockedAt || 0;
  const cutoff = Math.max(Date.now() - 86400000, unblockCutoff);
  const recentTrades = systemState.closedTrades.filter((t) => t.closedAt >= cutoff);
  const rollingSum = recentTrades.reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0);
  systemState.rolling24hPnlUsdt = Number(rollingSum.toFixed(2));
  return systemState.rolling24hPnlUsdt;
}

export function syncVirtualPortfolioAndOwnershipState(): VirtualPortfolio[] {
  const nowTs = Date.now();
  const baseCap = Math.max(0, Number(systemState.capitalUsdt) || 0);
  const currentPortfolios =
    Array.isArray(systemState.virtualPortfolios) && systemState.virtualPortfolios.length > 0
      ? systemState.virtualPortfolios
      : createDefaultVirtualPortfolios(baseCap, nowTs);

  const synced = syncPortfoliosWithAccount({
    portfolios: currentPortfolios,
    totalAccountCapitalUsdt: baseCap,
    activePositions: (systemState.activePositions || []).map((p: any) => ({
      symbol: String(p.symbol || ''),
      botId: p.botId,
      virtualPortfolioId: p.virtualPortfolioId || resolvePortfolioIdForStrategy(p.botId),
      qty: Number(p.qty) || 0,
      entryVwap: Number(p.entryVwap) || 0,
      leverage: Number(p.leverage) || 4,
      unrealizedPnl: Number(p.unrealizedPnl) || 0,
    })),
    nowTs,
  });
  systemState.virtualPortfolios = synced;

  let ownership: PositionOwnershipRecord[] = [];
  for (const p of systemState.activePositions || []) {
    if (!p?.symbol) continue;
    const botId = String(p.botId || 'manual-terminal');
    const vpId = p.virtualPortfolioId || resolvePortfolioIdForStrategy(botId);
    ownership = acquirePositionOwnership(ownership, {
      symbol: String(p.symbol),
      side: p.side === 'SHORT' ? 'SHORT' : 'LONG',
      ownerStrategyId: botId,
      ownerPortfolioId: vpId,
      clientOrderId: p.exchangeOrderId || p.id,
      exchangeOrderId: p.exchangeOrderId ?? null,
      acquiredAt: Number(p.openedAt) || nowTs,
      status: 'ACTIVE',
    });
  }
  for (const orphSym of systemState.orphanedSymbols || []) {
    if (!orphSym) continue;
    ownership = acquirePositionOwnership(ownership, {
      symbol: String(orphSym),
      side: 'LONG',
      ownerStrategyId: 'okx-orphaned',
      ownerPortfolioId: 'vp-reserve',
      acquiredAt: nowTs,
      status: 'ORPHANED',
    });
  }
  systemState.positionOwnership = ownership;
  return synced;
}

// Freqtrade-style Symbol Cooldown & StoplossGuard Map (prevents whipsaw/revenge re-entry after SL)
export const symbolCooldowns: Record<string, SymbolCooldownEntry> = {};

// Per-bot re-entry cooldown after a position closes: key `${botId}:${symbol}` -> untilTs
export const botReentryCooldowns: Record<string, number> = {};
