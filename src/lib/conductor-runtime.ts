// AI Conductor runtime: live market snapshot, strategy performance inputs, status payload,
// Kronos forecast queue, orbit sentiment + order-flow advisories, verdict cache and the conductor cycle.
// Extracted verbatim from server.ts.
import { systemState, savePersistedState } from './runtime-state.ts';
import { buildSymbolMtfContext } from './market-data.ts';
import { fetchRealOkxTickers } from './okx-market.ts';
import { addBotLog } from './trade-recording.ts';
import { dispatchTelegramNotification, emitAppNotification, isProductionNode } from './telegram-bot.ts';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import {
  type AiAllowedDirectionMode,
  type AiConductorDecision,
  EVENT_LABELS_RU,
  type MarketEventKey,
  type MarketNewsSummaryItem,
  type MarketSnapshotForAi,
  type StrategyPerformanceInput,
  applyDeterministicEvolutionFallback,
  buildAiConductorPrompt,
  detectActiveMarketEvents,
  parseAiConductorResponse,
  resolveDefaultDirectionModeForEvent,
} from './ai-strategy-conductor.ts';
import {
  type ConductorCandidateInput,
  type ConductorMarketContextInput,
  type ConductorVerdict,
  buildConductorDecisionPrompt,
  createConductorVerdictCache,
  getCachedConductorVerdict,
  paperEntryStillTracking,
  parseConductorVerdict,
  rememberConductorVerdict,
  updatePaperEntry,
} from './conductor-decider.ts';
import { type KronosForecast, parseKronosForecastResponse } from './kronos-forecast.ts';
import {
  buildOrderFlowAdvisories,
  parseOrbitSentiment,
  parseSmartMoneyOverview,
} from './order-flow-context.ts';
import { computeLiveNewsContext, computeRecalibrationStats } from './system-stats.ts';
import { envPositiveNumber } from './runtime-config.ts';
import { executeOkxPrivateRequest } from './okx-live-execution.ts';
import {
  fetchOkxPublicJson,
  getCrowdRatioSnapshotList,
  getRecentMacroHeadlineFromFeed,
} from './okx-market.ts';
import { fetchRealBybitKlines, fetchRealBybitOrderbook, fetchRealBybitTickers } from './market-data.ts';
import { recordRiskEvent } from './wallet-risk.ts';
import { createDefaultBotBrain, extractMarketFeatures, type MarketRegimeType } from './bot-learning-math.ts';
import { evaluateMacroNewsWindow, getMskSessionRiskProfile } from './engine-math.ts';
import { validateAiCoordinatorContractV1 } from './strategy-contracts.ts';
import {
  callOllamaCloud,
  callFreeCloudLlmFallback,
  llmProviderBreaker,
  ollamaCloud,
} from './llm-clients.ts';
import type { PolicyEvaluationStats, RecalibrationStats } from '../types.ts';

export let isAiConductorRunning = false;

export async function computeLiveMarketSnapshotForAi(
  auditOverride?: MarketTrendAuditResult
): Promise<MarketSnapshotForAi> {
  const audit = auditOverride || cachedMarketTrendAudit || (await analyzeMarketTrendsAndRetrainingNeeds(false, false));
  const [btcBook, btcKlines] = await Promise.all([
    fetchRealBybitOrderbook('BTCUSDT'),
    fetchRealBybitKlines('BTCUSDT', '15', 50),
  ]);
  const btcPrice =
    btcBook.bids[0]?.price ||
    systemState.screenerSymbols.find((s) => s.symbol === 'BTCUSDT')?.price ||
    0;
  const btcFeatures = extractMarketFeatures({
    bids: btcBook.bids,
    asks: btcBook.asks,
    klines: btcKlines,
    sentimentScore: 0,
  });

  const crowdList = getCrowdRatioSnapshotList();
  let maxCrowdSharePct = 50;
  const crowdedSymbols: string[] = [];
  for (const item of crowdList) {
    const dominantShare = Math.max(item.longSharePct, item.shortSharePct);
    if (dominantShare > maxCrowdSharePct) maxCrowdSharePct = dominantShare;
    if (dominantShare >= 75) {
      crowdedSymbols.push(`${item.symbol} (${dominantShare.toFixed(0)}% ${item.crowdedSide})`);
    }
  }

  const macroHeadline = getRecentMacroHeadlineFromFeed();
  const macroWindow = evaluateMacroNewsWindow({
    nowTs: Date.now(),
    macroGuardEnabled: systemState.macroGuardEnabled !== false,
    recentMacroHeadlineTs: macroHeadline.ts,
    recentMacroHeadlineTitle: macroHeadline.title,
  });
  const sessionRisk = getMskSessionRiskProfile({
    nowTs: Date.now(),
    nightModeEnabled: systemState.nightModeEnabled !== false,
  });

  const liveNewsCtx = computeLiveNewsContext(Date.now());
  const eventDet = detectActiveMarketEvents({
    btcChange24hPct: audit.btcChange24hPct || 0,
    btcEmaTrendBps: btcFeatures.emaTrendBps,
    btcVwapDevPct: btcFeatures.vwapDeviationPct,
    marketBreadthPct: audit.marketBreadthPct || 50,
    avgAtrPct: audit.avgAtrPct || 2.5,
    maxCrowdSharePct,
    isMacroBlocked: macroWindow.isBlocked,
    isNightSession: sessionRisk.isNightSession,
    newsSentimentBias: liveNewsCtx.marketNewsScore,
  });

  const conductorMatch: AiAllowedDirectionMode =
    systemState.currentAiConductorDecision?.primaryEvent === eventDet.primaryEvent &&
    systemState.currentAiConductorDecision.allowedDirectionMode
      ? systemState.currentAiConductorDecision.allowedDirectionMode
      : resolveDefaultDirectionModeForEvent(eventDet.primaryEvent);
  lastSyncedMarketEvent = {
    primaryEvent: eventDet.primaryEvent,
    allowedDirectionMode: conductorMatch,
    updatedAt: Date.now(),
  };

  const workingCapitalUsdt = Math.max(1, Number((systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2)));

  return {
    regimeLabel: audit.regimeTitle || systemState.currentMarketRegime || 'RANGE_CHOP',
    primaryEvent: eventDet.primaryEvent,
    secondaryEvents: eventDet.secondaryEvents,
    eventLabelRu: eventDet.eventLabelRu,
    btcPrice,
    btcChange24hPct: audit.btcChange24hPct || 0,
    btcEmaTrendBps: btcFeatures.emaTrendBps,
    btcVwapDevPct: btcFeatures.vwapDeviationPct,
    marketBreadthPct: audit.marketBreadthPct || 50,
    avgAtrPct: audit.avgAtrPct || 2.5,
    maxCrowdSharePct,
    crowdedSymbols,
    isMacroBlocked: macroWindow.isBlocked,
    isNightSession: sessionRisk.isNightSession,
    openPositionsCount: systemState.activePositions.length,
    workingCapitalUsdt,
    newsBiasScore: liveNewsCtx.marketNewsScore,
    criticalRiskSymbols: liveNewsCtx.criticalRiskSymbols,
    recentNewsSummary: liveNewsCtx.summaryItems,
    microstructureContext: {
      quantRegime: systemState.quantRegime?.state || 'QUIET_TREND',
      avgVpin: systemState.quantRegime?.avgVpin ?? 0.35,
      btcOiChangePct: systemState.microstructureSummary?.btcOiChangePct ?? 0,
      btcTakerBuyRatio: systemState.microstructureSummary?.btcTakerBuyRatio ?? 0.5,
      totalLiqUsd15m: systemState.microstructureSummary?.totalLiqUsd15m ?? 0,
    },
  };
}

