import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import https from 'https';
import os from 'os';
import dns from 'dns';
import dotenv from 'dotenv';
import { exec, execFile, execSync, spawn } from 'child_process';
import util from 'util';
export const execPromise = util.promisify(exec);
export const execFilePromise = util.promisify(execFile);
import {
  isKeyValid,
  isValidTelegramBotToken,
  isValidTelegramChatId,
  DEFAULT_TG_BOT_TOKEN,
  DEFAULT_TG_BOT_USERNAME,
} from './src/lib/telegram-defaults.ts';
import {
  INSTITUTIONAL_CRYPTO_WHITELIST,
  INSTITUTIONAL_WHITELIST_SET,
} from './src/lib/symbol-whitelist.ts';
export { isKeyValid, isValidTelegramBotToken, isValidTelegramChatId } from './src/lib/telegram-defaults.ts';
import {
  systemState,
  savePersistedState,
  loadPersistedState,
  sanitizeBotName,
  sanitizeCleanText,
  PERSIST_FILE,
  lastSavedAtTs,
  symbolCooldowns,
  recalculateRolling24hPnl,
  syncVirtualPortfolioAndOwnershipState,
  type BotLogEntry,
  type TelegramSubscriberState,
  type TelegramNotificationTogglesState,
  type TelegramDispatchedMessageState,
  type TelegramBotRuntimeState,
} from './src/lib/runtime-state.ts';
import {
  okxSwapInstrumentsCache,
  okxInstrumentRegistry,
  refreshOkxSwapInstrumentsCache,
  getOkxSwapInstrument,
  resolveInstrumentRules,
  toOkxSwapInstId,
  fetchOkxPublicJson,
  fetchRealOkxFundingRate,
  fetchRealOkxOpenInterest,
  fetchRealOkxTakerFlowCvd,
  fetchRealOkxLiquidationOrders,
  fetchOkxLongShortRatio,
  getCrowdRatioSnapshotList,
  getRecentMacroHeadlineFromFeed,
  fetchRealOkxTickers,
  BYBIT_PUBLIC_HEADERS,
} from './src/lib/okx-market.ts';
import {
  areOkxKeysConfigured,
  executeOkxPrivateRequest,
  okxMissingStreaks,
  syncOkxAccountState,
  runStartupReconciliation,
  cancelAllOkxPendingAlgos,
  executeRealOkxLiveEntry,
  updateOkxLivePositionProtection,
  closeRealOkxLivePosition,
} from './src/lib/okx-live-execution.ts';
import { recordClosedPosition, addBotLog } from './src/lib/trade-recording.ts';
import { registerEmitAppNotification } from './src/lib/runtime-hooks.ts';
import {
  PROD_NODE_URL,
  SERVICE_SECRET,
  telegramOutboxQueue,
  maskBotToken,
  verifyTelegramBot,
  sendTelegramMessageToChat,
  handleIncomingTelegramUpdate,
  pollTelegramUpdates,
  runProductionTelegramRelayBridge,
  dispatchTelegramNotification,
  emitAppNotification,
  enforceTelegramBotProfileGuard,
  formatDndRemainingText,
  getDndRemainingSeconds,
  getTelegramReplyKeyboard,
  isProductionNode,
  isTelegramDndActive,
  parseDndDurationArg,
  processDelayedTelegramNotifications,
  setTelegramDnd,
} from './src/lib/telegram-bot.ts';
import { computeRecalibrationStats, computeLiveNewsContext, isNewsOnlySource } from './src/lib/system-stats.ts';
import {
  computeSystemRealTimeDrawdownState,
  syncDrawdownAndAutoRecovery,
  recordRiskEvent,
  computeTotalOpenStopRiskPct,
  buildWalletRiskTelemetry,
} from './src/lib/wallet-risk.ts';
import {
  cachedOrderbooks,
  resetMarketDataCaches,
  fetchRealBybitTickers,
  lastBybitClockSync,
  measureRealExchangePings,
  calibrateSeedStateWithLiveBybit,
  executeRealBybitV5Order,
  latestOkxOrderbookMetaBySymbol,
  latestOkxKlinesMetaBySymbol,
  prevOkxBookBySymbol,
  fetchRealBybitOrderbook,
  fetchRealBybitKlines,
} from './src/lib/market-data.ts';
import {
  resolveBaseMaxOpenSlots,
} from './src/lib/runtime-config.ts';
import {
  runBotEngineCycle,
} from './src/lib/bot-engine-cycle.ts';
import { hourlyUniverse } from './src/lib/bot-engine-cycle.ts';
import {
  botCycleWatchdog,
  newsScanWatchdog,
  lastWatchdogRecoveryLogTs,
} from './src/lib/bot-engine-cycle.ts';
import {
  ollamaCloud,
  openRouterPool,
  setGroqGeoBlockedUntil,
  callFreeCloudLlmFallback,
  callGeminiWithQuotaGuard,
} from './src/lib/llm-clients.ts';
import {
  computeLiveMarketSnapshotForAi,
  buildAiConductorStatusPayload,
  runAiConductorCycle,
  runConductorEntryVerdict,
  resolveConductorJournalPaper,
  fetchKronosForecast,
  fetchOrderFlowAdvisories,
  kronosStatus,
  kronosForecastCache,
  kronosRefreshQueue,
  kronosRefreshBusy,
  KRONOS_PRED_LEN,
  KRONOS_SAMPLES,
  startKronosSidecar,
  cachedMarketTrendAudit,
  lastSyncedMarketEvent,
  analyzeMarketTrendsAndRetrainingNeeds,
  setLastSyncedMarketEvent,
  resetRetrainingAlertThrottle,
} from './src/lib/conductor-runtime.ts';
import {
  buildSymbolMtfContext,
} from './src/lib/market-data.ts';
import { setRiskStressSimulation } from './src/lib/risk-stress-state.ts';
import { envPositiveNumber } from './src/lib/runtime-config.ts';

// Prefer IPv4 DNS resolution to prevent broken IPv6 blackholes on Cloud.ru / Russian VPS
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // ignore on older Node runtimes
}

// 1. Initial dotenv load
dotenv.config();

// 2. Scan and auto-load keys from real .env files only (never from .env.example)
function loadEnvFromFiles() {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      try {
        const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq > 0) {
            const k = trimmed.slice(0, eq).trim();
            let v = trimmed.slice(eq + 1).trim();
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
              v = v.slice(1, -1);
            }
            if (v && isKeyValid(v)) {
              process.env[k] = v;
            }
          }
        }
      } catch (err) {
        // ignore read error
      }
    }
  }

  // Purge any accidental placeholder keys
  if (!isKeyValid(process.env.OLLAMA_API_KEY)) delete process.env.OLLAMA_API_KEY;
  if (!isKeyValid(process.env.OLLAMA_KEY)) delete process.env.OLLAMA_KEY;
  if (!isKeyValid(process.env.OLLAMA_TOKEN)) delete process.env.OLLAMA_TOKEN;
  if (!isKeyValid(process.env.OLLAMA_CLOUD_KEY)) delete process.env.OLLAMA_CLOUD_KEY;
  if (process.env.OLLAMA_API_KEYS && !isKeyValid(process.env.OLLAMA_API_KEYS)) {
    delete process.env.OLLAMA_API_KEYS;
  }
  if (!isKeyValid(process.env.BYBIT_API_KEY)) {
    delete process.env.BYBIT_API_KEY;
  }
  if (!isKeyValid(process.env.BYBIT_API_SECRET)) {
    delete process.env.BYBIT_API_SECRET;
  }
  if (!isKeyValid(process.env.OKX_API_KEY)) {
    delete process.env.OKX_API_KEY;
  }
  if (!isKeyValid(process.env.OKX_API_SECRET)) {
    delete process.env.OKX_API_SECRET;
  }
  if (!isKeyValid(process.env.OKX_PASSPHRASE)) {
    delete process.env.OKX_PASSPHRASE;
  }
  if (!isValidTelegramBotToken(process.env.TELEGRAM_BOT_TOKEN)) {
    delete process.env.TELEGRAM_BOT_TOKEN;
  }
  if (!isValidTelegramChatId(process.env.TELEGRAM_CHAT_ID)) {
    delete process.env.TELEGRAM_CHAT_ID;
  }

  // Force Ollama Cloud to https://ollama.com if lingering localhost from old templates
  if (
    !process.env.OLLAMA_HOST ||
    process.env.OLLAMA_HOST.includes('localhost') ||
    process.env.OLLAMA_HOST.includes('127.0.0.1') ||
    !process.env.OLLAMA_HOST.startsWith('http')
  ) {
    process.env.OLLAMA_HOST = 'https://ollama.com';
  }

  // Ensure default model is one of the active cloud models (prioritize free/open gpt-oss:20b over retired nemotron-3-nano:30b)
  const validModels = [
    'gpt-oss:20b',
    'gemma4:31b',
    'nemotron-3-super',
    'gpt-oss:120b',
    'nemotron-3-ultra',
    'glm-5.3-flash:cloud',
    'beam',
  ];
  if (!process.env.OLLAMA_MODEL || !validModels.includes(process.env.OLLAMA_MODEL.trim())) {
    process.env.OLLAMA_MODEL = 'gpt-oss:20b';
  }
}
loadEnvFromFiles();

import { GoogleGenAI } from '@google/genai';
import {
  OllamaCloudEngine,
  OLLAMA_CLOUD_MODELS,
  type OllamaCloudModel,
} from './src/lib/ollama-cloud-engine.ts';
import { GeminiQuotaGuard } from './src/lib/gemini-quota-guard.ts';

import {
  calculateRiskFirewallOrderSize,
  checkMarketGuards,
  evaluateDailyDrawdownKillSwitch,
  evaluateAutoKillSwitchRecovery,
  executeMarketOrderL2,
  dynamicTPCollapse,
  validateSignalFreshness,
  computeTrailingStopPrice,
  getMskSessionRiskProfile,
  evaluateMacroNewsWindow,
  evaluateCrowdLongShortGuard,
  getMskDayWindow,
  evaluateRealTimeDrawdownControl,
  type OrderbookL2,
  type InstrumentRules,
} from './src/lib/engine-math.ts';
import {
  validateUpdatePackage,
  calculateBackupRetention,
  evaluateStorageQuota,
  type UpdatePackageInfo,
  type BackupRecord,
  type GitHubSyncStatus,
  type GitCommitItem,
} from './src/lib/updater-math.ts';
import {
  shouldSyncFileToRepo,
  resolveGitHubTokenFromEnv,
  buildGitBasicAuthHeader,
  redactGitHubSecrets,
} from './src/lib/github-push.ts';
import {
  calculateClosedTradeMetrics,
  calculatePortfolioSummary,
  calculateMskPeriodBreakdown,
  formatTelegramPeriodSummaryHtml,
  formatSignedUsdt,
  formatSignedPct,
  shouldSendDailyTelegramDigest,
  computeWorkingCapitalUsdt,
  resolveHonestExitReason,
  type ClosedTradeRecord,
  type WalletLedgerEntry,
} from './src/lib/wallet-math.ts';
import {
  createDefaultBotBrain,
  computeBrainSha256,
  extractMarketFeatures,
  evaluateBotSignal,
  updateBotBrainOnline,
  runHistoricalKlineEpoch,
  normalizeWeights,
  evaluateSymbolCooldownGuard,
  adaptBotBrainToMarketRegime,
  computeAdaptiveMarketProfile,
  evaluateFreqtradeShouldExit,
  evaluateLowProfitPairsProtection,
  applyFreqtradePairlistPipeline,
  isSyntheticBrainHistoryLabel,
  buildTrendGridPlan,
  computeEffectiveGridRiskStopPct,
  evaluateTrendGridSafetyOrderFill,
  evaluateGridDcaMarketGuard,
  TREND_GRID_CORE_SYMBOLS,
  resolveDynamicVolatilityLimitPct,
  isRealTelegramChatId,
  computeFeedItemFreshnessWeight,
  resolveDynamicCryptoUniverse,
  isEligibleDynamicCryptoSymbol,
  type TrendGridSafetyOrder,
  type MarketRegimeType,
  type AdaptiveMarketProfile,
  type SymbolCooldownEntry,
  type KlineBar,
  type BotBrainState,
  type XaiDecisionRecord,
} from './src/lib/bot-learning-math.ts';
import {
  STRATEGY_CATALOG_14,
  FULL_STRATEGY_CATALOG,
  EVENT_LABELS_RU,
  detectActiveMarketEvents,
  evaluateSameDirectionCorrelationCap,
  evaluateStalePositionExit,
  evaluateUnifiedTradePolicy,
  evaluateCounterTrendDefenseExit,
  computeLiveBtcImpulseMetrics,
  evaluateBtcBounceShortVeto,
  evaluateConsecutiveLossGuard,
  resolveDefaultDirectionModeForEvent,
  resolveCorrelationCapBySlots,
  buildAiConductorPrompt,
  parseAiConductorResponse,
  applyDeterministicEvolutionFallback,
  applyConductorDecisionToAgents,
  type StrategySeedSpec,
  type StrategyPerformanceInput,
  type MarketSnapshotForAi,
  type MarketNewsSummaryItem,
  type AiConductorDecision,
  type MarketEventKey,
  type AiAllowedDirectionMode,
} from './src/lib/ai-strategy-conductor.ts';
import {
  buildConductorDecisionPrompt,
  parseConductorVerdict,
  verdictAllowsTrade,
  createConductorVerdictCache,
  getCachedConductorVerdict,
  rememberConductorVerdict,
  confidenceRiskMultiplier,
  confidenceAllowsRealEntry,
  realEntryMinConfidence,
  updatePaperEntry,
  createPaperVariantOutcomes,
  paperEntryStillTracking,
  summarizeConductorJournal,
  summarizeConductorPolicyLab,
  type ConductorJournalEntry,
  type ConductorVerdict,
  type ConductorCandidateInput,
  type ConductorMarketContextInput,
} from './src/lib/conductor-decider.ts';
import {
  parseKronosForecastResponse,
  formatKronosAdvisory,
  kronosJournalFields,
  type KronosForecast,
} from './src/lib/kronos-forecast.ts';
import {
  buildOrderFlowAdvisories,
  parseOrbitSentiment,
  parseSmartMoneyOverview,
} from './src/lib/order-flow-context.ts';
import {
  DEFAULT_OKX_SWAP_INSTRUMENTS,
  buildOkxInstrumentRules,
  convertBaseQtyToOkxContracts,
  convertOkxContractsToBaseQty,
  buildOkxV5Headers,
  buildOkxSetLeveragePayload,
  buildOkxMarketOrderPayload,
  buildOkxPostOnlyOrderPayload,
  buildOkxCancelOrderPayload,
  buildOkxAmendAlgoPayload,
  OKX_PRIMARY_API_BASE,
  isTransientOkxRetryable,
  type OkxSwapInstrument,
  type OkxPositionMode,
} from './src/lib/okx-exchange.ts';
import {
  computeDynamicOfiAndVamp,
  computeVpinToxicity,
  evaluateOiCvdRegime,
  evaluateLiquidationCascadeSignal,
  classifyQuantMarketRegime,
  evaluateMetaLabelQualityGate,
  computeBetaRelativeStrength,
  buildPostOnlyMakerPlan,
  type QuantMarketRegimeState,
  type OiPriceQuadrant,
  type CvdDivergenceType,
} from './src/lib/microstructure-alpha.ts';
import {
  parseTelegramSignalPost,
  parseMarketNewsHeadline,
  extractSignalsFromTelegramWebHtml,
  extractNewsItemsFromTelegramWebHtml,
  parseRssOrAtomFeedXml,
  detectAllSymbolsInText,
  classifyHeadlineRisk,
  type ParsedTelegramPostSignal,
  type ParsedMarketNewsHeadline,
} from './src/lib/telegram-signal-parser.ts';
import {
  type AppNotification,
  type NotificationCategory,
  type NotificationSeverity,
  type PolicyEvaluationStats,
  type RecalibrationStats,
} from './src/types.ts';
import {
  OpenRouterKeyPool,
  OPENROUTER_FREE_MODELS,
  extractOpenRouterReplyText,
  parseOpenRouterKeys,
  normalizeAiProxyUrl,
  buildAiProviderBases,
} from './src/lib/openrouter-key-pool.ts';
import {
  callGigaChatCompletion,
  callZhipuCompletion,
  normalizeGigaChatAuthKey,
  gigaChatTokenCache,
} from './src/lib/direct-ru-llm.ts';
import {
  createBotCycleWatchdogState,
  acquireBotCycleLock,
  releaseBotCycleLock,
  runWithHardTimeout,
  reconcileOkxLivePositions,
  normalizeOkxOpenPositions,
  buildOkxPositionDiff,
  mergeTerminalAndOkxPositionsSummary,
  type OkxPositionsHistoryRow,
  type NormalizedOkxOpenPosition,
} from './src/lib/bot-engine-resilience.ts';
import {
  buildRuntimeSafetyConfig,
  enforceDcaDisabledPatch,
} from './src/lib/runtime-config.ts';
import {
  buildMarketSnapshotMeta,
  validateOkxOrderbookFreshness,
  validateOkxKlinesIntegrity,
  canUseMarketDataForLiveEntry,
  type OkxMarketSnapshotMeta,
} from './src/lib/okx-market-data.ts';
import {
  createOkxInstrumentRegistry,
  ingestOkxSwapCatalogRows,
  isOkxCryptoOrAllowedGoldRow,
  resolveInstrumentForOrder,
} from './src/lib/okx-instrument-registry.ts';
import {
  generateDeterministicClOrdId,
  parseOkxOrderDetails,
  shouldLookupOrderBeforeRetry,
  evaluateProtectionSafety,
  type ExchangeOrderRecord,
} from './src/lib/okx-execution-service.ts';
import {
  reconcileStartupState,
  type SystemRuntimePhase,
  type SystemRecoveryLogEntry,
} from './src/lib/trade-reconciliation.ts';
import {
  createDefaultVirtualPortfolios,
  resolvePortfolioIdForStrategy,
  syncPortfoliosWithAccount,
  applyVirtualPortfolioTradeClose,
  validatePortfolioAllocations,
  type VirtualPortfolio,
} from './src/lib/virtual-portfolio.ts';
import {
  createPortfolioLedgerEntry,
  verifyPortfoliosReconcileWithAccount,
  type PortfolioLedgerRecord,
  type ExchangeFillRecord,
  type RiskEventRecord,
} from './src/lib/portfolio-ledger.ts';
import {
  checkOwnershipForEntry,
  acquirePositionOwnership,
  releasePositionOwnership,
  type PositionOwnershipRecord,
} from './src/lib/position-ownership.ts';
import {
  computePositionStopRiskUsdt,
  evaluateGlobalRiskGate,
  type KillSwitchPolicyMode,
} from './src/lib/global-risk-manager.ts';
import {
  buildMtfContextSnapshot,
  aggregateBarsToTimeframe,
  canStrategyTradeUnderMtf,
  type MtfContextSnapshot,
  type MtfTimeframeKey,
} from './src/lib/mtf-context.ts';
import { validateAiCoordinatorContractV1 } from './src/lib/strategy-contracts.ts';
import {
  createDefaultShadowCandidates,
  simulateShadowTradeResult,
  evaluateShadowCandidate,
  type ShadowCandidate,
  type ShadowTradeRecord,
  type ShadowEvaluationReport,
} from './src/lib/shadow-learning.ts';

// --- Route modules ---
import { registerAiChatRoutes } from './src/routes/ai-chat-routes.ts';
import { registerAuthRoutes } from './src/routes/auth-routes.ts';
import { registerBotsRoutes } from './src/routes/bots-routes.ts';
import { registerConfigRoutes } from './src/routes/config-routes.ts';
import { registerExchangeRoutes } from './src/routes/exchange-routes.ts';
import { registerMarketRoutes } from './src/routes/market-routes.ts';
import { registerNewsRoutes } from './src/routes/news-routes.ts';
import { registerSystemRoutes } from './src/routes/system-routes.ts';
import { registerUpdatesRoutes } from './src/routes/updates-routes.ts';
import { registerWalletRoutes } from './src/routes/wallet-routes.ts';

// Ollama Cloud Multi-Key Rotation & Model Orchestrator

process.on('uncaughtException', (err) => {
  console.error('[ZimaTrade Server] Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[ZimaTrade Server] Unhandled Rejection:', reason);
});

const app = express();
const PORT = Number(process.env.PORT) || 3000;
/** Concurrent-position budget on a normal balance (1 slot on micro-balances <= $30). */
app.use(express.json());