export function computeStrategyPerformanceInputs(): StrategyPerformanceInput[] {
  return systemState.agents
    .filter((agent) => agent.mode !== 'SHADOW')
    .map((agent) => {
    const agentTrades = systemState.closedTrades.filter((t) => t.botId === agent.agentId);
    const tradesCount = agentTrades.length;
    const wins = agentTrades.filter((t) => (Number(t.netPnlUsdt) || 0) >= 0);
    const losses = agentTrades.filter((t) => (Number(t.netPnlUsdt) || 0) < 0);
    const winRatePct = tradesCount > 0 ? (wins.length / tradesCount) * 100 : 0;
    const grossWin = wins.reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0);
    const grossLoss = Math.abs(losses.reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0));
    const realizedPnlUsdt = agentTrades.reduce((acc, t) => acc + (Number(t.netPnlUsdt) || 0), 0);
    const profitFactor =
      grossLoss > 0
        ? grossWin / grossLoss
        : grossWin > 0
        ? 2.5
        : Number(agent.profitFactor) || 1.5;

    const brain = agent.brain || createDefaultBotBrain(agent.engineType, agent.agentId);

    return {
      agentId: agent.agentId,
      name: agent.name,
      strategyFamily: agent.strategyFamily,
      preferredEvents: agent.preferredEvents,
      directionBias: agent.directionBias,
      isEnabled: agent.isEnabled !== false,
      tradesCount,
      winRatePct: Number(winRatePct.toFixed(1)),
      profitFactor: Number(profitFactor.toFixed(2)),
      realizedPnlUsdt: Number(realizedPnlUsdt.toFixed(2)),
      riskPerTradePct: Number(agent.riskPerTradePct) || 1.3,
      targetTpPct: Number(agent.targetTpPct) || 2.0,
      confidenceThreshold: Math.max(0.26, Number(brain.confidenceThreshold) || 0.27),
      atrMultiplier: Number(brain.atrMultiplier) || 1.4,
      weights: brain.weights,
      mutationCount: Number(agent.mutationCount) || 0,
      lastMutatedAt: agent.lastMutatedAt,
      latestTradeClosedAt:
        agentTrades.length > 0
          ? Math.max(...agentTrades.map((t) => Number(t.closedAt) || 0))
          : undefined,
    };
  });
}

export function buildAiConductorStatusPayload(snapshotOverride?: MarketSnapshotForAi): {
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
  latestDecision: AiConductorDecision | null;
  history: AiConductorDecision[];
} {
  const latest = systemState.currentAiConductorDecision || null;
  const currentEvent =
    snapshotOverride?.primaryEvent ||
    (lastSyncedMarketEvent && Date.now() - lastSyncedMarketEvent.updatedAt < 5 * 60 * 1000
      ? lastSyncedMarketEvent.primaryEvent
      : latest?.primaryEvent) ||
    'LOW_VOL_RANGE';
  const resolvedDirectionMode: AiAllowedDirectionMode =
    latest && latest.primaryEvent === currentEvent && latest.allowedDirectionMode
      ? latest.allowedDirectionMode
      : resolveDefaultDirectionModeForEvent(currentEvent);
  const activeComboIds = systemState.agents
    .filter((a) => a.isEnabled !== false)
    .map((a) => a.agentId);
  const liveNews = computeLiveNewsContext(Date.now());

  return {
    enabled: systemState.aiConductorEnabled !== false,
    intervalMinutes: 20,
    lastRunAt: systemState.lastAiConductorRunAt ? systemState.lastAiConductorRunAt : null,
    currentEvent,
    currentEventLabelRu:
      snapshotOverride?.eventLabelRu ||
      (latest?.primaryEvent === currentEvent ? latest?.eventLabelRu : undefined) ||
      EVENT_LABELS_RU[currentEvent],
    secondaryEvents: snapshotOverride?.secondaryEvents || [],
    allowedDirectionMode: resolvedDirectionMode,
    blockedSymbols: Array.isArray(latest?.blockedSymbols) ? latest.blockedSymbols : [],
    newsContext: {
      marketNewsScore: liveNews.marketNewsScore,
      freshCount6h: liveNews.freshCount6h,
      criticalRiskSymbols: liveNews.criticalRiskSymbols,
      summaryItems: liveNews.summaryItems,
    },
    policyStats: systemState.policyStats || {
      totalChecks: 0,
      allowedCount: 0,
      blockedByAiPolicy: 0,
      blockedByNews: 0,
      blockedByRules: 0,
      blockedBySettings: 0,
    },
    recalibrationStats: computeRecalibrationStats(),
    activeComboIds: latest?.activeComboIds?.length ? latest.activeComboIds : activeComboIds,
    totalStrategiesCount: systemState.agents.length,
    latestDecision: latest,
    history: (systemState.aiConductorHistory || []).slice(0, 12),
  };
}