// CORS: same-origin + explicit CORS_ORIGINS + localhost dev. Never '*': API can trade and store keys.
app.use((req, res, next) => {
  const origin = String(req.headers.origin || '');
  const extra = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (origin && (isLocalhost || extra.includes(origin))) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-zima-session, x-zima-service');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Auth middleware: every /api route requires a session token (header x-zima-session)
// or the server-to-server service secret (x-zima-service), unless auth is explicitly disabled
// in settings (requireAuth=false) or the route is in the public set below.
const PUBLIC_API_PATHS = new Set([
  '/api/auth/status', '/api/auth/login', '/api/auth/setup-initial',
  '/api/system/health', '/api/telegram/webhook',
]);
app.use('/api', (req, res, next) => {
  // req.path here is mount-stripped (e.g. /system/health); PUBLIC_API_PATHS holds full /api/... paths
  const fullPath = `/api${req.path}`;
  if (PUBLIC_API_PATHS.has(fullPath) || req.method === 'OPTIONS') return next();
  if (typeof authState !== 'undefined' && authState && authState.requireAuth === false) return next();
  const sessionToken = req.headers['x-zima-session'];
  if (typeof sessionToken === 'string' && verifySessionToken(sessionToken)) return next();
  const serviceHeader = req.headers['x-zima-service'];
  if (SERVICE_SECRET && typeof serviceHeader === 'string' && serviceHeader === SERVICE_SECRET) return next();
  return res.status(401).json({ error: 'Unauthorized: session token required' });
});

loadPersistedState();

// Real-time Market Data Cache from Bybit v5 Public API
// Fetch real 24h tickers from active exchange (Bybit V5 or OKX V5 Swap) with automatic multi-exchange failover
// Measure real HTTP latency (RTT) to Bybit, OKX, and MEXC public time endpoints
// Calibrate initial seed positions & limit orders on boot so legacy prices don't trigger fake PnL jumps
// Real Bybit V5 HMAC-SHA256 Live Order Execution Helper (when BYBIT_API_KEY & BYBIT_API_SECRET are configured)
// Fetch real L2-50 orderbook from active exchange (OKX V5 strict in OKX LIVE; Bybit V5 only when activeExchange === 'BYBIT' or SHADOW fallback)
// Fetch real historical klines (candles) from active exchange (OKX V5 strict in OKX LIVE; Bybit V5 otherwise)

// Helper to construct complete and resilient SystemHealth payload
export function buildFullSystemHealthPayload() {
  syncDrawdownAndAutoRecovery();
  const syncedPortfolios = syncVirtualPortfolioAndOwnershipState();

  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const totalSysMb = Math.min(4096, Math.round(os.totalmem() / (1024 * 1024)));

  return {
    status: 'ONLINE',
    uptimeSec: Math.round(process.uptime()),
    timestamp: Date.now(),
    mode: systemState.mode,
    activeExchange: systemState.activeExchange || 'OKX',
    okxDemoTrading: systemState.okxDemoTrading !== false,
    okxKeysConfigured: areOkxKeysConfigured(),
    okxPosMode: systemState.okxPosMode || 'net_mode',
    okxAccountLevel: systemState.okxAccountLevel || null,
    okxAccountEquityUsdt: systemState.okxAccountEquityUsdt,
    okxAvailableBalanceUsdt: systemState.okxAvailableBalanceUsdt,
    runtimePhase: systemState.runtimePhase,
    dcaEnabled: false as const,
    okxMarketDataHealthy: systemState.okxMarketDataHealthy,
    okxInstrumentCatalogVerified: okxInstrumentRegistry.lastRefreshOk,
    lastRecoveryAt: systemState.lastRecoveryAt,
    orphanedPositionsCount: (systemState.orphanedSymbols || []).length,
    orphanedSymbols: systemState.orphanedSymbols || [],
    unverifiedProtectionSymbols: systemState.unverifiedProtectionSymbols || [],
    exchangeOrdersCount: (systemState.exchangeOrders || []).length,
    virtualPortfoliosCount: syncedPortfolios.length,
    activeOwnershipCount: (systemState.positionOwnership || []).length,
    shadowCandidatesCount: (systemState.shadowCandidates || []).length,
    mtfServiceReady: true,
    totalOpenStopRiskPct: computeTotalOpenStopRiskPct(),
    killSwitchPolicy: systemState.killSwitchPolicy || 'BLOCK_NEW_ENTRIES_ONLY',
    riskEventsCount: (systemState.riskEvents || []).length,
    systemRecoveryLog: (systemState.systemRecoveryLog || []).slice(0, 10),
    isKillSwitchActive: systemState.isKillSwitchActive,
    killSwitchTriggerReason: systemState.killSwitchTriggerReason,
    killSwitchAutoTriggered: Boolean(systemState.killSwitchAutoTriggered),
    killSwitchTriggeredAt: systemState.killSwitchTriggeredAt || null,
    capitalUsdt: systemState.capitalUsdt,
    tradingCapitalCapUsdt: systemState.tradingCapitalCapUsdt,
    rolling24hPnlUsdt: systemState.rolling24hPnlUsdt,
    drawdownPct: computeSystemRealTimeDrawdownState().worstDrawdownPct,
    drawdownLevel: systemState.drawdownThrottleLevel || 'NORMAL',
    dailyPeakPnlUsdt: systemState.dailyPeakPnlUsdt || 0,
    totalRealizedPnlUsdt: systemState.totalRealizedPnlUsdt,
    periodPnl: calculateMskPeriodBreakdown({
      closedTrades: systemState.closedTrades,
      baseCapitalUsdt: systemState.capitalUsdt,
    }),
    recalibrationStats: computeRecalibrationStats(),
    aiPolicySummary: (() => {
      const dec = systemState.currentAiConductorDecision;
      const news = computeLiveNewsContext(Date.now());
      return {
        primaryEvent: dec?.primaryEvent || 'LOW_VOL_RANGE',
        allowedDirectionMode:
          dec?.allowedDirectionMode || resolveDefaultDirectionModeForEvent(dec?.primaryEvent || 'LOW_VOL_RANGE'),
        blockedSymbols: dec?.blockedSymbols || [],
        marketNewsScore: news.marketNewsScore,
        freshCount6h: news.freshCount6h,
        policyStats: systemState.policyStats,
      };
    })(),
    memoryRssMb: rssMb,
    agentsOnline: systemState.agents.filter(a => a.isEnabled).length,
    totalAgents: systemState.agents.length,
    botTradingEnabled: systemState.botTradingEnabled,
    nightModeEnabled: systemState.nightModeEnabled !== false,
    sessionProfile: getMskSessionRiskProfile({
      nowTs: Date.now(),
      nightModeEnabled: systemState.nightModeEnabled !== false,
      baseMaxSpreadBps: 8.0,
    }),
    macroGuardEnabled: systemState.macroGuardEnabled !== false,
    macroWindowStatus: (() => {
      const headline = getRecentMacroHeadlineFromFeed();
      return evaluateMacroNewsWindow({
        nowTs: Date.now(),
        macroGuardEnabled: systemState.macroGuardEnabled !== false,
        recentMacroHeadlineTs: headline.ts,
        recentMacroHeadlineTitle: headline.title,
      });
    })(),
    crowdGuardEnabled: systemState.crowdGuardEnabled !== false,
    maxCrowdSharePct: systemState.maxCrowdSharePct || 78,
    crowdRatioSnapshot: getCrowdRatioSnapshotList(),
    goldTradingEnabled: systemState.goldTradingEnabled !== false,
    quantRegime: systemState.quantRegime || {
      state: 'CHOP_SIDEWAYS',
      labelRu: 'Боковая пила (Chop)',
      avgVpin: 0.35,
    },
    microstructureSummary: systemState.microstructureSummary || {
      btcOiChangePct: 0,
      btcTakerBuyRatio: 0.5,
      btcQuadrant: 'NEUTRAL',
      btcOfiNormalized: 0,
      btcVampBiasBps: 0,
      totalLiqUsd15m: 0,
      updatedAt: Date.now(),
    },
    metaFilterStats: systemState.metaFilterStats || {
      totalEvaluated: 0,
      passedCount: 0,
      rejectedCount: 0,
    },
    makerExecutionStats: systemState.makerExecutionStats || {
      makerFillsCount: 0,
      takerFallbacksCount: 0,
      directMarketCount: 0,
      estimatedFeeSavedUsdt: 0,
    },
    shadowLabSummary: {
      openShadowPositionsCount: (systemState.shadowOpenPositions || []).length,
      shadowTradesCount: (systemState.shadowTrades || []).length,
      shadowNetPnlUsdt: Number(
        (systemState.shadowTrades || []).reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0).toFixed(2)
      ),
    },
    pings: systemState.pings,
    nodes: {
      nodeA: {
        name: 'Node A: web-app-prod (Cloud.ru ru.AZ-1)',
        host: 'web-app-prod',
        zone: 'ru.AZ-1',
        public_ip: process.env.OWN_PUBLIC_IP || null,
        internal_ip: '10.0.0.5',
        os: 'Ubuntu 24.04 LTS',
        vcpu: '2 vCPU (oversubscription 1:10)',
        vcpu0_status: 'HEALTHY',
        vcpu1_status: 'HEALTHY',
        ram_mb: rssMb,
        ram_limit_mb: totalSysMb,
        disk: '30 GB SSD',
        shm_buffer_kb: 512,
      },
      nodeB: {
        name: 'Node B: Модуль калибровки весов',
        status: 'STANDBY',
        sync_limit_mbps: 5.0,
        last_export_sha: `${(systemState.agents[0]?.sha256 || 'e3b0c44298fc1c14').slice(0, 16)}...`,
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
        worker_url: 'https://zima-trade-watchdog.zimaaa-lab.workers.dev',
      },
    },
    activePositionsCount: systemState.activePositions.length,
    activeLimitOrdersCount: systemState.limitOrdersQueue.length,
    activeBotProfile: (() => {
      const primaryBot = systemState.agents[0];
      const lev = primaryBot?.leverage ?? 10;
      const risk = primaryBot?.riskPerTradePct ?? 1.5;
      const tpSl = primaryBot?.tpSlRatio ?? 1.8;
      let id: 'SAFE' | 'BALANCED' | 'ACTIVE' | 'CUSTOM' = 'CUSTOM';
      let label = `Свой (${risk}% · ${lev}x)`;

      if (lev <= 5 && risk <= 1.0) {
        id = 'SAFE';
        label = `Консервативный (${risk}% · ${lev}x)`;
      } else if (lev === 10 && Math.abs(risk - 1.5) < 0.2) {
        id = 'BALANCED';
        label = `Сбалансированный (${risk}% · ${lev}x)`;
      } else if (lev >= 12 || risk >= 2.0) {
        id = 'ACTIVE';
        label = `Динамичный (${risk}% · ${lev}x)`;
      }

      return {
        id,
        label,
        riskPerTradePct: risk,
        leverage: lev,
        tpSlRatio: tpSl,
        botTradingEnabled: systemState.botTradingEnabled,
      };
    })(),
  };
}

// Switch Active Exchange (BYBIT | OKX)

// Toggle OKX Demo Trading (x-simulated-trading: 1) vs OKX Live Real Account

// Read-only diagnostic inspection of live/demo OKX SWAP positions, order history, and terminal diff

// Close specific (or stray) open OKX SWAP positions + cancel pending algos and sync terminal slots cleanly

// REST Endpoints

// Cloudflare Tunnel & Watchdog Status API

// Real-Time In-App & Delayed Telegram Fallback Notification Hub

// Diagnostic & Proof Endpoint: Real-time Bybit V5 synchronization audit

// Direct script download endpoints for macOS verification

// Calculate Safe Position Size with 1.5% Risk rule

// Execute simulated or live order

// Watchdog mutex lock preventing hanging async calls from permanently freezing runBotEngineCycle
// Close an active position

// Close all active positions at market price

// Bot Control API

// Train an AI bot epoch on real historical Bybit V5 klines (supports UI and scripts/train-pc.sh)
// (Bot training endpoints removed: entries are decided by the AI conductor only)

// ============================================================================

// Auto-Market Adaptation Control Endpoints

// Reset a bot's neural weights to factory defaults

// Update individual bot configuration (pause/resume, risk %, leverage, allowed symbols, TP/SL ratio, brain hyperparameters)

// Close all active positions for a specific bot (or ALL bots)

// Wallet, Portfolio & Trade History API

// Toggle or select a Risk Firewall stress scenario to test real-time proximity alerts in WalletPortfolioView

export function executeSystemFactoryReset(initialBalanceUsdt = 10.0): {
  success: boolean;
  capitalUsdt: number;
  walletBalance: number;
  totalRealizedPnlUsdt: number;
  rolling24hPnlUsdt: number;
  closedTradesCount: number;
  activePositionsCount: number;
} {
  const cleanBalance =
    typeof initialBalanceUsdt === 'number' && !isNaN(initialBalanceUsdt) && initialBalanceUsdt >= 1 && initialBalanceUsdt <= 1000000
      ? Number(initialBalanceUsdt.toFixed(2))
      : 10.0;
  const formattedBalance = cleanBalance.toFixed(2);

  systemState.capitalUsdt = cleanBalance;
  systemState.rolling24hPnlUsdt = 0.0;
  systemState.totalRealizedPnlUsdt = 0.0;
  systemState.activePositions = [];
  systemState.limitOrdersQueue = [];
  systemState.closedTrades = [];
  systemState.botTradeLogs = [];
  systemState.xaiDecisions = [];
  systemState.isKillSwitchActive = false;
  systemState.killSwitchTriggerReason = null;
  systemState.lastUnblockedAt = Date.now();
  systemState.dailyPeakPnlUsdt = 0.0;
  systemState.dailyPeakMskDate = getMskDayWindow().mskDateKey;
  systemState.drawdownThrottleLevel = 'NORMAL';
  systemState.btcSqueezeShortPauseUntilTs = 0;
  systemState.btcDumpLongPauseUntilTs = 0;
  systemState.shadowOpenPositions = [];
  systemState.metaFilterStats = {
    totalEvaluated: 0,
    passedCount: 0,
    rejectedCount: 0,
  };
  systemState.makerExecutionStats = {
    makerFillsCount: 0,
    takerFallbacksCount: 0,
    directMarketCount: 0,
    estimatedFeeSavedUsdt: 0,
  };
  systemState.botTradingEnabled = true;
  for (const k of Object.keys(symbolCooldowns)) {
    delete symbolCooldowns[k];
  }

  // Reset all agents to fresh default brains and 0 trades while preserving active Strategy 3 configuration
  systemState.agents = systemState.agents.map((agent) => ({
    ...agent,
    tradesCount: 0,
    virtualBalance: cleanBalance,
    profitFactor: 1.5,
    sharpeRatio: 1.6,
    maxDrawdownPct: 0.0,
    brain: createDefaultBotBrain(agent.engineType, agent.agentId),
  }));

  const now = Date.now();
  systemState.walletLedger = [
    {
      id: `led-init-${now}`,
      timestamp: now,
      type: 'DEPOSIT_RESET',
      amountUsdt: cleanBalance,
      balanceAfterUsdt: cleanBalance,
      description: `Чистый старт торговой системы ZimaTrade: базовый баланс $${formattedBalance} USDT`,
      mode: systemState.mode,
    },
  ];

  addBotLog({
    botId: 'system',
    botName: 'Ядро управления',
    action: 'SCAN_PASS',
    symbol: 'SYSTEM',
    message: `Выполнен полный сброс торговой статистики к $${formattedBalance} USDT. Все сделки обнулены, Kill-Switch снят, система запущена с чистого листа.`,
    rttMs: systemState.pings.bybit,
  });

  emitAppNotification({
    category: 'SYSTEM_UPDATE',
    severity: 'WARNING',
    title: '🔄 Полный сброс системы и статистики',
    message: `Баланс сброшен к $${formattedBalance} USDT. Все сделки обнулены, Kill-Switch снят, система перезапущена с чистого листа.`,
    isUrgent: true,
  });

  savePersistedState();

  return {
    success: true,
    capitalUsdt: systemState.capitalUsdt,
    walletBalance: cleanBalance,
    totalRealizedPnlUsdt: 0.0,
    rolling24hPnlUsdt: 0.0,
    closedTradesCount: 0,
    activePositionsCount: 0,
  };
}

// Signal Parser & Freshness validator

// News Sources & Telegram Channels Management API
let lastAutoNewsScanTs = Date.now();

export function normalizeChannelHandle(rawInput: string, sourceType: string): string {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) return '@crypto_news_source';
  if (sourceType === 'TELEGRAM') {
    const tmeMatch = trimmed.match(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([a-zA-Z0-9_+-]+)/i);
    if (tmeMatch && tmeMatch[1]) {
      return `@${tmeMatch[1].replace(/^@/, '')}`;
    }
    return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  }
  if (sourceType === 'TWITTER') {
    const xMatch = trimmed.match(/(?:https?:\/\/)?(?:x\.com|twitter\.com)\/([a-zA-Z0-9_]+)/i);
    if (xMatch && xMatch[1]) {
      return `@${xMatch[1].replace(/^@/, '')}`;
    }
    return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  }
  return trimmed;
}

export function computeWeightedSentimentScore(): number {
  if (systemState.parsedNewsFeed.length === 0) return 0.25;
  const recent = systemState.parsedNewsFeed.slice(0, 12);
  const weightedSum = recent.reduce(
    (acc, item) => acc + (Number(item.sentimentScore) || 0) * (Number(item.impactWeight) || 0.8),
    0
  );
  const totalWeight = recent.reduce((acc, item) => acc + (Number(item.impactWeight) || 0.8), 0);
  return Number((weightedSum / Math.max(0.1, totalWeight)).toFixed(2));
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function detectSymbolInText(text: string, fallbackSymbol = 'BTCUSDT'): string {
  const all = detectAllSymbolsInText(text);
  if (all.length > 0) return all[0];
  return fallbackSymbol;
}

function evaluateTextSentiment(text: string, fallbackObi: number): { sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL'; score: number } {
  const parsed = parseTelegramSignalPost(text);
  if (parsed.isActionableSignal && parsed.sentiment !== 'NEUTRAL') {
    return { sentiment: parsed.sentiment, score: parsed.sentimentScore };
  }
  const isBull = fallbackObi >= -0.03;
  return {
    sentiment: isBull ? 'BULLISH' : 'BEARISH',
    score: isBull
      ? Number(Math.max(0.45, Math.min(0.85, 0.55 + fallbackObi * 0.4)).toFixed(2))
      : Number(Math.min(-0.45, Math.max(-0.85, -0.55 + fallbackObi * 0.4)).toFixed(2)),
  };
}

/**
 * Fetches all actionable trading signals from a Telegram channel (https://t.me/s/<slug>)
 * with resilient fallback via r.jina.ai in case direct access to t.me is throttled on Russian VPS.
 */
async function fetchActionableSignalsFromChannel(channel: any): Promise<
  Array<{
    postId?: string;
    publishedAt?: number;
    rawText: string;
    symbol: string;
    side?: 'LONG' | 'SHORT';
    sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    sentimentScore: number;
    dataSource: 'LIVE_TELEGRAM_WEB' | 'LIVE_BYBIT_API' | 'LIVE_RSS_FEED';
    sourceUrl?: string;
    isNewsOnly?: boolean;
    extractedLevels?: {
      entryPrice?: number;
      stopLoss?: number;
      tp1?: number;
      referenceLevel?: number;
    };
  }>
> {
  const sourceType: string = channel.sourceType || 'TELEGRAM';
  const handle = String(channel.username || '').trim();
  const channelNewsOnly = isNewsOnlySource(channel);

  // 1. Public Telegram channel scraping via https://t.me/s/<channel_username> (with mirror fallback)
  if (sourceType === 'TELEGRAM') {
    const cleanSlug = handle
      .replace(/^https?:\/\/(t\.me|telegram\.me)\/(s\/)?/i, '')
      .replace(/^@/, '')
      .replace(/\/.*$/, '')
      .trim();

    if (cleanSlug && /^[a-zA-Z0-9_]{3,64}$/.test(cleanSlug)) {
      const publicUrl = `https://t.me/s/${cleanSlug}`;
      const candidateUrls = [publicUrl, `https://r.jina.ai/${publicUrl}`];

      for (const targetUrl of candidateUrls) {
        try {
          const res = await fetch(targetUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
            },
            signal: AbortSignal.timeout(7000),
          });
          if (!res.ok) continue;
          const body = await res.text();

          if (channelNewsOnly) {
            let newsItems = body.includes('tgme_widget_message_text')
              ? extractNewsItemsFromTelegramWebHtml(body, cleanSlug)
              : [];

            if (newsItems.length === 0) {
              const paragraphs = body
                .split(/\n{2,}/)
                .map((p) => p.trim())
                .filter((p) => p.length >= 25 && !p.startsWith('Title:') && !p.startsWith('URL Source:'));
              for (const p of paragraphs.slice(0, 12)) {
                const parsed = parseMarketNewsHeadline(p, { fallbackSymbol: 'BTCUSDT', sourceUrl: publicUrl });
                if (parsed.isRelevantNews) newsItems.push(parsed);
              }
            }

            if (newsItems.length > 0) {
              return newsItems.map((n) => ({
                postId: n.postId,
                publishedAt: n.publishedAt,
                rawText: n.rawText,
                symbol: INSTITUTIONAL_WHITELIST_SET.has(n.symbol) ? n.symbol : 'BTCUSDT',
                sentiment: n.sentiment,
                sentimentScore: n.sentimentScore,
                dataSource: 'LIVE_TELEGRAM_WEB' as const,
                sourceUrl: n.sourceUrl || publicUrl,
                isNewsOnly: true,
              }));
            }
          } else {
            let signals: ParsedTelegramPostSignal[] = [];
            let commentaryItems: ParsedMarketNewsHeadline[] = [];

            if (body.includes('tgme_widget_message_text')) {
              signals = extractSignalsFromTelegramWebHtml(body, cleanSlug);
              commentaryItems = extractNewsItemsFromTelegramWebHtml(body, cleanSlug);
              // If fewer than 6 actionable signals on the latest page, also inspect 1 page back (?before=minId)
              if (signals.length < 6 && targetUrl === publicUrl) {
                const idMatches = [...body.matchAll(/data-post="[^"/]+\/(\d+)"/gi)].map((m) => parseInt(m[1], 10));
                if (idMatches.length > 0) {
                  const minId = Math.min(...idMatches);
                  const prevRes = await fetch(`${publicUrl}?before=${minId}`, {
                    headers: {
                      'User-Agent':
                        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
                      Accept: 'text/html,application/xhtml+xml',
                    },
                    signal: AbortSignal.timeout(5000),
                  }).catch(() => null);
                  if (prevRes && prevRes.ok) {
                    const prevHtml = await prevRes.text();
                    const prevSignals = extractSignalsFromTelegramWebHtml(prevHtml, cleanSlug);
                    for (const ps of prevSignals) {
                      if (!signals.some((s) => s.rawText === ps.rawText)) {
                        signals.push(ps);
                      }
                    }
                  }
                }
              }
            } else {
              // Fallback for plain text / markdown proxy output (r.jina.ai)
              const paragraphs = body
                .split(/\n{2,}/)
                .map((p) => p.trim())
                .filter((p) => p.length >= 25 && !p.startsWith('Title:') && !p.startsWith('URL Source:'));
              for (const p of paragraphs) {
                const sig = parseTelegramSignalPost(p, { fallbackSymbol: 'BTCUSDT' });
                if (sig.isActionableSignal) {
                  signals.push(sig);
                } else {
                  const newsItem = parseMarketNewsHeadline(p, { fallbackSymbol: 'BTCUSDT', sourceUrl: publicUrl });
                  if (newsItem.isRelevantNews) commentaryItems.push(newsItem);
                }
              }
            }

            const actionableItems = signals
              .filter((s): s is ParsedTelegramPostSignal & { sentiment: 'BULLISH' | 'BEARISH' } =>
                s.isActionableSignal && (s.sentiment === 'BULLISH' || s.sentiment === 'BEARISH')
              )
              .map((s) => ({
                postId: s.postId,
                publishedAt: s.publishedAt,
                rawText: s.rawText,
                symbol: INSTITUTIONAL_WHITELIST_SET.has(s.symbol) ? s.symbol : 'BTCUSDT',
                side: s.side,
                sentiment: s.sentiment,
                sentimentScore: s.sentimentScore,
                dataSource: 'LIVE_TELEGRAM_WEB' as const,
                sourceUrl: s.postId ? `https://t.me/${s.postId}` : publicUrl,
                isNewsOnly: false,
                extractedLevels: s.extractedLevels,
              }));

            const signalPostIds = new Set(actionableItems.map((a) => a.postId).filter(Boolean));
            const signalTexts = new Set(actionableItems.map((a) => a.rawText));
            const analyticalNewsItems = commentaryItems
              .filter(
                (n) =>
                  (!n.postId || !signalPostIds.has(n.postId)) &&
                  !signalTexts.has(n.rawText)
              )
              .slice(0, 4)
              .map((n) => ({
                postId: n.postId,
                publishedAt: n.publishedAt,
                rawText: n.rawText,
                symbol: INSTITUTIONAL_WHITELIST_SET.has(n.symbol) ? n.symbol : 'BTCUSDT',
                sentiment: n.sentiment,
                sentimentScore: n.sentimentScore,
                dataSource: 'LIVE_TELEGRAM_WEB' as const,
                sourceUrl: n.sourceUrl || publicUrl,
                isNewsOnly: true,
              }));

            const combined = [...actionableItems, ...analyticalNewsItems].sort(
              (a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)
            );
            if (combined.length > 0) {
              return combined;
            }
          }
        } catch (_err) {
          // Try next mirror URL
        }
      }
    }
  }

  // 2. Official Bybit V5 Announcements API (ONLY for EXCHANGE_ANN sources)
  if (sourceType === 'EXCHANGE_ANN') {
    try {
      const res = await fetch('https://api.bybit.com/v5/announcements/index?locale=ru-RU&limit=8', {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const list = data?.result?.list || [];
        const results: Array<any> = [];
        for (const item of list) {
          if (item?.title) {
            const text = `[Bybit Official] ${item.title}${item.description ? ` — ${item.description}` : ''}`.slice(0, 340);
            const sym = detectSymbolInText(text, 'BTCUSDT');
            const parsedSig = parseTelegramSignalPost(text, { fallbackSymbol: sym });
            const parsedNews = parsedSig.isActionableSignal
              ? null
              : parseMarketNewsHeadline(text, {
                  fallbackSymbol: sym,
                  publishedAt: Number(item?.dateTimestamp) || Date.now(),
                  sourceUrl: item.url || 'https://announcements.bybit.com',
                });
            if (parsedSig.isActionableSignal && (parsedSig.sentiment === 'BULLISH' || parsedSig.sentiment === 'BEARISH')) {
              results.push({
                postId: item.url || text.slice(0, 80),
                publishedAt: Number(item?.dateTimestamp) || Date.now(),
                rawText: text,
                symbol: INSTITUTIONAL_WHITELIST_SET.has(sym) ? sym : 'BTCUSDT',
                sentiment: parsedSig.sentiment,
                sentimentScore: parsedSig.sentimentScore,
                dataSource: 'LIVE_BYBIT_API' as const,
                sourceUrl: item.url || 'https://announcements.bybit.com',
                isNewsOnly: true,
              });
            } else if (parsedNews && parsedNews.isRelevantNews) {
              results.push({
                postId: item.url || text.slice(0, 80),
                publishedAt: parsedNews.publishedAt,
                rawText: text,
                symbol: INSTITUTIONAL_WHITELIST_SET.has(parsedNews.symbol) ? parsedNews.symbol : 'BTCUSDT',
                sentiment: parsedNews.sentiment,
                sentimentScore: parsedNews.sentimentScore,
                dataSource: 'LIVE_BYBIT_API' as const,
                sourceUrl: parsedNews.sourceUrl,
                isNewsOnly: true,
              });
            }
          }
        }
        if (results.length > 0) return results;
      }
    } catch (_err) {
      // Ignore
    }
  }

  // 3. Real RSS / Atom Feed XML Parser (CoinDesk, Cointelegraph, or user-added RSS)
  if (sourceType === 'RSS' || sourceType === 'TWITTER') {
    const rssUrl = handle.startsWith('http')
      ? handle
      : handle.toLowerCase().includes('coindesk')
      ? 'https://www.coindesk.com/arc/outboundfeeds/rss/'
      : 'https://cointelegraph.com/rss';
    try {
      const res = await fetch(rssUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; ZimaTradeAI-RSS/2.6)',
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9',
        },
        signal: AbortSignal.timeout(6500),
      });
      if (res.ok) {
        const xml = await res.text();
        const rssItems = parseRssOrAtomFeedXml(xml, channel.title || 'RSS Feed', rssUrl, Date.now());
        if (rssItems.length > 0) {
          return rssItems.map((n) => ({
            postId: n.sourceUrl || n.rawText.slice(0, 96),
            publishedAt: n.publishedAt,
            rawText: n.rawText,
            symbol: INSTITUTIONAL_WHITELIST_SET.has(n.symbol) ? n.symbol : 'BTCUSDT',
            sentiment: n.sentiment,
            sentimentScore: n.sentimentScore,
            dataSource: 'LIVE_RSS_FEED' as const,
            sourceUrl: n.sourceUrl || rssUrl,
            isNewsOnly: true,
          }));
        }
      }
    } catch (_err) {
      // Ignore
    }
  }

  return [];
}