export const conductorVerdictCache = createConductorVerdictCache();

// Order-flow slices for the conductor prompt: recent filled liquidations,
// taker buy/sell flow, open interest (all public OKX REST) + smartmoney
// consensus (signed journal endpoint, fail-open without keys). Advisory
// only — cached 60s per symbol, every slice fails open to empty.
export const orderFlowAdvisoryCache = new Map<string, { at: number; advisories: string[] }>();
// OKX Orbit crowd-sentiment ranking is account-wide (not per symbol): one signed
// fetch serves all symbols for 10 minutes. Crowd mood only — labelled as such.
export let orbitSentimentCache: { at: number; data: unknown } | null = null;
export async function fetchOrbitSentimentData(): Promise<unknown> {
  if (orbitSentimentCache && Date.now() - orbitSentimentCache.at < 600_000) return orbitSentimentCache.data;
  const res: any = await executeOkxPrivateRequest({
    method: 'GET',
    requestPath: '/api/v5/orbit/currency-sentiment-ranking?instType=SWAP',
    timeoutMs: 5000,
  }).catch(() => ({ attempted: false, ok: false, retMsg: 'error', rttMs: 0 }));
  if (res?.ok) {
    orbitSentimentCache = { at: Date.now(), data: res.data };
    return res.data;
  }
  return null;
}
// In-memory OI history per symbol (one sample per minute, up to 6h) so the
// conductor sees whether open interest is growing or unwinding, not just a level.
export const oiHistoryCache = new Map<string, Array<{ ts: number; oiUsd: number }>>();
export const OI_HISTORY_MAX_AGE_MS = 6 * 3600_000;
export const OI_SAMPLE_MIN_INTERVAL_MS = 60_000;

export function recordOiSample(
  symbol: string,
  oiUsd: unknown,
  nowMs: number
): Array<{ ts: number; oiUsd: number }> {
  const n = Number(oiUsd);
  const list = oiHistoryCache.get(symbol) || [];
  if (Number.isFinite(n) && n > 0) {
    const last = list[list.length - 1];
    if (!last || nowMs - last.ts >= OI_SAMPLE_MIN_INTERVAL_MS) list.push({ ts: nowMs, oiUsd: n });
  }
  const fresh = list.filter((s) => nowMs - s.ts <= OI_HISTORY_MAX_AGE_MS).slice(-360);
  if (fresh.length > 0) oiHistoryCache.set(symbol, fresh);
  else oiHistoryCache.delete(symbol);
  return fresh;
}

export async function fetchOrderFlowAdvisories(symbol: string): Promise<string[]> {
  if (typeof symbol !== 'string' || !symbol.trim()) return [];
  const cached = orderFlowAdvisoryCache.get(symbol);
  if (cached && Date.now() - cached.at < 60_000) return cached.advisories;
  const instId = `${symbol.replace(/USDT$/, '')}-USDT-SWAP`;
  const uly = `${symbol.replace(/USDT$/, '')}-USDT`;
  const [liqRes, tradesRes, oiRes, smRes, sentimentData] = await Promise.all([
    fetchOkxPublicJson(
      `/api/v5/public/liquidation-orders?instType=SWAP&uly=${encodeURIComponent(uly)}&state=filled&limit=100`,
      4000
    ).catch(() => ({ ok: false, data: null, rttMs: 0 })),
    fetchOkxPublicJson(`/api/v5/market/trades?instId=${encodeURIComponent(instId)}&limit=100`, 4000).catch(
      () => ({ ok: false, data: null, rttMs: 0 })
    ),
    fetchOkxPublicJson(
      `/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`,
      4000
    ).catch(() => ({ ok: false, data: null, rttMs: 0 })),
    executeOkxPrivateRequest({
      method: 'GET',
      requestPath: `/api/v5/journal/smartmoney/overview?instCcyList=${encodeURIComponent(symbol.replace(/USDT$/, ''))}`,
      timeoutMs: 5000,
    }).catch(() => ({ attempted: false, ok: false, retMsg: 'error', rttMs: 0 })),
    fetchOrbitSentimentData(),
  ]);
  const liqRows: any[] = liqRes.ok ? (liqRes.data?.data ?? []).flatMap((g: any) => g?.details ?? []) : [];
  const nowMs = Date.now();
  const oiUsdNow = oiRes.ok ? oiRes.data?.data?.[0]?.oiUsd : undefined;
  const oiHistory = oiUsdNow !== undefined ? recordOiSample(symbol, oiUsdNow, nowMs) : oiHistoryCache.get(symbol) || [];
  const advisories = buildOrderFlowAdvisories({
    nowMs,
    liquidations: liqRows,
    trades: tradesRes.ok ? (tradesRes.data?.data ?? []) : [],
    oiUsd: oiUsdNow,
    oiHistory,
    smartMoney: smRes.ok ? parseSmartMoneyOverview((smRes as any).data, symbol.replace(/USDT$/, '')) : null,
  });
  const sentimentLine = sentimentData ? parseOrbitSentiment(sentimentData, symbol.replace(/USDT$/, '')) : null;
  if (sentimentLine) advisories.push(sentimentLine);
  if (orderFlowAdvisoryCache.size > 64) orderFlowAdvisoryCache.clear();
  orderFlowAdvisoryCache.set(symbol, { at: Date.now(), advisories });
  return advisories;
}