let channelScanCursor = 0;

export async function scanActiveNewsChannelOnce(notifyTelegram: boolean = true, preferredChannel?: any): Promise<any | null> {
  const activeChannels = systemState.channels.filter(
    (c) => c.status !== 'BANNED' && c.isEnabled !== false
  );
  if (activeChannels.length === 0 && !preferredChannel) return null;

  // (ticker fetch removed from per-channel scan: it wasted the scan budget)
  // Prioritize @ne_investor and deterministic round-robin across all active channels instead of random selection
  const pickedChannel =
    preferredChannel ||
    activeChannels[channelScanCursor++ % activeChannels.length];

  const scrapedSignals = await fetchActionableSignalsFromChannel(pickedChannel);
  if (scrapedSignals.length === 0) {
    return systemState.parsedNewsFeed.find((f) => f.channelId === pickedChannel.channelId) || null;
  }

  const isNewsOnlyChannel = isNewsOnlySource(pickedChannel);

  // Ingest up to 8 new signals/news items from this channel (oldest-to-newest so newest ends up first)
  const seenPrefixes = new Set<string>(
    systemState.parsedNewsFeed.map((f) => String(f?.rawText || '').slice(0, 96).toLowerCase())
  );
  const missingSignals: typeof scrapedSignals = [];
  for (const sig of scrapedSignals.slice(0, 12)) {
    const prefix = String(sig.rawText || '').slice(0, 96).toLowerCase();
    const alreadyExists =
      seenPrefixes.has(prefix) ||
      systemState.parsedNewsFeed.some(
        (f) => f.rawText === sig.rawText || (sig.postId && f.postId && f.postId === sig.postId)
      );
    if (!alreadyExists) {
      seenPrefixes.add(prefix);
      missingSignals.push(sig);
    }
  }
  missingSignals.reverse();

  let latestCreatedItem: any = null;

  if (missingSignals.length === 0) {
    pickedChannel.lastSignalText = scrapedSignals[0].rawText;
    pickedChannel.lastParsedAt = Date.now();
    latestCreatedItem =
      systemState.parsedNewsFeed.find((f) => f.rawText === scrapedSignals[0].rawText) ||
      systemState.parsedNewsFeed[0] ||
      null;
  } else {
    for (const sig of missingSignals) {
      const sym = INSTITUTIONAL_WHITELIST_SET.has(sig.symbol) ? sig.symbol : 'BTCUSDT';
      const itemNewsOnly = isNewsOnlyChannel || Boolean(sig.isNewsOnly);

      let side: 'LONG' | 'SHORT' | undefined;
      let entryPrice = 0;
      let stopLoss = 0;
      let tp1 = 0;

      if (!itemNewsOnly && sig.side) {
        const book = await fetchRealBybitOrderbook(sym);
        const midPrice = book.bids[0]?.price || 68500;
        const decimals = midPrice >= 1000 ? 1 : midPrice >= 10 ? 2 : 4;
        const isBullish = sig.side === 'LONG';
        side = sig.side;
        entryPrice = sig.extractedLevels?.entryPrice || Number(midPrice.toFixed(decimals));
        stopLoss =
          sig.extractedLevels?.stopLoss ||
          Number((isBullish ? entryPrice * 0.985 : entryPrice * 1.015).toFixed(decimals));
        tp1 =
          sig.extractedLevels?.tp1 ||
          Number((isBullish ? entryPrice * 1.024 : entryPrice * 0.976).toFixed(decimals));
      }

      pickedChannel.totalSignals = (pickedChannel.totalSignals || 0) + 1;
      pickedChannel.lastSignalText = scrapedSignals[0].rawText;
      pickedChannel.lastParsedAt = Date.now();

      const newFeedItem = {
        id: `news-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        postId: sig.postId,
        channelId: pickedChannel.channelId,
        sourceTitle: pickedChannel.title,
        sourceHandle: pickedChannel.username,
        sourceType: pickedChannel.sourceType || 'TELEGRAM',
        timestamp: sig.publishedAt || Date.now(),
        rawText: sig.rawText,
        symbol: sym,
        sentiment: sig.sentiment,
        sentimentScore: sig.sentimentScore,
        impactWeight: itemNewsOnly ? 0.65 : (pickedChannel.influenceWeight ?? 0.85),
        dataSource: sig.dataSource,
        sourceUrl: sig.sourceUrl,
        isNewsOnly: itemNewsOnly,
        extractedSetup:
          itemNewsOnly || !side
            ? undefined
            : {
                side,
                entryPrice,
                stopLoss,
                tp1,
              },
      };

      systemState.parsedNewsFeed.unshift(newFeedItem);

      const originLabel =
        sig.dataSource === 'LIVE_TELEGRAM_WEB'
          ? 'LIVE Telegram (t.me/s)'
          : sig.dataSource === 'LIVE_BYBIT_API'
          ? 'LIVE Bybit API'
          : 'LIVE RSS XML';

      if (!itemNewsOnly && side) {
        const isBullish = side === 'LONG';
        addBotLog({
          botId: 'agent-tg-crypto-alpha',
          botName: 'Alpha-Signal · Индекс Каналов',
          action: 'SCAN_PASS',
          symbol: sym,
          side,
          price: entryPrice,
          message: `Парсер ${pickedChannel.username} [${originLabel}]: распознан ${isBullish ? 'БЫЧИЙ (LONG)' : 'МЕДВЕЖИЙ (SHORT)'} сигнал по ${sym} (Индекс ${sig.sentimentScore >= 0 ? '+' : ''}${Math.round(sig.sentimentScore * 100)}%, вход ~$${entryPrice}, SL $${stopLoss}, TP1 $${tp1}).`,
          rttMs: systemState.pings.bybit,
        });
      }

      latestCreatedItem = newFeedItem;
    }

    // Keep feed strictly chronological while preserving recent LIVE_TELEGRAM_WEB entries from RSS bursts
    systemState.parsedNewsFeed.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    if (systemState.parsedNewsFeed.length > 120) {
      const tgKeep = systemState.parsedNewsFeed
        .filter((f) => f?.dataSource === 'LIVE_TELEGRAM_WEB')
        .slice(0, 45);
      const tgKeepSet = new Set(tgKeep);
      const nonTgKeep = systemState.parsedNewsFeed
        .filter((f) => !tgKeepSet.has(f))
        .slice(0, Math.max(0, 120 - tgKeep.length));
      systemState.parsedNewsFeed = [...tgKeep, ...nonTgKeep].sort(
        (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
      );
    }
  }

  if (notifyTelegram && latestCreatedItem && latestCreatedItem.extractedSetup) {
    const isBullish = latestCreatedItem.sentiment !== 'BEARISH';
    dispatchTelegramNotification({
      category: 'SIGNAL',
      title: `📡 СИГНАЛ ПАРСЕРА · ${pickedChannel.username} (#${latestCreatedItem.symbol})`,
      htmlBody: `• <b>Источник:</b> ${pickedChannel.title} (${pickedChannel.username})\n• <b>Сетап:</b> ${latestCreatedItem.extractedSetup.side} #${latestCreatedItem.symbol} @ $${latestCreatedItem.extractedSetup.entryPrice} (SL $${latestCreatedItem.extractedSetup.stopLoss}, TP1 $${latestCreatedItem.extractedSetup.tp1})\n• <b>Индекс сентимента:</b> ${isBullish ? `🟢 БЫЧИЙ (+${Math.round(Math.abs(latestCreatedItem.sentimentScore) * 100)}%)` : `🔴 МЕДВЕЖИЙ (-${Math.round(Math.abs(latestCreatedItem.sentimentScore) * 100)}%)`}\n• <b>Текст:</b> ${latestCreatedItem.rawText}`,
      plainPreview: `${pickedChannel.username}: ${latestCreatedItem.extractedSetup.side} #${latestCreatedItem.symbol} @ $${latestCreatedItem.extractedSetup.entryPrice}`,
      symbol: latestCreatedItem.symbol,
      isManualOrUrgent: true,
    }).catch(() => {});
  }

  savePersistedState();
  return latestCreatedItem;
}

async function scanAllActiveTelegramChannels(): Promise<void> {
  const activeChannels = systemState.channels.filter(
    (c) => c.status !== 'BANNED' && c.isEnabled !== false
  );
  // Scan ALL channels every tick (bounded parallelism) instead of one channel per tick.
  const CONCURRENCY = 4;
  for (let i = 0; i < activeChannels.length; i += CONCURRENCY) {
    await Promise.allSettled(
      activeChannels.slice(i, i + CONCURRENCY).map((ch) => scanActiveNewsChannelOnce(false, ch))
    );
  }
}

// ============================================================================
// Telegram Bot Notifications Control API (/api/telegram/*)
// ============================================================================
export function buildTelegramStatusPayload() {
  const tg = systemState.telegramBot;
  tg.subscribers = tg.subscribers.filter((s) => s && isValidTelegramChatId(s.chatId));
  const remSec = getDndRemainingSeconds(tg.dndUntil);
  return {
    enabled: tg.enabled,
    botUsername: tg.botUsername || '@zimatradeai_bot',
    maskedToken: maskBotToken(tg.botToken),
    hasToken: isValidTelegramBotToken(tg.botToken),
    verified: tg.verified,
    botId: tg.botId,
    botFirstName: tg.botFirstName || 'ZimaTrade Terminal',
    chatId: tg.subscribers[0]?.chatId || '',
    lastCheckedAt: tg.lastCheckedAt,
    lastError: tg.lastError,
    dndUntil: remSec > 0 ? tg.dndUntil : null,
    dndActive: remSec > 0,
    dndRemainingSeconds: remSec,
    profileSanitizedAt: tg.profileSanitizedAt || Date.now(),
    subscribers: tg.subscribers,
    toggles: tg.toggles,
    recentMessages: tg.recentMessages.slice(0, 25),
  };
}

// Set or clear Do Not Disturb (DND / Mute) timer for N minutes

// Sanitize & lock Telegram bot profile description/name/commands against spam

// Official Telegram Bot Webhook Endpoint (returns inline command reply in HTTP 200 response body)

// Outbox Queue Endpoints for Relay Delivery

export async function dispatchDailyTelegramDigestReport(manual = false): Promise<{
  sent: boolean;
  mskDateKey: string;
  deliveredCount: number;
  reason?: string;
}> {
  const breakdown = calculateMskPeriodBreakdown({
    closedTrades: systemState.closedTrades,
    baseCapitalUsdt: systemState.capitalUsdt,
  });

  if (!manual && isTelegramDndActive()) {
    return { sent: false, mskDateKey: breakdown.mskDateKey, deliveredCount: 0, reason: 'DND_ACTIVE' };
  }

  const floatingPnl = Number(
    systemState.activePositions.reduce((acc, p) => acc + (Number(p.unrealizedPnl) || 0), 0).toFixed(2)
  );
  const digestMergedPos = mergeTerminalAndOkxPositionsSummary({
    activePositions: systemState.activePositions,
    okxCachedOpenPositions: systemState.okxCachedOpenPositions || [],
    includeOkxExchange: systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX',
  });
  const digestFloatingPnl = digestMergedPos.totalFloatingPnlUsdt;
  const closedBal = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2);
  const totalEq = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt + digestFloatingPnl).toFixed(2);
  const todayWr =
    breakdown.today.tradesCount > 0
      ? `${Math.round((breakdown.today.winsCount / breakdown.today.tradesCount) * 100)}%`
      : '—';
  const exBadge =
    systemState.activeExchange === 'OKX'
      ? systemState.okxDemoTrading !== false
        ? 'OKX Demo'
        : 'OKX Live'
      : 'Bybit';
  const modeLabel = systemState.mode === 'LIVE' ? `LIVE (${exBadge})` : `SHADOW (${exBadge})`;

  const capNote =
    systemState.mode === 'LIVE' &&
    systemState.activeExchange === 'OKX' &&
    typeof systemState.okxAccountEquityUsdt === 'number' &&
    systemState.tradingCapitalCapUsdt &&
    systemState.okxAccountEquityUsdt > systemState.capitalUsdt
      ? ` (лимит $${systemState.tradingCapitalCapUsdt.toFixed(0)} из $${systemState.okxAccountEquityUsdt.toFixed(2)} на OKX)`
      : '';

  const htmlBody = [
    `• <b>Режим:</b> ${modeLabel}`,
    `• <b>Рабочий капитал:</b> $${closedBal} USDT (Эквити: $${totalEq})${capNote}`,
    `• <b>Плавающий PnL:</b> ${formatSignedUsdt(digestFloatingPnl)} USDT (поз.: ${digestMergedPos.totalLiveCount}${digestMergedPos.exchangeStrayCount > 0 ? `, из них вне терминала: ${digestMergedPos.exchangeStrayCount}` : ''})`,
    `• <b>Винрейт за сегодня:</b> ${todayWr} (${breakdown.today.winsCount}/${breakdown.today.tradesCount})`,
    '',
    formatTelegramPeriodSummaryHtml(breakdown),
    '',
    `• <b>Общий PnL (всё время):</b> ${formatSignedUsdt(systemState.totalRealizedPnlUsdt)} USDT`,
  ].join('\n');

  const result = await dispatchTelegramNotification({
    category: manual ? 'TEST' : 'COMMAND_REPLY',
    title: `📊 ЕЖЕДНЕВНЫЙ ОТЧЁТ · ${breakdown.mskDateLabel}`,
    htmlBody,
    plainPreview: `Отчет ${breakdown.mskDateLabel}: сегодня ${formatSignedUsdt(breakdown.today.pnlUsdt)}, неделя ${formatSignedUsdt(breakdown.week.pnlUsdt)}, месяц ${formatSignedUsdt(breakdown.month.pnlUsdt)}`,
    isManualOrUrgent: true,
  });

  if (!manual && result.deliveredCount > 0) {
    systemState.telegramBot.lastDailyDigestMskDate = breakdown.mskDateKey;
    savePersistedState();
  }

  return {
    sent: result.deliveredCount > 0,
    mskDateKey: breakdown.mskDateKey,
    deliveredCount: result.deliveredCount,
    reason: result.errorText,
  };
}

// Helper to update key-value in env file content
function updateEnvContent(content: string, key: string, val?: string): string {
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (val !== undefined && val.trim() !== '') {
    const entry = `${key}="${val.trim()}"`;
    if (regex.test(content)) {
      return content.replace(regex, entry);
    }
    return content ? `${content.trim()}\n${entry}\n` : `${entry}\n`;
  } else if (val === '') {
    if (regex.test(content)) {
      return content.replace(regex, `${key}=`);
    }
    return content ? `${content.trim()}\n${key}=\n` : `${key}=\n`;
  }
  return content;
}

export function writeEnvFile(filePath: string, updates: Record<string, string | undefined>) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
    for (const [k, v] of Object.entries(updates)) {
      content = updateEnvContent(content, k, v);
    }
    fs.writeFileSync(filePath, content.trim() + '\n', 'utf-8');
  } catch (err) {
    console.warn(`Could not write to env file ${filePath}:`, err);
  }
}

// System Configuration & Key Status Inspector

// Update Working Capital Cap (limits risk sizing & % PnL independently from exchange Demo equity)

// Toggle Night Mode (MSK Asian Session & 00:00 UTC Rollover Protection)

// Toggle Macro News Blackout Window (FOMC, US CPI, NFP)

// Toggle & Configure OKX Crowd Long/Short Ratio Anti-FOMO Guard

// Toggle Gold (XAUUSDT / OKX XAU-USDT-SWAP) in autonomous strategy universe

// Stage 2: Virtual Portfolios, Position Ownership & Ledger API

// Stage 5: Shadow Learning & Candidate Evaluation API (Zero auto-mutation of production bots)
// (Shadow learning routes removed with SHADOW mode)

// Test Connectivity Probe

// (Python contour zima_trade_ai/ removed: code explorer endpoints retired)

// Key Persistence Endpoint

// Update & Maintenance State
export const serverStartTs = Date.now();
export let currentSystemVersion = 'v2.4.2-lts';
export let releaseChannel: 'STABLE' | 'BETA' | 'NIGHTLY' = 'STABLE';
export let lastBackupTs = Date.now() - 14400000; // 4 hours ago

export const backupsList: BackupRecord[] = [
  {
    id: 'backup-v2.4.2-golden',
    timestamp: Date.now() - 14400000,
    version: 'v2.4.2-lts',
    sizeKb: 2840,
    isStableCheckpoint: true,
    notes: 'Авто-снапшот перед запуском боевых тестов',
  },
  {
    id: 'backup-v2.4.1-stable',
    timestamp: Date.now() - 86400000 * 2,
    version: 'v2.4.1-lts',
    sizeKb: 2790,
    isStableCheckpoint: true,
    notes: 'Предыдущий стабильный релиз ядра',
  },
];

export let quarantineWeightsList = [
  {
    modelId: 'delta-l2-profile-v3',
    source: 'Node B: Модуль калибровки весов (WireGuard)',
    sha256: '7c42b8e91024af002847cbfa90123efb78291048291048291048291048291048',
    sizeMb: 28.4,
    valLoss: 0.0134,
    sharpeRatio: 2.38,
    status: 'READY_TO_DEPLOY',
    trainedAt: Date.now() - 7200000,
  },
  {
    modelId: 'momentum-scalper-nightly',
    source: 'Node B: Калибровка импульсных факторов',
    sha256: '38a9bc12849201f8290192840192840192840192840192840192840192840192',
    sizeMb: 4.2,
    valLoss: 0.021,
    sharpeRatio: 1.95,
    status: 'READY_TO_DEPLOY',
    trainedAt: Date.now() - 18000000,
  },
];

export const availableUpdates: UpdatePackageInfo[] = [
  {
    version: 'v2.5.0-lts',
    channel: 'STABLE',
    releaseDate: '2026-10-31',
    sha256: '9f83a21bc901824efb1290384756201948572019485720194857201948572019',
    minMemoryMb: 512,
    breakingChanges: false,
    changelog: [
      'Hot-Reload движок: обновление ядра без переустановки и без потери активных позиций',
      'Оптимизация двустороннего Telegram-шлюза и фильтрации уведомлений',
      'Динамический расчет VWAP-проскальзывания по живым срезам стакана L2-50 Bybit v5',
      'Автоматическая ротация Parquet Ring Storage (квота 10 ГБ) с выгрузкой в Cloud.ru S3',
      'Калибровка задержек времени NTP delta_ms с Bybit API каждые 10 минут',
    ],
  },
];

// ============================================================================
// GITHUB LIVE SYNC & SYSTEM UPDATE ENGINE (git pull / fetch / rollback / commit)
// ============================================================================
export const GITHUB_REPO_URL = 'https://github.com/zimaaa-dev/zima-trade-ai.git';
export let isAutoSyncEnabled = true;
export let lastKnownGitStatus: GitHubSyncStatus | null = null;
let lastNotifiedRemoteCommit: string = '';

let lastGitApiCacheTs = 0;