// ==== Kronos forecast sidecar (kronos_sidecar/server.py, K-line foundation model) ====
// Advisory feature only: the forecast goes into the conductor prompt and the paper journal.
// Fail-open: when the sidecar is down or still loading, trading continues without a forecast.
export const KRONOS_SIDECAR_URL = (process.env.ZIMA_KRONOS_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
export const KRONOS_ENABLED = process.env.ZIMA_KRONOS_ENABLED !== '0';
export const KRONOS_PRED_LEN = Math.max(1, Math.min(32, Math.floor(Number(process.env.ZIMA_KRONOS_PRED_LEN) || 8)));
export const KRONOS_SAMPLES = Math.max(1, Math.min(5, Math.floor(Number(process.env.ZIMA_KRONOS_SAMPLES) || 3)));
export const KRONOS_LOOKBACK_BARS = 300; // 15m bars; Kronos max context is 512
export const kronosForecastCache = new Map<string, { at: number; forecast: KronosForecast | null }>();
// Forecast inference takes ~12 s on CPU, so the engine cycle never awaits it: a missing or
// stale symbol is queued here and refreshed in the background, one symbol at a time.
export const kronosRefreshQueue: string[] = [];
export const kronosRefreshQueued = new Set<string>();
export let kronosRefreshBusy = false;
export const kronosStatus = {
  enabled: KRONOS_ENABLED,
  url: KRONOS_SIDECAR_URL,
  sidecarPid: null as number | null,
  lastReadyAt: null as number | null,
  lastForecastAt: null as number | null,
  lastForecastSymbol: null as string | null,
  lastError: null as string | null,
  lastErrorAt: null as number | null,
};

export function kronosSetError(msg: string): void {
  kronosStatus.lastError = msg.slice(0, 300);
  kronosStatus.lastErrorAt = Date.now();
}

export async function fetchKronosSidecar(pathname: string, init: RequestInit | undefined, timeoutMs: number): Promise<any | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(KRONOS_SIDECAR_URL + pathname, { ...(init || {}), signal: ctl.signal });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok || !json) {
      kronosSetError(`${pathname} HTTP ${res.status}: ${String(json?.error || text).slice(0, 200)}`);
      return null;
    }
    return json;
  } catch (err: any) {
    kronosSetError(`${pathname}: ${err?.name || 'Error'} ${err?.message || ''}`.trim());
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function kronosRememberForecast(key: string, forecast: KronosForecast | null): void {
  if (kronosForecastCache.size > 128) kronosForecastCache.clear();
  kronosForecastCache.set(key, { at: Date.now(), forecast });
}

export async function refreshKronosForecast(key: string): Promise<void> {
  try {
    const bars = await fetchRealBybitKlines(key, '15', KRONOS_LOOKBACK_BARS);
    if (bars.length < 64) {
      kronosRememberForecast(key, null);
      return;
    }
    const payload = {
      symbol: key,
      bars: bars.map((b) => [b.timestamp, b.open, b.high, b.low, b.close, b.volume]),
      pred_len: KRONOS_PRED_LEN,
      samples: KRONOS_SAMPLES,
    };
    const raw = await fetchKronosSidecar(
      '/forecast',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      60_000
    );
    const forecast = parseKronosForecastResponse(raw, key);
    if (forecast) {
      kronosStatus.lastForecastAt = forecast.atMs;
      kronosStatus.lastForecastSymbol = key;
      kronosStatus.lastReadyAt = forecast.atMs;
      kronosStatus.lastError = null;
      kronosStatus.lastErrorAt = null;
    }
    kronosRememberForecast(key, forecast);
  } catch (err: any) {
    kronosSetError(`forecast ${key}: ${err?.message || err}`);
    kronosRememberForecast(key, null);
  }
}

// One inference at a time: the sidecar holds a single model and CPU is the bottleneck.
export function pumpKronosRefreshQueue(): void {
  if (kronosRefreshBusy) return;
  const next = kronosRefreshQueue.shift();
  if (!next) return;
  kronosRefreshBusy = true;
  void refreshKronosForecast(next).finally(() => {
    kronosRefreshQueued.delete(next);
    kronosRefreshBusy = false;
    pumpKronosRefreshQueue();
  });
}

export function queueKronosRefresh(key: string): void {
  if (kronosRefreshQueued.has(key)) return;
  if (kronosRefreshQueue.length >= 16) return; // bounded; a symbol re-queues on its next cycle
  kronosRefreshQueued.add(key);
  kronosRefreshQueue.push(key);
  pumpKronosRefreshQueue();
}

// Non-blocking: returns the cached forecast (possibly slightly stale while a refresh runs)
// or null on a cold cache; the next cycles get the fresh forecast from the cache.
export function fetchKronosForecast(symbol: string): KronosForecast | null {
  if (!KRONOS_ENABLED) return null;
  if (typeof symbol !== 'string' || !symbol.trim()) return null;
  const key = symbol.toUpperCase();
  const ttlMs = envPositiveNumber('ZIMA_KRONOS_TTL_MIN', 10) * 60_000;
  const cached = kronosForecastCache.get(key);
  // Positive forecasts live for TTL; misses/failures are retried after 60s.
  const fresh = !!cached && Date.now() - cached.at < (cached.forecast ? ttlMs : 60_000);
  if (!fresh) queueKronosRefresh(key);
  return cached?.forecast ?? null;
}

export const KRONOS_PID_FILE = path.join(process.cwd(), 'data', 'kronos-sidecar.pid');
export const KRONOS_LOG_FILE = path.join(process.cwd(), 'data', 'kronos-sidecar.log');

// Starts the Python Kronos sidecar at boot. If .kronos-venv is missing and autosetup is
// allowed (default), runs kronos_sidecar/setup.sh in the background and launches afterwards.
// Everything is fail-open: no venv/torch/model simply means no Kronos line in the prompt.
export function startKronosSidecar(): void {
  if (!KRONOS_ENABLED) return;
  const root = process.cwd();
  const script = path.join(root, 'kronos_sidecar', 'server.py');
  if (!fs.existsSync(script)) return;
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  } catch {
    // ignore
  }
  let logTarget: number | 'ignore' = 'ignore';
  try {
    logTarget = fs.openSync(KRONOS_LOG_FILE, 'a');
  } catch {
    logTarget = 'ignore';
  }
  // A sidecar from the previous pm2 boot may still hold the port: stop it via the pid file.
  try {
    if (fs.existsSync(KRONOS_PID_FILE)) {
      const oldPid = Number(fs.readFileSync(KRONOS_PID_FILE, 'utf-8').trim());
      if (Number.isFinite(oldPid) && oldPid > 1) {
        try {
          process.kill(oldPid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
      fs.unlinkSync(KRONOS_PID_FILE);
    }
  } catch {
    // ignore
  }
  let sidecarUrl: URL | null = null;
  try {
    sidecarUrl = new URL(KRONOS_SIDECAR_URL);
  } catch {
    sidecarUrl = null;
  }
  const sidecarEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    KRONOS_HOST: sidecarUrl?.hostname || '127.0.0.1',
    KRONOS_PORT: sidecarUrl?.port || '8765',
    KRONOS_MODEL: process.env.KRONOS_MODEL || 'NeoQuasar/Kronos-small',
    KRONOS_TOKENIZER: process.env.KRONOS_TOKENIZER || 'NeoQuasar/Kronos-Tokenizer-base',
    KRONOS_CACHE_DIR: process.env.KRONOS_CACHE_DIR || path.join(root, 'data', 'kronos-cache'),
  };
  const launch = (pythonBin: string, delayMs: number) => {
    const timer = setTimeout(() => {
      const child = spawn(pythonBin, [script], { cwd: root, env: sidecarEnv, stdio: ['ignore', logTarget, logTarget] });
      if (child.pid) {
        kronosStatus.sidecarPid = child.pid;
        try {
          fs.writeFileSync(KRONOS_PID_FILE, String(child.pid));
        } catch {
          // ignore
        }
      }
      child.on('error', (err) => kronosSetError(`sidecar spawn failed: ${err.message}`));
      child.on('exit', (code) => {
        kronosStatus.sidecarPid = null;
        kronosSetError(`sidecar exited (code ${code}); see data/kronos-sidecar.log`);
      });
    }, delayMs);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
  };
  const explicitPy = (process.env.ZIMA_KRONOS_PYTHON || '').trim();
  const venvPy = path.join(root, '.kronos-venv', 'bin', 'python');
  // setup.sh writes this marker only after torch and the Kronos deps import cleanly,
  // so a partial venv (created when python3-venv was missing) is never launched.
  const venvReadyMarker = path.join(root, '.kronos-venv', '.zima-kronos-ready');
  const venvReady = () => fs.existsSync(venvPy) && fs.existsSync(venvReadyMarker);
  if (explicitPy) {
    launch(explicitPy, 0);
    return;
  }
  if (venvReady()) {
    launch(venvPy, 0);
    return;
  }
  if (process.env.ZIMA_KRONOS_AUTOSETUP === '0') {
    kronosSetError('kronos venv not ready: run "bash kronos_sidecar/setup.sh" on the server');
    return;
  }
  const setup = path.join(root, 'kronos_sidecar', 'setup.sh');
  if (!fs.existsSync(setup)) return;
  kronosSetError('kronos venv not ready: running kronos_sidecar/setup.sh in background (see data/kronos-sidecar.log)');
  const setupChild = spawn('bash', [setup], { cwd: root, env: process.env, stdio: ['ignore', logTarget, logTarget] });
  setupChild.on('error', (err) => kronosSetError(`kronos setup spawn failed: ${err.message}`));
  setupChild.on('exit', (code) => {
    if (code === 0 && venvReady()) {
      kronosStatus.lastError = null;
      launch(venvPy, 0);
    } else {
      kronosSetError(`kronos setup failed (exit ${code}); see data/kronos-sidecar.log`);
    }
  });
}

export let lastConductorJournalResolveAt = 0;
// Paper-resolves open journal entries against OKX public tickers (throttled 30s).
export async function resolveConductorJournalPaper(): Promise<void> {
  const now = Date.now();
  if (now - lastConductorJournalResolveAt < 30_000) return;
  lastConductorJournalResolveAt = now;
  const open = (systemState.conductorJournal || []).filter((e) => paperEntryStillTracking(e));
  if (open.length === 0) return;
  const symbols = [...new Set(open.map((e) => e.symbol))].slice(0, 40);
  let changed = false;
  for (const symbol of symbols) {
    try {
      const instId = symbol.replace(/USDT$/, '-USDT-SWAP');
      const r = await fetchOkxPublicJson(`/api/v5/market/ticker?instId=${instId}`);
      const last = Number(r.data?.data?.[0]?.last);
      if (!(last > 0)) continue;
      for (const e of open) {
        if (e.symbol === symbol && updatePaperEntry(e, last, now)) changed = true;
      }
    } catch {
      // next cycle retries
    }
  }
  if (changed) savePersistedState();
}

export async function runConductorEntryVerdict(
  candidate: ConductorCandidateInput,
  market: ConductorMarketContextInput
): Promise<ConductorVerdict | null> {
  const expected = { symbol: candidate.symbol, side: candidate.side };
  // Cooldown cache: repeated scans of the same symbol+side reuse the last REJECT
  // (3 min) or "no verdict" (30 s) instead of burning an LLM call every scan.
  const cached = getCachedConductorVerdict(conductorVerdictCache, expected.symbol, expected.side);
  if (cached !== undefined) return cached;
  const prompt = buildConductorDecisionPrompt({ candidate, market });
  const attempts: Array<() => Promise<{ ok: boolean; text: string; modelUsed?: string; source?: string }>> = [];
  if (ollamaCloud.getPoolStatus().totalKeys > 0 && llmProviderBreaker.canAttempt('OLLAMA_AI')) {
    attempts.push(async () => {
      const r = await callOllamaCloud(prompt, ollamaCloud.getSelectedModel() || 'gpt-oss:20b', 12000);
      return { ok: r.ok, text: r.text, modelUsed: r.modelUsed, source: 'OLLAMA_AI' };
    });
  }
  attempts.push(async () => {
    const r = await callFreeCloudLlmFallback(prompt, { timeoutMs: 10000, jsonMode: true, isBackgroundConductor: true });
    return r ? { ok: r.ok, text: r.text, modelUsed: r.modelUsed, source: r.source } : { ok: false, text: '' };
  });
  for (const attempt of attempts) {
    try {
      const r = await attempt();
      if (r.ok && r.text) {
        const verdict = parseConductorVerdict(r.text, expected, { modelUsed: r.modelUsed, source: r.source });
        if (verdict) {
          rememberConductorVerdict(conductorVerdictCache, expected.symbol, expected.side, verdict);
          return verdict;
        }
      }
    } catch {
      // next attempt
    }
  }
  rememberConductorVerdict(conductorVerdictCache, expected.symbol, expected.side, null);
  return null; // fail-safe: no valid verdict -> no trade
}

export async function runAiConductorCycle(options?: {
  force?: boolean;
  manualTrigger?: boolean;
}): Promise<AiConductorDecision | null> {
  if (isAiConductorRunning) {
    return systemState.currentAiConductorDecision || null;
  }
  if (!options?.manualTrigger && !options?.force && systemState.aiConductorEnabled === false) {
    return systemState.currentAiConductorDecision || null;
  }

  isAiConductorRunning = true;
  const startedAt = Date.now();
  try {
    const snapshot = await computeLiveMarketSnapshotForAi();
    const strategiesPerf = computeStrategyPerformanceInputs();
    const prompt = buildAiConductorPrompt(snapshot, strategiesPerf);

    const hasOllamaKeys = ollamaCloud.getPoolStatus().totalKeys > 0;
    let decision: AiConductorDecision | null = null;

    if (hasOllamaKeys) {
      const targetModel = ollamaCloud.getSelectedModel() || 'gpt-oss:20b';
      const llmRes = await Promise.race([
        callOllamaCloud(prompt, targetModel, 16000),
        new Promise<{ text: string; latencyMs: number; ok: boolean; modelUsed?: string }>((resolve) =>
          setTimeout(
            () => resolve({ text: '', latencyMs: Date.now() - startedAt, ok: false, modelUsed: targetModel }),
            24000
          )
        ),
      ]);

      if (llmRes.ok && llmRes.text) {
        decision = parseAiConductorResponse(llmRes.text, strategiesPerf, snapshot, {
          modelUsed: llmRes.modelUsed || targetModel,
          latencyMs: llmRes.latencyMs,
          nowTs: Date.now(),
          source: 'OLLAMA_AI',
        });
      }
    }

    if (!decision) {
      const freeAiRes = await callFreeCloudLlmFallback(prompt, {
        timeoutMs: 14000,
        jsonMode: true,
        isBackgroundConductor: !options?.manualTrigger,
      });
      if (freeAiRes && freeAiRes.ok && freeAiRes.text) {
        decision = parseAiConductorResponse(freeAiRes.text, strategiesPerf, snapshot, {
          modelUsed: freeAiRes.modelUsed,
          latencyMs: freeAiRes.latencyMs,
          nowTs: Date.now(),
          source: freeAiRes.source,
        });
      }
    }

    if (!decision) {
      decision = applyDeterministicEvolutionFallback(snapshot, strategiesPerf, {
        modelUsed: hasOllamaKeys ? 'quant-rule-fallback' : 'quant-engine-local',
        latencyMs: Date.now() - startedAt,
        nowTs: Date.now(),
      });
    }

    const contractValidation = validateAiCoordinatorContractV1({
      timestamp: decision.timestamp,
      primaryEvent: decision.primaryEvent,
      allowedDirectionMode: decision.allowedDirectionMode,
      blockedSymbols: decision.blockedSymbols,
      selectedComboIds: decision.activeComboIds,
      conflictResolutionNote: 'Single symbol owner selected by confidence & portfolio risk budget',
      summary: decision.summary,
      mutations: (decision.mutations || []).map((m) => ({
        agentId: m.agentId,
        reason: m.reason,
        confidenceThresholdDelta: m.confidenceThresholdDelta,
        riskPerTradePct: m.riskPerTradePct,
        targetTpPct: m.targetTpPct,
        atrMultiplier: m.atrMultiplier,
      })),
    });
    if (!contractValidation.valid) {
      recordRiskEvent({
        severity: 'WARNING',
        code: 'AI_CONTRACT_VALIDATION_FAILED',
        reason: contractValidation.errors.join(', '),
        actionTaken: 'FALLBACK_CONSERVATIVE_RULE',
      });
    }
    const perfByAgentId = new Map(strategiesPerf.map((s) => [s.agentId, s]));
    if (Array.isArray(decision.mutations) && decision.mutations.length > 0) {
      decision.mutations = decision.mutations.filter((m) => {
        const sp = perfByAgentId.get(m.agentId);
        if (!sp || sp.tradesCount <= 0) return false;
        if (typeof sp.lastMutatedAt === 'number' && sp.lastMutatedAt > 0) {
          return typeof sp.latestTradeClosedAt === 'number' && sp.latestTradeClosedAt > sp.lastMutatedAt;
        }
        return true;
      });
    }
    const liveManageableAgents = systemState.agents.filter((a) => a.mode !== 'SHADOW');
    // Periodic conductor no longer mutates agent risk/TP params: the entry
    // conductor is the sole trader, and parameter drift fought its verdicts.
    void liveManageableAgents;
    void contractValidation;
    const applied = { mutatedIds: [] as string[] };
    systemState.lastAiConductorRunAt = decision.timestamp;
    systemState.currentAiConductorDecision = decision;
    lastSyncedMarketEvent = {
      primaryEvent: decision.primaryEvent,
      allowedDirectionMode:
        decision.allowedDirectionMode || resolveDefaultDirectionModeForEvent(decision.primaryEvent),
      updatedAt: decision.timestamp,
    };
    systemState.aiConductorHistory = [decision, ...(systemState.aiConductorHistory || [])].slice(0, 24);

    const botConductorLabel =
      decision.source === 'OLLAMA_AI'
        ? `Ollama (${decision.modelUsed})`
        : decision.source === 'GEMINI_AI'
        ? `Gemini (${decision.modelUsed})`
        : decision.source === 'GIGACHAT_AI'
        ? `GigaChat (${decision.modelUsed})`
        : decision.source === 'ZHIPU_AI'
        ? `Zhipu GLM (${decision.modelUsed})`
        : decision.source === 'GROQ_AI'
        ? `Groq (${decision.modelUsed})`
        : decision.source === 'OPENROUTER_AI'
        ? `OpenRouter (${decision.modelUsed})`
        : 'Квант-Дирижёр';

    addBotLog({
      botId: 'ai-conductor',
      botName: botConductorLabel,
      action: 'SCAN_PASS',
      symbol: decision.primaryEvent,
      message: `Событие «${decision.eventLabelRu}» -> связка ${decision.activeComboIds.length}/${systemState.agents.length} стратегий, мутаций: ${applied.mutatedIds.length}. ${decision.summary}`,
      rttMs: decision.latencyMs || 15,
    });

    savePersistedState(true);
    return decision;
  } catch (err) {
    console.warn('AI Conductor cycle warning:', err);
    return systemState.currentAiConductorDecision || null;
  } finally {
    isAiConductorRunning = false;
  }
}

// Market Regime, Trend Drift & Continuous Zero-Lag Auto-Adaptation Engine
// ============================================================================
export let lastRetrainingAlertTs = 0;
export let lastNotifiedRegimeTitle = '';
export let cachedMarketTrendAudit: MarketTrendAuditResult | null = null;
export let lastTrendAuditTs = 0;
export let lastSyncedMarketEvent: {
  primaryEvent: MarketEventKey;
  allowedDirectionMode: AiAllowedDirectionMode;
  updatedAt: number;
} | null = null;

export interface MarketTrendMover {
  symbol: string;
  priceChangePct: number;
  turnover24h: number;
  atrPct: number;
  price: number;
}

export interface MarketTrendAuditResult {
  timestamp: number;
  regime: MarketRegimeType;
  regimeTitle: string;
  regimeSummary: string;
  totalPairsScanned: number;
  advancersCount: number;
  declinersCount: number;
  marketBreadthPct: number;
  topGainers: MarketTrendMover[];
  topLosers: MarketTrendMover[];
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

export async function analyzeMarketTrendsAndRetrainingNeeds(
  notifyTelegram = false,
  forceRefresh = false
): Promise<MarketTrendAuditResult> {
  const now = Date.now();

  // 1. Zero-Lag Fast-Path: return memoized snapshot if within 45s cache window
  if (!forceRefresh && cachedMarketTrendAudit && now - lastTrendAuditTs < 45000) {
    return cachedMarketTrendAudit;
  }

  const tickers = await fetchRealBybitTickers();
  const validTickers = tickers.filter((t: any) => t.price > 0 && t.turnover24h >= 1500000);
  const totalPairsScanned = validTickers.length || 1;
  const advancers = validTickers.filter((t: any) => (t.priceChangePct || 0) > 0);
  const decliners = validTickers.filter((t: any) => (t.priceChangePct || 0) < 0);
  const advancersCount = advancers.length;
  const declinersCount = decliners.length;
  const marketBreadthPct = Number(((advancersCount / totalPairsScanned) * 100).toFixed(1));

  // Sort by gainers and losers across the entire market
  const sortedGainers = [...validTickers].sort((a: any, b: any) => (b.priceChangePct || 0) - (a.priceChangePct || 0));
  const topGainers: MarketTrendMover[] = sortedGainers.slice(0, 5).map((t: any) => ({
    symbol: t.symbol,
    priceChangePct: t.priceChangePct || 0,
    turnover24h: t.turnover24h || 0,
    atrPct: t.atrPct || 2.5,
    price: t.price || 0,
  }));

  const sortedLosers = [...validTickers].sort((a: any, b: any) => (a.priceChangePct || 0) - (b.priceChangePct || 0));
  const topLosers: MarketTrendMover[] = sortedLosers.slice(0, 5).map((t: any) => ({
    symbol: t.symbol,
    priceChangePct: t.priceChangePct || 0,
    turnover24h: t.turnover24h || 0,
    atrPct: t.atrPct || 2.5,
    price: t.price || 0,
  }));

  const topTrendingSymbols = Array.from(
    new Set([...topGainers.map((g) => g.symbol), ...topLosers.map((l) => l.symbol)])
  );

  const btc = validTickers.find((t: any) => t.symbol === 'BTCUSDT') || { priceChangePct: 0, atrPct: 2.5 };
  const eth = validTickers.find((t: any) => t.symbol === 'ETHUSDT') || { priceChangePct: 0, atrPct: 3.0 };
  const sol = validTickers.find((t: any) => t.symbol === 'SOLUSDT') || { priceChangePct: 0, atrPct: 3.5 };

  const btcChange = btc.priceChangePct || 0;
  const ethChange = eth.priceChangePct || 0;
  const solChange = sol.priceChangePct || 0;

  // Average ATR of all liquid market tickers
  const avgAtr =
    validTickers.length > 0
      ? Number((validTickers.reduce((acc: number, t: any) => acc + (t.atrPct || 2.5), 0) / validTickers.length).toFixed(2))
      : 3.0;

  // Detect regime across the full market (altcoin movements, market-wide dumps, selective pumps)
  let regime: MarketRegimeType = 'RANGE_CHOP';
  let regimeTitle = '🔄 Боковой диапазон (Range / Choppy)';
  let regimeSummary = `Рынок консолидируется: ${advancersCount} пар в плюсе, ${declinersCount} в минусе (рыночная ширина ${marketBreadthPct}%).`;

  const topGainerAvg =
    topGainers.slice(0, 3).reduce((acc, g) => acc + g.priceChangePct, 0) / Math.max(1, Math.min(3, topGainers.length));
  const topLoserAvg =
    topLosers.slice(0, 3).reduce((acc, l) => acc + l.priceChangePct, 0) / Math.max(1, Math.min(3, topLosers.length));

  if (marketBreadthPct >= 65 && topGainerAvg >= 5.0) {
    regime = 'ALT_SEASON_EXPANSION';
    regimeTitle = '🚀 Альт-сезон / Широкий импульс альткоинов';
    regimeSummary = `Масштабный рост по всему рынку: ${marketBreadthPct}% монет в зелёной зоне. Лидеры: ${topGainers.map((g) => `${g.symbol} +${g.priceChangePct}%`).slice(0, 3).join(', ')}.`;
  } else if (marketBreadthPct <= 30 && topLoserAvg <= -5.0) {
    regime = 'MARKET_WIDE_DUMP';
    regimeTitle = '📉 Общерыночный сброс (Market-Wide Flush)';
    regimeSummary = `Широкие распродажи: ${declinersCount} из ${totalPairsScanned} пар падают. Лидеры падения: ${topLosers.map((l) => `${l.symbol} ${l.priceChangePct}%`).slice(0, 3).join(', ')}.`;
  } else if (topGainerAvg >= 7.0 && Math.abs(btcChange) <= 2.0) {
    regime = 'SELECTIVE_PUMPS';
    regimeTitle = '🎯 Выборочные пампы трендовых альтов';
    regimeSummary = `Биткоин во флэте (${btcChange >= 0 ? '+' : ''}${btcChange}%), но отдельные альткоины показывают взрывной рост: ${topGainers.map((g) => `${g.symbol} +${g.priceChangePct}%`).slice(0, 3).join(', ')}.`;
  } else if (btcChange >= 3.0 && ethChange >= 2.0) {
    regime = 'STRONG_BULL';
    regimeTitle = '🚀 Сильный бычий тренд (Bullish Expansion)';
    regimeSummary = `Мощный восходящий импульс локомотивов: BTC +${btcChange}%, ETH +${ethChange}%. Высокая вероятность продолжения тренда.`;
  } else if (btcChange <= -3.0 && ethChange <= -2.0) {
    regime = 'STRONG_BEAR';
    regimeTitle = '📉 Сильный медвежий пробой (Bearish Breakdown)';
    regimeSummary = `Резкий импульс продаж локомотивов: BTC ${btcChange}%, ETH ${ethChange}%. Повышенные риски ложных отскоков.`;
  } else if (avgAtr >= 4.2 || Math.abs(btcChange) >= 4.0) {
    regime = 'HIGH_VOLATILITY';
    regimeTitle = '⚡ Высокая волатильность рынка (High Market ATR)';
    regimeSummary = `Всплеск волатильности по рынку (средний ATR ${avgAtr}%). Резкие проскальзывания и расширение спредов.`;
  }

  systemState.currentMarketRegime = regimeTitle;

  // 2. DETERMINISTIC TREND-GRID MODE (Variant 3):
  // Keep bot weights and confidenceThresholds fixed so background market volatility does not mutate entry rules.
  const isAutoAdaptEnabled = systemState.autoMarketAdaptationEnabled !== false;

  for (const bot of systemState.agents) {
    if (!bot.brain) {
      bot.brain = createDefaultBotBrain(bot.engineType, bot.agentId);
    }
    bot.currentRegime = regimeTitle;
    bot.lastAutoAdaptedAt = now;
    bot.autoMarketAdaptationEnabled = isAutoAdaptEnabled;
  }
  systemState.lastAutoAdaptedAt = now;

  // Training removed: no retraining recommendation, no external trainer command.
  const hoursSinceLastTrain = 0;
  const isRetrainingRecommended = false;
  const retrainingReason = 'Обучение удалено: вход в сделку решает только нейросеть-дирижёр.';
  const recommendedCommand = '';

  // Silent online Market Regime Radar: update regime metadata without spamming Telegram pushes
  if (regimeTitle !== lastNotifiedRegimeTitle) {
    lastRetrainingAlertTs = now;
    lastNotifiedRegimeTitle = regimeTitle;
  }

  const auditResult: MarketTrendAuditResult = {
    timestamp: now,
    regime,
    regimeTitle,
    regimeSummary,
    totalPairsScanned,
    advancersCount,
    declinersCount,
    marketBreadthPct,
    topGainers,
    topLosers,
    topTrendingSymbols,
    btcChange24hPct: btcChange,
    ethChange24hPct: ethChange,
    solChange24hPct: solChange,
    avgAtrPct: avgAtr,
    isRetrainingRecommended,
    retrainingReason,
    hoursSinceLastTrain,
    recommendedCommand,
    autoAdaptationActive: isAutoAdaptEnabled,
    lastAutoAdaptedAt: systemState.lastAutoAdaptedAt || now,
  };

  cachedMarketTrendAudit = auditResult;
  lastTrendAuditTs = now;

  // Check if detected Primary Market Event shifted cleanly and run AI Conductor with >= 3 min cooldown
  if (systemState.aiConductorEnabled !== false) {
    const prevEvent = systemState.currentAiConductorDecision?.primaryEvent;
    const msSinceLastAiRun = now - (systemState.lastAiConductorRunAt || 0);
    if (msSinceLastAiRun >= 3 * 60 * 1000) {
      computeLiveMarketSnapshotForAi(auditResult)
        .then((snap) => {
          if (prevEvent && snap.primaryEvent !== prevEvent) {
            runAiConductorCycle({ force: true }).catch(() => {});
          }
        })
        .catch(() => {});
    }
  }

  return auditResult;
}

export function setLastSyncedMarketEvent(next: typeof lastSyncedMarketEvent): void {
  lastSyncedMarketEvent = next;
}

export function resetRetrainingAlertThrottle(): void {
  lastRetrainingAlertTs = 0;
}