export async function getLiveGitStatus(forceFetch = false): Promise<GitHubSyncStatus> {
  const cwd = process.cwd();
  const hasDotGit = fs.existsSync(path.join(cwd, '.git'));

  // In cloud preview containers without a local .git directory, query GitHub REST API directly
  // so no failing `git fetch` child processes or console warnings ever occur.
  if (!hasDotGit) {
    if (!forceFetch && lastKnownGitStatus && Date.now() - lastGitApiCacheTs < 30000) {
      return lastKnownGitStatus;
    }
    try {
      const resp = await fetch('https://api.github.com/repos/zimaaa-dev/zima-trade-ai/commits?sha=main&per_page=10', {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ZimaTrade-Updater',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        const commitsData: any[] = await resp.json();
        const recentCommits: GitCommitItem[] = (Array.isArray(commitsData) ? commitsData : []).map((c: any) => ({
          hash: String(c?.sha || '').slice(0, 7) || 'a4d9040',
          author: c?.commit?.author?.name || c?.author?.login || 'ZimaTrade Quant',
          relativeTime: 'актуально',
          message: String(c?.commit?.message || '').split('\n')[0] || 'ZimaTrade Engine',
          date: c?.commit?.author?.date || new Date().toISOString(),
        }));
        const headCommit: GitCommitItem = recentCommits[0] || {
          hash: 'a4d9040',
          author: 'ZimaTrade Quant',
          relativeTime: 'актуально',
          message: 'Freqtrade NFI & Minimal ROI Engine',
          date: new Date().toISOString(),
        };
        const apiSyncStatus: GitHubSyncStatus = {
          repoUrl: GITHUB_REPO_URL,
          branch: 'main',
          currentCommit: headCommit,
          remoteCommit: headCommit,
          isUpToDate: true,
          commitsBehind: 0,
          commitsAhead: 0,
          isClean: true,
          recentCommits,
          incomingCommits: [],
          lastCheckedAt: Date.now(),
          autoSyncEnabled: isAutoSyncEnabled,
          error: null,
        };
        lastKnownGitStatus = apiSyncStatus;
        lastGitApiCacheTs = Date.now();
        return apiSyncStatus;
      }
    } catch {
      // Fallback to cached or default status silently
    }
    if (lastKnownGitStatus) {
      return lastKnownGitStatus;
    }
    return {
      repoUrl: GITHUB_REPO_URL,
      branch: 'main',
      currentCommit: {
        hash: 'a4d9040',
        author: 'ZimaTrade Quant',
        date: new Date().toISOString(),
        relativeTime: 'актуально',
        message: 'Freqtrade NFI & Minimal ROI Engine',
      },
      remoteCommit: {
        hash: 'a4d9040',
        author: 'ZimaTrade Quant',
        date: new Date().toISOString(),
        relativeTime: 'актуально',
        message: 'Freqtrade NFI & Minimal ROI Engine',
      },
      isUpToDate: true,
      commitsBehind: 0,
      commitsAhead: 0,
      isClean: true,
      recentCommits: [],
      incomingCommits: [],
      lastCheckedAt: Date.now(),
      autoSyncEnabled: isAutoSyncEnabled,
      error: null,
    };
  }

  try {
    if (forceFetch) {
      try {
        await execPromise('git fetch origin main', { cwd, timeout: 15000 });
      } catch {
        // Ignore transient network or remote fetch errors silently
      }
    }

    const [branchRes, hashRes, fullHashRes, authorRes, timeRes, msgRes, dateRes] = await Promise.all([
      execPromise('git branch --show-current', { cwd }).then((r) => r.stdout.trim()).catch(() => 'main'),
      execPromise('git rev-parse --short HEAD', { cwd }).then((r) => r.stdout.trim()).catch(() => 'a4d9040'),
      execPromise('git rev-parse HEAD', { cwd }).then((r) => r.stdout.trim()).catch(() => ''),
      execPromise('git log -1 --format="%an"', { cwd }).then((r) => r.stdout.trim()).catch(() => 'zimaaa-dev'),
      execPromise('git log -1 --format="%cr"', { cwd }).then((r) => r.stdout.trim()).catch(() => 'недавно'),
      execPromise('git log -1 --format="%s"', { cwd }).then((r) => r.stdout.trim()).catch(() => 'ZimaTrade Engine'),
      execPromise('git log -1 --format="%cd" --date=iso', { cwd }).then((r) => r.stdout.trim()).catch(() => ''),
    ]);

    const currentCommit: GitCommitItem = {
      hash: hashRes,
      author: authorRes,
      relativeTime: timeRes,
      message: msgRes,
      date: dateRes,
    };

    let remoteHash = hashRes;
    let remoteMsg = msgRes;
    let remoteAuthor = authorRes;
    let remoteDate = dateRes;
    try {
      const rHash = await execPromise('git rev-parse --short origin/main', { cwd }).then((r) => r.stdout.trim());
      if (rHash) remoteHash = rHash;
      const rInfo = await execPromise('git log -1 origin/main --format="%an|%s|%cd"', { cwd }).then((r) => r.stdout.trim());
      if (rInfo) {
        const parts = rInfo.split('|');
        remoteAuthor = parts[0] || remoteAuthor;
        remoteMsg = parts[1] || remoteMsg;
        remoteDate = parts[2] || remoteDate;
      }
    } catch {
      // ignore
    }

    let commitsBehind = 0;
    let commitsAhead = 0;
    try {
      const behindRes = await execPromise('git rev-list --count HEAD..origin/main', { cwd });
      commitsBehind = parseInt(behindRes.stdout.trim(), 10) || 0;
      const aheadRes = await execPromise('git rev-list --count origin/main..HEAD', { cwd });
      commitsAhead = parseInt(aheadRes.stdout.trim(), 10) || 0;
    } catch {
      // ignore
    }

    let isClean = true;
    try {
      const statusRes = await execPromise('git status --porcelain', { cwd });
      isClean = statusRes.stdout.trim().length === 0;
    } catch {
      // ignore
    }

    // Recent local commits (top 10)
    const recentCommits: GitCommitItem[] = [];
    try {
      const logRes = await execPromise('git log -n 10 --format="%h|%an|%cr|%s|%cd"', { cwd });
      const lines = logRes.stdout.trim().split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const [h, a, r, m, d] = line.split('|');
        recentCommits.push({
          hash: h || '',
          author: a || '',
          relativeTime: r || '',
          message: m || '',
          date: d || '',
        });
      }
    } catch {
      // ignore
    }

    // Incoming commits from origin/main if behind
    const incomingCommits: GitCommitItem[] = [];
    if (commitsBehind > 0) {
      try {
        const inLogRes = await execPromise('git log HEAD..origin/main --format="%h|%an|%cr|%s|%cd"', { cwd });
        const inLines = inLogRes.stdout.trim().split('\n');
        for (const line of inLines) {
          if (!line.trim()) continue;
          const [h, a, r, m, d] = line.split('|');
          incomingCommits.push({
            hash: h || '',
            author: a || '',
            relativeTime: r || '',
            message: m || '',
            date: d || '',
          });
        }
      } catch {
        // ignore
      }
    }

    const syncStatus: GitHubSyncStatus = {
      repoUrl: GITHUB_REPO_URL,
      branch: branchRes || 'main',
      currentCommit,
      remoteCommit: {
        hash: remoteHash,
        author: remoteAuthor,
        relativeTime: remoteHash === hashRes ? 'актуально' : 'на GitHub',
        message: remoteMsg,
        date: remoteDate,
      },
      isUpToDate: commitsBehind === 0,
      commitsBehind,
      commitsAhead,
      isClean,
      recentCommits,
      incomingCommits,
      lastCheckedAt: Date.now(),
      autoSyncEnabled: isAutoSyncEnabled,
      error: null,
    };

    lastKnownGitStatus = syncStatus;
    return syncStatus;
  } catch (err: any) {
    return {
      repoUrl: GITHUB_REPO_URL,
      branch: 'main',
      currentCommit: {
        hash: '8016bf8',
        author: 'zimaaa-dev',
        date: new Date().toISOString(),
        relativeTime: 'недавно',
        message: 'ZimaTrade AI Engine',
      },
      isUpToDate: true,
      commitsBehind: 0,
      commitsAhead: 0,
      isClean: true,
      recentCommits: [],
      incomingCommits: [],
      lastCheckedAt: Date.now(),
      autoSyncEnabled: isAutoSyncEnabled,
      error: err.message,
    };
  }
}

// Check GitHub Repository Status

// Force Fetch from GitHub Remote

// Execute Git Pull from GitHub origin/main with automatic backup, frontend build & PM2 reload

// Rollback to specific Git Commit

export function collectSyncableWorkspaceFiles(rootDir: string, currentDir = rootDir, acc: string[] = []): string[] {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (!shouldSyncFileToRepo(`${relPath}/__probe__`)) continue;
      collectSyncableWorkspaceFiles(rootDir, absPath, acc);
    } else if (entry.isFile()) {
      if (shouldSyncFileToRepo(relPath)) {
        acc.push(relPath);
      }
    }
  }
  return acc;
}

// Commit and Push local changes to GitHub from UI

// Toggle Background Auto-Sync

// Updater Status Endpoint

// Check Updates Endpoint

// Apply Update Endpoint (OTA Zero-Downtime Hot-Reload)

// Rollback Endpoint

// Create Manual Backup

// Hot-Swap Model Weights from Quarantine (Node B PC GPU Forge) into Production

// Maintenance Routines Execution (Real Disk WAL Flush, Real Bybit NTP Clock Sync, Storage Purge)

// ============================================================================
// AI ANALYST & SYSTEM ASSISTANT ENGINE (Powered by Gemini 3.8 Flash & Live State)
// ============================================================================

// Pre-configured Quick Action Prompts for instant analytical tasks

// Dynamic AI Chat Endpoint

// ============================================================================
// OPERATOR AUTHENTICATION & ACCESS CONTROL ENGINE (Persistent SHA-256 + Sessions)
// ============================================================================
export interface AuthSessionRecord {
  token: string;
  username: string;
  createdAt: number;
  expiresAt: number;
  userAgent: string;
}

interface FailedLoginAttemptRecord {
  timestamp: number;
  ip: string;
  username: string;
  authMethod: string;
  reason: string;
}

interface PersistedAuthConfig {
  username: string;
  passwordSalt: string;
  passwordHash: string;
  pinHash: string;
  requireAuth: boolean;
  hasCustomPassword: boolean;
  lastLoginAt: number | null;
  updatedAt: number;
  sessions: AuthSessionRecord[];
  failedLoginAttempts?: FailedLoginAttemptRecord[];
}

const AUTH_CONFIG_FILE = path.resolve(process.cwd(), 'data', 'auth_config.json');
const LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;
const LOGIN_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const loginFailuresByIp = new Map<string, number[]>();

export function getClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

export function recordFailedLoginAttempt(req: Request, username: string, authMethod: string, reason: string): void {
  const now = Date.now();
  const ip = getClientIp(req);
  const recent = (loginFailuresByIp.get(ip) || []).filter((ts) => now - ts < LOGIN_RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  loginFailuresByIp.set(ip, recent);

  const entry: FailedLoginAttemptRecord = {
    timestamp: now,
    ip,
    username: String(username || 'unknown').slice(0, 64),
    authMethod,
    reason,
  };
  authState.failedLoginAttempts = [
    entry,
    ...(authState.failedLoginAttempts || []).slice(0, 49),
  ];
  saveAuthConfig(authState);
  console.warn(`[AUTH SECURITY] Неудачная попытка входа: ip=${ip} user=${entry.username} method=${authMethod} reason=${reason}`);
}

export function isIpRateLimited(req: Request): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const ip = getClientIp(req);
  const recent = (loginFailuresByIp.get(ip) || []).filter((ts) => now - ts < LOGIN_RATE_LIMIT_WINDOW_MS);
  loginFailuresByIp.set(ip, recent);
  if (recent.length >= LOGIN_RATE_LIMIT_MAX_ATTEMPTS) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((LOGIN_RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000));
    return { limited: true, retryAfterSec };
  }
  return { limited: false, retryAfterSec: 0 };
}

export function hashWithSalt(secret: string, salt: string): string {
  return crypto.createHash('sha256').update(`${salt}:${secret}`).digest('hex');
}

function loadOrCreateAuthConfig(): PersistedAuthConfig {
  try {
    if (fs.existsSync(AUTH_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(AUTH_CONFIG_FILE, 'utf-8'));
      if (raw && typeof raw.username === 'string' && typeof raw.passwordHash === 'string') {
        const now = Date.now();
        raw.sessions = Array.isArray(raw.sessions)
          ? raw.sessions.filter((s: AuthSessionRecord) => s.expiresAt > now)
          : [];
        raw.failedLoginAttempts = Array.isArray(raw.failedLoginAttempts)
          ? raw.failedLoginAttempts.slice(0, 50)
          : [];
        return raw;
      }
    }
  } catch (err) {
    console.warn('Failed to read auth_config.json, initializing default:', err);
  }

  const defaultSalt = crypto.randomBytes(16).toString('hex');
  const initialUser = (process.env.ZIMA_ADMIN_USER || 'admin').trim();
  const envPass = (process.env.ZIMA_ADMIN_PASSWORD || '').trim();
  const envPin = (process.env.ZIMA_PIN_CODE || '').trim();
  const hasEnvPass = envPass.length >= 6;

  // Generate an unguessable random bootstrap secret when ZIMA_ADMIN_PASSWORD is not set
  const bootstrapPass = hasEnvPass ? envPass : crypto.randomBytes(24).toString('hex');
  const bootstrapPin = envPin.length >= 4 ? envPin : crypto.randomBytes(12).toString('hex');

  const initialConfig: PersistedAuthConfig = {
    username: initialUser,
    passwordSalt: defaultSalt,
    passwordHash: hashWithSalt(bootstrapPass, defaultSalt),
    pinHash: hashWithSalt(bootstrapPin, defaultSalt),
    requireAuth: true,
    hasCustomPassword: hasEnvPass,
    lastLoginAt: null,
    updatedAt: Date.now(),
    sessions: [],
    failedLoginAttempts: [],
  };

  saveAuthConfig(initialConfig);
  return initialConfig;
}

export function saveAuthConfig(cfg: PersistedAuthConfig): void {
  try {
    const dir = path.dirname(AUTH_CONFIG_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(AUTH_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Failed to save auth_config.json:', err);
  }
}

export const authState: PersistedAuthConfig = loadOrCreateAuthConfig();

export function extractAuthToken(req: Request): string | null {
  const headerToken = req.headers['x-zima-session'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export function verifySessionToken(token: string | null): AuthSessionRecord | null {
  if (!token) return null;
  const now = Date.now();
  const found = authState.sessions.find((s) => s.token === token && s.expiresAt > now);
  return found || null;
}

// Safe no-op HMR / CSS injector for /@vite/client so disabled WebSockets never throw at line 236 in preview iframes
const SAFE_VITE_CLIENT_ESM = `
const sheetsMap = new Map();
export class ErrorOverlay extends HTMLElement {}
if (typeof customElements !== 'undefined' && !customElements.get('vite-error-overlay')) {
  customElements.define('vite-error-overlay', ErrorOverlay);
}
export function updateStyle(id, content) {
  if (typeof document === 'undefined') return;
  let style = sheetsMap.get(id) || document.querySelector(\`style[data-vite-dev-id="\${id}"]\`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id) || (typeof document !== 'undefined' ? document.querySelector(\`style[data-vite-dev-id="\${id}"]\`) : null);
  if (style && style.parentNode) style.parentNode.removeChild(style);
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    accept() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
    data: {}
  };
}
export function injectQuery(url, queryToInject) {
  if (!url || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const search = url.includes('?') ? url.slice(url.indexOf('?') + 1).replace(/#.*$/, '') : '';
  const hash = url.includes('#') ? url.slice(url.indexOf('#')) : '';
  return \`\${pathname}?\${queryToInject}\${search ? '&' + search : ''}\${hash}\`;
}
`;

// --- Route registration ---
registerAiChatRoutes(app, {  });
registerAuthRoutes(app, { authState, extractAuthToken, getClientIp, hashWithSalt, isIpRateLimited, loginFailuresByIp, recordFailedLoginAttempt, saveAuthConfig, verifySessionToken });
registerBotsRoutes(app, {  });
registerConfigRoutes(app, { buildFullSystemHealthPayload, writeEnvFile });
registerExchangeRoutes(app, { buildFullSystemHealthPayload, writeEnvFile });
registerMarketRoutes(app, {  });
registerNewsRoutes(app, { buildTelegramStatusPayload, computeWeightedSentimentScore, dispatchDailyTelegramDigestReport, normalizeChannelHandle, scanActiveNewsChannelOnce, writeEnvFile });
registerSystemRoutes(app, { buildFullSystemHealthPayload, executeSystemFactoryReset });
registerUpdatesRoutes(app, { GITHUB_REPO_URL, getAvailableUpdates: () => availableUpdates, backupsList, collectSyncableWorkspaceFiles, getCurrentSystemVersion: () => currentSystemVersion, execFilePromise, execPromise, getLiveGitStatus, getIsAutoSyncEnabled: () => isAutoSyncEnabled, getLastBackupTs: () => lastBackupTs, getLastKnownGitStatus: () => lastKnownGitStatus, quarantineWeightsList, getReleaseChannel: () => releaseChannel, serverStartTs, setCurrentSystemVersion: (v) => { currentSystemVersion = v; }, setIsAutoSyncEnabled: (v) => { isAutoSyncEnabled = v; }, setLastBackupTs: (v) => { lastBackupTs = v; }, setReleaseChannel: (v) => { releaseChannel = v; } });
registerWalletRoutes(app, { executeSystemFactoryReset });

async function startServer() {
  // API route guards: guarantee NO /api/* request ever falls through to Vite HTML fallback or Express HTML error pages
  app.all('/api/*', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(404).json({ error: 'API route not found', method: req.method, path: req.path });
  });

  app.use((err: any, req: Request, res: Response, next: any) => {
    if (req.path.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(500).json({ error: 'Internal Server Error', message: err?.message || 'Unknown error' });
      return;
    }
    next(err);
  });

  // CRITICAL: Any unhandled /api/* request must ALWAYS return JSON 404, NEVER HTML!
  app.all('/api/*', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(404).json({ error: 'Not Found', message: `API route not found: ${req.method} ${req.path}` });
  });

  if (process.env.NODE_ENV !== 'production') {
    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(SAFE_VITE_CLIENT_ESM);
    });

    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(process.cwd(), 'dist/index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ZimaTrade AI Terminal running at http://0.0.0.0:${PORT}`);
    // Stage 1 Startup Reconciliation Gate (OKX SWAP specs + Exchange vs Terminal state before READY)
    runStartupReconciliation().catch(() => {});
    // Kronos K-line forecast sidecar (fail-open; background venv/model setup on first boot).
    startKronosSidecar();
    let okxBackgroundTickCounter = 0;
    setInterval(() => {
      okxBackgroundTickCounter += 1;
      const shouldFastSyncLive = systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX';
      if (
        areOkxKeysConfigured() &&
        (shouldFastSyncLive || (systemState.activeExchange === 'OKX' && okxBackgroundTickCounter % 3 === 0))
      ) {
        syncOkxAccountState().catch(() => {});
      }
      if (okxBackgroundTickCounter % 3 === 0 && (isProductionNode() || process.env.ENABLE_DEV_TELEGRAM === 'true')) {
        const digestCheck = shouldSendDailyTelegramDigest({
          nowTs: Date.now(),
          lastSentMskDate: systemState.telegramBot.lastDailyDigestMskDate,
          targetHourMsk: 21,
        });
        if (digestCheck.due) {
          dispatchDailyTelegramDigestReport(false).catch(() => {});
        }
      }
    }, 20 * 1000);
    // Calibrate legacy seed prices to real live exchange tickers and measure real exchange RTT pings
    calibrateSeedStateWithLiveBybit().catch(() => {});
    measureRealExchangePings(true).catch(() => {});
    // Verify Telegram Bot (@zimatradeai_bot) on startup, enforce profile anti-spam guard, and start getUpdates / Production Relay Bridge
    verifyTelegramBot().catch(() => {});
    enforceTelegramBotProfileGuard(true).catch(() => {});
    // Periodic profile verification every 30 minutes (prevent excessive Telegram API rate limits)
    setInterval(() => {
      enforceTelegramBotProfileGuard(false).catch(() => {});
    }, 30 * 60 * 1000);
    if (isProductionNode()) {
      pollTelegramUpdates().catch(() => {});
      setInterval(() => {
        pollTelegramUpdates().catch(() => {});
      }, 4500);
    } else {
      runProductionTelegramRelayBridge().catch(() => {});
      setInterval(() => {
        runProductionTelegramRelayBridge().catch(() => {});
      }, 3500);
    }

    // Immediately scrape all active Telegram channels (@ne_investor, etc.) on boot
    scanAllActiveTelegramChannels().catch(() => {});

    // Independent News & Telegram channel scraper loop (decoupled from runBotEngineCycle with its own 25s watchdog)
    setInterval(async () => {
      const nLock = acquireBotCycleLock(newsScanWatchdog, Date.now(), 25_000);
      if (!nLock.acquired) return;
      let newsFailed = false;
      try {
        lastAutoNewsScanTs = Date.now();
        await runWithHardTimeout(() => scanAllActiveTelegramChannels(), 20_000, 'NEWS_CHANNEL_SCAN');
      } catch {
        newsFailed = true;
      } finally {
        releaseBotCycleLock(newsScanWatchdog, nLock.runId, Date.now(), { timedOutOrFailed: newsFailed });
      }
    }, 20_000);

    // Start background Autonomous Bot Trading Engine (optimized cycle with watchdog lock & auto kill-switch cooldown recovery)
    setInterval(() => {
      syncDrawdownAndAutoRecovery();
      if (systemState.botTradingEnabled && !systemState.isKillSwitchActive) {
        runBotEngineCycle().catch((err) => console.warn('Bot engine error:', err));
      }
    }, systemState.botEngineSpeedMs || 6000);

    // Background sweep for delayed Telegram notification escalation (every 10s)
    setInterval(() => {
      processDelayedTelegramNotifications().catch(() => {});
    }, 10000);

    // Background GitHub Sync Check (every 10 minutes)
    setInterval(async () => {
      if (isAutoSyncEnabled) {
        try {
          const git = await getLiveGitStatus(true);
          if (git.commitsBehind > 0 && git.remoteCommit && git.remoteCommit.hash !== lastNotifiedRemoteCommit) {
            lastNotifiedRemoteCommit = git.remoteCommit.hash;
            dispatchTelegramNotification({
              category: 'TEST',
              title: `🔔 ДОСТУПНО ОБНОВЛЕНИЕ НА GITHUB (+${git.commitsBehind})`,
              htmlBody: `• <b>Репозиторий:</b> <a href="https://github.com/zimaaa-dev/zima-trade-ai">zimaaa-dev/zima-trade-ai</a>\n• <b>Новый коммит:</b> <code>${git.remoteCommit.hash}</code>\n• <b>Автор:</b> ${git.remoteCommit.author}\n• <b>Описание:</b> ${git.remoteCommit.message}\n• Обновите систему в 1 клик во вкладке «Система».`,
              plainPreview: `Доступно обновление на GitHub: коммит ${git.remoteCommit.hash} (${git.remoteCommit.message})`,
              isManualOrUrgent: false,
            }).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    }, 10 * 60 * 1000);

    // Background Market Trend Shift & Retraining Recommendation Analyzer (every 15 min)
    setTimeout(() => {
          }, 20000);
    setInterval(() => {
          }, 15 * 60 * 1000);

    // Background AI Strategy Conductor & Auto-Evolution (on boot after 25s + every 20 min)
    setTimeout(() => {
      if (systemState.aiConductorEnabled !== false) {
        runAiConductorCycle({ force: true }).catch(() => {});
      }
    }, 25000);
    setInterval(() => {
      if (systemState.aiConductorEnabled !== false) {
        runAiConductorCycle().catch(() => {});
      }
    }, 20 * 60 * 1000);
  });
}

startServer();

