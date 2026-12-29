// Bot engine cycle: the main trading tick (entry scan, position management, exits).
// Extracted verbatim from server.ts.
import { systemState, savePersistedState } from './runtime-state.ts';
import { addBotLog, recordClosedPosition } from './trade-recording.ts';
import {
  emitAppNotification,
  dispatchTelegramNotification,
  isProductionNode,
} from './telegram-bot.ts';
import { buildSymbolMtfContext, measureRealExchangePings } from './market-data.ts';
import { recordRiskEvent } from './wallet-risk.ts';
import {
  loadAiTradeKnowledgeCases,
  loadAiTradeKnowledgeStore,
  saveAiTradeKnowledgeCases,
  backfillKnowledgeCasesFromHistory,
  buildKnowledgePromptBlock,
  loadLatestArchivedStatsSnapshot,
  adaptiveMinConfidence,
} from './ai-trade-knowledge.ts';
import { appendLedgerDecision, noteAcceptedEpisode } from './trade-ledger.ts';
import {
  calibratedWinProbability,
  extractCalibrationSamples,
  fitConfidenceCalibration,
} from './confidence-calibration.ts';

import {
  MarketEventKey,
  computeLiveBtcImpulseMetrics,
  formatBtcDumpGuardMessage,
  detectActiveMarketEvents,
  evaluateBtcBounceShortVeto,
  evaluateConsecutiveLossGuard,
  evaluateCounterTrendDefenseExit,
  evaluateSameDirectionCorrelationCap,
  evaluateStalePositionExit,
  evaluateUnifiedTradePolicy,
  resolveCorrelationCapBySlots,
  resolveDefaultDirectionModeForEvent,
} from './ai-strategy-conductor.ts';
import {
  BOT_ENGINE_CYCLE_HARD_TIMEOUT_MS,
  acquireBotCycleLock,
  createBotCycleWatchdogState,
  cycleBudgetAllowsCall,
  mergeTerminalAndOkxPositionsSummary,
  releaseBotCycleLock,
  runWithHardTimeout,
} from './bot-engine-resilience.ts';
import {
  XaiDecisionRecord,
  applyFreqtradePairlistPipeline,
  buildTrendGridPlan,
  computeEffectiveGridRiskStopPct,
  computeFeedItemFreshnessWeight,
  createDefaultBotBrain,
  evaluateBotSignal,
  evaluateFreqtradeShouldExit,
  evaluateLowProfitPairsProtection,
  evaluateBotReentryCooldownGuard,
  evaluateSymbolCooldownGuard,
  extractMarketFeatures,
  isEligibleDynamicCryptoSymbol,
  resolveDynamicCryptoUniverse,
  resolveDynamicVolatilityLimitPct,
} from './bot-learning-math.ts';
import {
  CONDUCTOR_MIN_CONFIDENCE,
  confidenceAllowsRealEntry,
  confidenceRiskMultiplier,
  createPaperVariantOutcomes,
  realEntryMinConfidence,
  resolveEntryLeverage,
  verdictAllowsTrade,
} from './conductor-decider.ts';
import {
  cachedMarketTrendAudit,
  fetchKronosForecast,
  fetchOrderFlowAdvisories,
  resolveConductorJournalPaper,
  runConductorEntryVerdict,
  setLastSyncedMarketEvent,
} from './conductor-runtime.ts';
import { getMacroBackdropAdvisory } from './macro-backdrop.ts';
import {
  calculateRiskFirewallOrderSize,
  checkMarketGuards,
  computeRiskMultipleTrailParams,
  computeTrailingStopPrice,
  evaluateCrowdLongShortGuard,
  evaluateMacroNewsWindow,
  executeMarketOrderL2,
  getMskSessionRiskProfile,
} from './engine-math.ts';
import { evaluateGlobalRiskGate } from './global-risk-manager.ts';
import {
  formatKronosAdvisory,
  kronosJournalFields,
} from './kronos-forecast.ts';
import {
  executeRealBybitV5Order,
  fetchRealBybitKlines,
  fetchRealBybitOrderbook,
  fetchRealBybitTickers,
  latestOkxKlinesMetaBySymbol,
  latestOkxOrderbookMetaBySymbol,
  prevOkxBookBySymbol,
} from './market-data.ts';
import {
  buildPostOnlyMakerPlan,
  classifyQuantMarketRegime,
  computeDynamicOfiAndVamp,
  computeVpinToxicity,
  evaluateMetaLabelQualityGate,
  evaluateOiCvdRegime,
} from './microstructure-alpha.ts';
import {
  MtfContextSnapshot,
  canStrategyTradeUnderMtf,
} from './mtf-context.ts';
import { toOkxSwapInstId } from './okx-exchange.ts';
import { resolveInstrumentForOrder } from './okx-instrument-registry.ts';
import {
  areOkxKeysConfigured,
  closeRealOkxLivePosition,
  executeRealOkxLiveEntry,
  syncOkxAccountState,
  updateOkxLivePositionProtection,
} from './okx-live-execution.ts';
import {
  fetchOkxLongShortRatio,
  fetchRealOkxFundingRate,
  fetchRealOkxLiquidationOrders,
  fetchRealOkxOpenInterest,
  fetchRealOkxTakerFlowCvd,
  getRecentMacroHeadlineFromFeed,
  okxInstrumentRegistry,
  okxSwapInstrumentsCache,
  refreshOkxSwapInstrumentsCache,
  resolveInstrumentRules,
} from './okx-market.ts';
import {
  buildMarketSnapshotMeta,
  canUseMarketDataForLiveEntry,
  validateOkxKlinesIntegrity,
  validateOkxOrderbookFreshness,
} from './okx-market-data.ts';
import {
  ExchangeFillRecord,
  createPortfolioLedgerEntry,
} from './portfolio-ledger.ts';
import {
  acquirePositionOwnership,
  checkOwnershipForEntry,
} from './position-ownership.ts';
import {
  BASE_MAX_OPEN_SLOTS,
  buildRuntimeSafetyConfig,
  envPositiveNumber,
  resolveBaseMaxOpenSlots,
} from './runtime-config.ts';
import {
  botReentryCooldowns,
  symbolCooldowns,
  syncVirtualPortfolioAndOwnershipState,
} from './runtime-state.ts';
import {
  INSTITUTIONAL_CRYPTO_WHITELIST,
  INSTITUTIONAL_WHITELIST_SET,
} from './symbol-whitelist.ts';
import {
  computeLiveNewsContext,
  isNewsOnlySource,
} from './system-stats.ts';
import { resolvePortfolioIdForStrategy } from './virtual-portfolio.ts';
import {
  computeSystemRealTimeDrawdownState,
  syncDrawdownAndAutoRecovery,
} from './wallet-risk.ts';

export const botCycleWatchdog = createBotCycleWatchdogState();

export const newsScanWatchdog = createBotCycleWatchdogState();

export let lastWatchdogRecoveryLogTs = 0;

const riskGuardLogCooldownMap = new Map<string, number>();
function addThrottledRiskGuardLog(
  cooldownKey: string,
  entry: {
    botId: string;
    botName: string;
    symbol: string;
    side?: 'LONG' | 'SHORT';
    price?: number;
    message: string;
    rttMs: number;
  },
  cooldownMs = 180_000
) {
  const now = Date.now();
  const lastTs = riskGuardLogCooldownMap.get(cooldownKey) || 0;
  // Bot clones (e.g. 3xBounce-Hunter) hit the same system-wide guard in one
  // pass with identical text — keep only one line per cooldown window.
  const messageKey = `msg:${entry.message}`;
  const lastSameMessageTs = riskGuardLogCooldownMap.get(messageKey) || 0;
  if (now - lastTs < cooldownMs || now - lastSameMessageTs < cooldownMs) return;
  riskGuardLogCooldownMap.set(cooldownKey, now);
  riskGuardLogCooldownMap.set(messageKey, now);
  if (riskGuardLogCooldownMap.size > 800) {
    const firstKey = riskGuardLogCooldownMap.keys().next().value;
    if (firstKey) riskGuardLogCooldownMap.delete(firstKey);
  }
  addBotLog({ ...entry, action: 'RISK_GUARD' });
}

let tournamentScanCursor = 0;

// Hourly scan universe: top-N symbols by turnover frozen for a window. Concentrates
// scans on liquid names, lets verdict cache hit, cuts LLM spend ~10x.
// BTC/ETH always included as benchmarks; strong TG signals still break in.
const HOURLY_UNIVERSE_SIZE = 40;
const HOURLY_UNIVERSE_TTL_MS = 30 * 60 * 1000;
export let hourlyUniverse: { symbols: string[]; expiresAt: number } | null = null;

/** Top-N candidates by 24h turnover, plus BTC/ETH benchmarks when available. */
export function selectHourlyUniverseSymbols(
  candidates: string[],
  turnoverOf: (symbol: string) => number,
  size: number = HOURLY_UNIVERSE_SIZE
): string[] {
  const top = [...candidates].sort((a, b) => turnoverOf(b) - turnoverOf(a)).slice(0, size);
  for (const anchor of ['BTCUSDT', 'ETHUSDT']) {
    if (candidates.includes(anchor) && !top.includes(anchor)) top.push(anchor);
  }
  return top;
}

// Strict Institutional Top-20 Crypto Majors Whitelist (Passivbot / Freqtrade NFI Standard)
let lastMacroGuardLogTs = 0;
let lastEmptyCandidatesLogTs = 0;
let lastDcaGuardLogTs = 0;
const okxDemoUnsupportedSymbols = new Set<string>(['CLUSDT', 'UNIUSDT', 'SKHYUSDT', 'SPCXUSDT']);





// (SHADOW Alpha Lab removed: single LIVE mode, conductor decides entries)

// Autonomous Bot Trading Engine for Mode 1 (Shadow Forward-Testing)
let knowledgeBackfillDone = false;

// Meta-filter win-rate source: knowledge cases ordered newest first, cached briefly
// (the meta gate runs per candidate inside a 6 s cycle).
let metaSideCasesCache: { cases: ReturnType<typeof loadAiTradeKnowledgeCases>; at: number } | null = null;
function recentSideCasesForMeta(): ReturnType<typeof loadAiTradeKnowledgeCases> {
  const now = Date.now();
  if (!metaSideCasesCache || now - metaSideCasesCache.at > 30_000) {
    const cases = loadAiTradeKnowledgeCases();
    metaSideCasesCache = {
      cases: [...cases].sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)),
      at: now,
    };
  }
  return metaSideCasesCache.cases;
}

export async function runBotEngineCycle() {
  if (!systemState.botTradingEnabled || systemState.isKillSwitchActive) {
    return;
  }
  const lock = acquireBotCycleLock(botCycleWatchdog, Date.now(), 30_000);
  if (!lock.acquired) {
    return;
  }
  if (!knowledgeBackfillDone) {
    knowledgeBackfillDone = true;
    try {
      const existing = loadAiTradeKnowledgeCases();
      // After a stats reset on update closedTrades is empty — seed the base from the
      // archived snapshot of the previous build so lessons survive the reset.
      const history =
        (systemState.closedTrades || []).length > 0
          ? { closedTrades: systemState.closedTrades, conductorJournal: systemState.conductorJournal || [] }
          : loadLatestArchivedStatsSnapshot() || { closedTrades: [], conductorJournal: [] };
      const merged = backfillKnowledgeCasesFromHistory({
        closedTrades: history.closedTrades,
        conductorJournal: history.conductorJournal,
        existingCases: existing,
      });
      if (merged.length !== existing.length) saveAiTradeKnowledgeCases(merged);
    } catch (err) {
      console.warn('[AI knowledge] backfill failed:', err);
    }
  }
  if (lock.staleRecovered && Date.now() - lastWatchdogRecoveryLogTs > 30_000) {
    lastWatchdogRecoveryLogTs = Date.now();
    addBotLog({
      botId: 'system',
      botName: 'Watchdog Ядра',
      action: 'RISK_GUARD',
      symbol: 'ENGINE',
      message: `Авто-восстановление цикла ботов после подвисания (${Math.round(lock.staleDurationMs / 1000)}с > 30с). Торговый движок перезапущен.`,
      rttMs: systemState.pings.okx || systemState.pings.bybit,
    });
  }
  const cycleRunId = lock.runId;
  let timedOutOrFailed = false;
  const cycleStartedAt = Date.now();

  try {
    await runWithHardTimeout(async () => {
      if (botCycleWatchdog.activeRunId !== cycleRunId) return;
      void resolveConductorJournalPaper().catch(() => {});

    // 0. Keep live OKX positions & account state synchronized every <= 15s so correlation cap and duplicate guards never drift
    if (
      systemState.mode === 'LIVE' &&
      systemState.activeExchange === 'OKX' &&
      areOkxKeysConfigured() &&
      Date.now() - (systemState.okxLastSyncedAt || 0) >= 15_000
    ) {
      await Promise.race([
        syncOkxAccountState().catch(() => null),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    }

    // 1. Fetch tickers & BTC market trend once per cycle (strictly OKX-only in OKX LIVE mode)
    const [tickers, cycleBtcBook, cycleBtcKlines] = await Promise.all([
      fetchRealBybitTickers(),
      fetchRealBybitOrderbook('BTCUSDT'),
      fetchRealBybitKlines('BTCUSDT', '15', 50),
    ]);
    const priceMap: Record<string, number> = {};
    for (const t of tickers) {
      priceMap[t.symbol] = t.price;
    }

    const cycleBtcBookMetaRaw = latestOkxOrderbookMetaBySymbol['BTCUSDT'];
    const cycleBtcBookMeta = cycleBtcBookMetaRaw
      ? {
          ...cycleBtcBookMetaRaw,
          ageMs:
            cycleBtcBookMetaRaw.localTs > 0
              ? Math.max(0, Date.now() - cycleBtcBookMetaRaw.localTs)
              : Number.POSITIVE_INFINITY,
        }
      : buildMarketSnapshotMeta({
          exchange: systemState.activeExchange === 'BYBIT' ? 'BYBIT' : 'OKX',
          instId: 'BTC-USDT-SWAP',
          symbol: 'BTCUSDT',
          sourceKind: 'STALE_CACHE',
          exchangeTs: 0,
          localTs: 0,
          connectionOk: false,
          complete: false,
        });
    const cycleBtcKlineMeta = latestOkxKlinesMetaBySymbol['BTCUSDT_15'];
    const cycleBtcObCheck = validateOkxOrderbookFreshness({
      book: cycleBtcBook,
      meta: cycleBtcBookMeta,
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
    });
    const cycleBtcKlineCheck = validateOkxKlinesIntegrity({
      bars: cycleBtcKlines,
      sourceExchange: cycleBtcKlineMeta?.sourceExchange || (systemState.activeExchange === 'BYBIT' ? 'BYBIT' : 'OKX'),
      sourceKind: cycleBtcKlineMeta?.sourceKind || 'SYNTHETIC_FALLBACK',
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      intervalMs: 15 * 60_000,
    });
    const cycleMarketGate = canUseMarketDataForLiveEntry({
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      orderbookVerdict: cycleBtcObCheck,
      klinesValid: cycleBtcKlineCheck.allowed,
      klinesReason: cycleBtcKlineCheck.reason,
      tickersHealthy: tickers.length > 0,
    });
    if (systemState.activeExchange === 'OKX' && systemState.mode === 'LIVE') {
      systemState.okxMarketDataHealthy = cycleMarketGate.allowed;
    }

    const btcLiveImpulse = computeLiveBtcImpulseMetrics({
      bars15m: cycleBtcKlines,
      livePrice: priceMap['BTCUSDT'],
    });
    if (btcLiveImpulse.maxUpImpulsePct >= 0.45) {
      systemState.btcSqueezeShortPauseUntilTs = Math.max(
        systemState.btcSqueezeShortPauseUntilTs || 0,
        Date.now() + 25 * 60_000
      );
    }
    if (btcLiveImpulse.maxDownImpulsePct <= -0.45) {
      systemState.btcDumpLongPauseUntilTs = Math.max(
        systemState.btcDumpLongPauseUntilTs || 0,
        Date.now() + 25 * 60_000
      );
    }

    const cycleBtcFeatures =
      cycleBtcBook.bids.length > 0 && cycleBtcBook.asks.length > 0 && cycleBtcKlines.length > 0
        ? extractMarketFeatures({
            bids: cycleBtcBook.bids,
            asks: cycleBtcBook.asks,
            klines: cycleBtcKlines,
            sentimentScore: 0,
          })
        : {
            obi: 0,
            spreadBps: 0,
            atrPct: 1.5,
            rsi14: 50,
            emaTrendBps: 0,
            vwapDeviationPct: 0,
            momentumSignal: 0,
            vwapSignal: 0,
            sentimentSignal: 0,
          };
    const btcEmaTrendBps = cycleBtcFeatures.emaTrendBps;
    const btcVwapDevPct = cycleBtcFeatures.vwapDeviationPct;

    // 1b. Update BTC Derivatives Microstructure & 3-State Quant Regime (cached 45s)
    const [cycleBtcOi, cycleBtcTaker, cycleBtcLiq] = await Promise.all([
      fetchRealOkxOpenInterest('BTCUSDT'),
      fetchRealOkxTakerFlowCvd('BTCUSDT'),
      fetchRealOkxLiquidationOrders('BTCUSDT'),
    ]);
    const cycleBtcOfi = computeDynamicOfiAndVamp({
      prevBook: prevOkxBookBySymbol['BTCUSDT'],
      currBook: cycleBtcBook,
    });
    const cycleBtcVpin = computeVpinToxicity({
      klines: cycleBtcKlines,
      takerBuyRatio: cycleBtcTaker.takerBuyRatio,
    });
    const cycleBtcOiRegime = evaluateOiCvdRegime({
      side: btcEmaTrendBps >= 0 ? 'LONG' : 'SHORT',
      priceChangePct: btcLiveImpulse.currentCandlePct,
      oiChangePct: cycleBtcOi.oiChangePct,
      cvdDeltaPct: cycleBtcTaker.cvdDeltaPct,
      takerBuyRatio: cycleBtcTaker.takerBuyRatio,
    });
    const rawAuditAtr = cachedMarketTrendAudit?.avgAtrPct;
    const btcAtr = cycleBtcFeatures.atrPct || 1.6;
    const cycleQuantAtr =
      typeof rawAuditAtr === 'number' && rawAuditAtr > 0
        ? Number((btcAtr * 0.45 + Math.min(rawAuditAtr, 6.5) * 0.55).toFixed(2))
        : btcAtr;
    const cycleQuantRegime = classifyQuantMarketRegime({
      avgAtrPct: cycleQuantAtr,
      btcEmaTrendBps,
      avgSpreadBps: cycleBtcFeatures.spreadBps || 2.0,
      vpin: cycleBtcVpin.vpin,
      marketBreadthPct: cachedMarketTrendAudit?.marketBreadthPct ?? 50,
    });
    systemState.quantRegime = {
      state: cycleQuantRegime.regime,
      labelRu: cycleQuantRegime.labelRu,
      avgVpin: cycleBtcVpin.vpin,
    };
    systemState.microstructureSummary = {
      btcOiChangePct: cycleBtcOi.oiChangePct,
      btcTakerBuyRatio: cycleBtcTaker.takerBuyRatio,
      btcQuadrant: cycleBtcOiRegime.quadrant,
      btcOfiNormalized: cycleBtcOfi.ofiNormalized,
      btcVampBiasBps: cycleBtcOfi.vampBiasBps,
      totalLiqUsd15m: cycleBtcLiq.liqLongUsd15m + cycleBtcLiq.liqShortUsd15m,
      updatedAt: Date.now(),
    };

    // 2. Mark-to-Market Evaluation & Institutional Multi-Stage SL/TP/Trailing Triggers on open positions (DCA=OFF)
    for (let i = systemState.activePositions.length - 1; i >= 0; i--) {
      const pos = systemState.activePositions[i];
      // Real OKX close fill (positions-history closeAvgPx) captured by closeRealOkxLivePosition below.
      let okxCloseFillPrice: number | undefined;
      const livePrice = priceMap[pos.symbol];
      if (livePrice && livePrice > 0) {
        const inst = resolveInstrumentRules(pos.symbol, livePrice);
        const priceDecimals = inst.tickSize < 0.01 ? 4 : inst.tickSize < 0.1 ? 2 : 1;

        pos.currentPrice = livePrice;
        const dirSign = pos.side === 'LONG' ? 1 : -1;

        // Stage 3 P0 Safety Rule: DCA / Safety Orders (SO1/SO2) are globally locked OFF
        pos.safetyOrders = [];

        const cycleNewsCtx = computeLiveNewsContext(Date.now());
        const cycleEvent: MarketEventKey =
          systemState.currentAiConductorDecision?.primaryEvent ||
          detectActiveMarketEvents({
            btcChange24hPct: cachedMarketTrendAudit?.btcChange24hPct || 0,
            btcEmaTrendBps,
            btcVwapDevPct,
            marketBreadthPct: cachedMarketTrendAudit?.marketBreadthPct || 50,
            avgAtrPct: cachedMarketTrendAudit?.avgAtrPct || 2.5,
            maxCrowdSharePct: 50,
            isMacroBlocked: false,
            isNightSession: false,
            newsSentimentBias: cycleNewsCtx.marketNewsScore,
          }).primaryEvent;
        const cyclePolicyMode =
          systemState.currentAiConductorDecision?.allowedDirectionMode ||
          resolveDefaultDirectionModeForEvent(cycleEvent);
        const posNewsMeta = cycleNewsCtx.bySymbol[pos.symbol];
        const counterDefense = evaluateCounterTrendDefenseExit({
          symbol: pos.symbol,
          side: pos.side,
          entryPrice: pos.entryVwap,
          currentPrice: pos.currentPrice,
          openedAt: pos.openedAt || Date.now(),
          primaryEvent: cycleEvent,
          aiAllowedDirectionMode: cyclePolicyMode,
          symbolNewsScore: posNewsMeta?.score || 0,
          marketNewsScore: cycleNewsCtx.marketNewsScore,
          hasCriticalRiskNewsOnSymbol: Boolean(posNewsMeta?.hasCriticalRisk),
        });

        const diff = (pos.currentPrice - pos.entryVwap) * dirSign;
        pos.unrealizedPnl = Number((diff * pos.qty).toFixed(2));

        // 2a. R-multiple Breakeven & Trailing Stop Protection:
        // BE only from +1R (fee-safe +0.22%, rule below) — the old fixed +1.15% stage fired at ~0.9R on wide-SL bots.
        // Trail starts at +1.5R and locks 38% of peak excursion (was fixed +1.85% / 58%).
        const riskTrail = computeRiskMultipleTrailParams({
          entryPrice: pos.entryVwap,
          initialSlPrice: (pos as any).initialSlPrice,
          fallbackSlPrice: pos.slPrice,
          startR: envPositiveNumber('ZIMA_TRAIL_START_R', 1.5),
          lockFraction: envPositiveNumber('ZIMA_TRAIL_LOCK_FRACTION', 0.38),
        });
        const trailUpdate = computeTrailingStopPrice({
          side: pos.side,
          entryPrice: pos.entryVwap,
          currentPrice: pos.currentPrice,
          currentSlPrice: pos.slPrice,
          previousPeakPrice: pos.peakPrice,
          priceDecimals,
          activationPct: riskTrail.activationPct,
          feeBufferPct: 0.22,
          lockFraction: riskTrail.lockFraction,
        });
        pos.peakPrice = trailUpdate.newPeakPrice;
        pos.isBreakEven = Boolean(pos.isBreakEven || trailUpdate.isBreakEven);
        pos.isTrailing = Boolean(pos.isTrailing || trailUpdate.isTrailing);
        if (trailUpdate.updated) {
          pos.slPrice = trailUpdate.newSlPrice;
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const protRes = await updateOkxLivePositionProtection({
              symbol: pos.symbol,
              algoId: pos.exchangeAlgoId,
              slPrice: trailUpdate.newSlPrice,
              priceDecimals,
            });
            if (protRes.algoId) pos.exchangeAlgoId = protRes.algoId;
          }
        }

        // 2a2. Early breakeven at +1R: once the favorable move reaches the
        // initial stop distance, SL jumps to fee-safe BE (entry +/- 0.22%) so a
        // normal pullback exits ~flat instead of eating the full stop.
        if (!pos.isBreakEven && pos.entryVwap > 0 && pos.slPrice > 0) {
          const rAnchor = Number((pos as any).initialSlPrice) > 0 ? Number((pos as any).initialSlPrice) : pos.slPrice;
          const rDistance = Math.abs(pos.entryVwap - rAnchor);
          if (rDistance > 0 && diff >= rDistance) {
            const beTarget =
              pos.side === 'LONG' ? pos.entryVwap * 1.0022 : pos.entryVwap * 0.9978;
            const beTightens = pos.side === 'LONG' ? beTarget > pos.slPrice : beTarget < pos.slPrice;
            if (beTightens && beTarget !== pos.currentPrice) {
              const roundedBe = Number(beTarget.toFixed(priceDecimals));
              pos.slPrice = roundedBe;
              pos.isBreakEven = true;
              if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
                const protRes = await updateOkxLivePositionProtection({
                  symbol: pos.symbol,
                  algoId: pos.exchangeAlgoId,
                  slPrice: roundedBe,
                  priceDecimals,
                });
                if (protRes.algoId) pos.exchangeAlgoId = protRes.algoId;
              }
            }
          }
        }

        // 2b. Check Catastrophic Grid Stop-Loss or Trailing Stop breach
        const slHit = pos.side === 'LONG' ? pos.currentPrice <= pos.slPrice : pos.currentPrice >= pos.slPrice;
        if (slHit) {
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const closeRes = await closeRealOkxLivePosition({
              symbol: pos.symbol,
              side: pos.side,
              baseQty: pos.qty,
              algoId: pos.exchangeAlgoId,
            });
            if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
            if (!closeRes.ok) {
              addBotLog({
                botId: pos.botId || 'agent-risk-firewall',
                botName: pos.botName || 'Риск-Файрвол',
                action: 'RISK_GUARD',
                symbol: pos.symbol,
                side: pos.side,
                price: pos.currentPrice,
                message: `Ошибка закрытия ${pos.symbol} по SL/Трейлу на OKX: ${closeRes.retMsg}. Позиция сохранена в терминале до подтверждения.`,
                rttMs: systemState.pings.okx,
              });
              continue;
            }
          }
          systemState.activePositions.splice(i, 1);
          const isProfitableTrailExit = (pos.isTrailing || pos.isBreakEven) && diff > pos.entryVwap * 0.0020;
          const exitReasonCode = isProfitableTrailExit ? 'TP_HIT' : 'SL_HIT';
          const slExitType = isProfitableTrailExit
            ? pos.isTrailing
              ? 'TRAILING_STOP'
              : 'BREAKEVEN_STOP'
            : 'STOP_LOSS';
          const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, exitReasonCode, {
            exitType: slExitType,
            exchangeFillPrice: okxCloseFillPrice,
          });
          const slTag =
            tradeRecord.exitReason === 'TP_HIT'
              ? 'Трейлинг-стоп сетки (фиксация волны от пика)'
              : 'Защитный стоп сетки (за пределами уровней добора)';

          addBotLog({
            botId: pos.botId || 'agent-risk-firewall',
            botName: pos.botName || 'Риск-Файрвол',
            action: tradeRecord.exitReason,
            symbol: pos.symbol,
            side: pos.side,
            price: pos.currentPrice,
            pnl: tradeRecord.netPnlUsdt,
            message: `${slTag} сработал на $${pos.slPrice.toFixed(priceDecimals)} по ${pos.symbol}. Итог с комиссией: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT.`,
            rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          continue;
        }

        // 2c. Full-Position Trend-Grid Unload Take-Profit (+3.80%..+6.25% price = +15%..+25% ROE at 4x)
        if (pos.tpGrid && pos.tpGrid.length > 0) {
          const targetTp = pos.tpGrid[0];
          const tpHit = pos.side === 'LONG' ? pos.currentPrice >= targetTp.price : pos.currentPrice <= targetTp.price;
          if (tpHit) {
            if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
              const closeRes = await closeRealOkxLivePosition({
                symbol: pos.symbol,
                side: pos.side,
                baseQty: pos.qty,
                algoId: pos.exchangeAlgoId,
              });
              if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
              if (!closeRes.ok) {
                addBotLog({
                  botId: pos.botId || 'agent-tp-grid',
                  botName: pos.botName || 'Take-Profit Сетки',
                  action: 'RISK_GUARD',
                  symbol: pos.symbol,
                  side: pos.side,
                  price: pos.currentPrice,
                  message: `Ошибка закрытия ${pos.symbol} по TP на OKX: ${closeRes.retMsg}. Позиция сохранена в терминале.`,
                  rttMs: systemState.pings.okx,
                });
                continue;
              }
            }
            systemState.activePositions.splice(i, 1);
            const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, 'TP_HIT', {
              exitType: 'TP_TARGET',
              exchangeFillPrice: okxCloseFillPrice,
            });

            addBotLog({
              botId: pos.botId || 'agent-tp-grid',
              botName: pos.botName || 'Take-Profit Сетки',
              action: tradeRecord.exitReason,
              symbol: pos.symbol,
              side: pos.side,
              price: pos.currentPrice,
              pnl: tradeRecord.netPnlUsdt,
              message: `Фиксация Take-Profit ($${targetTp.price.toFixed(priceDecimals)}, DCA=OFF) по ${pos.symbol}! Чистый профит ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT.`,
              rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }
        }

        // 2d. Trend-Grid Time-Decayed ROI + Live RSI/OBI Exhaustion Profit-Lock (`EXIT_SIGNAL`)
        let liveExitFeatures: { obi: number; rsi14: number; momentumSignal: number } | undefined;
        if (pos.entryVwap > 0 && diff / pos.entryVwap >= 0.0155) {
          const [exitBook, exitKlines] = await Promise.all([
            fetchRealBybitOrderbook(pos.symbol).catch(() => ({ bids: [], asks: [] } as any)),
            fetchRealBybitKlines(pos.symbol, '15', 30).catch(() => []),
          ]);
          if (exitBook.bids?.length > 0 && exitBook.asks?.length > 0 && exitKlines.length >= 15) {
            const ef = extractMarketFeatures({
              bids: exitBook.bids,
              asks: exitBook.asks,
              klines: exitKlines,
              sentimentScore: 0,
            });
            liveExitFeatures = {
              obi: ef.obi,
              rsi14: ef.rsi14,
              momentumSignal: ef.momentumSignal,
            };
          }
        }

        const ftExitCheck = evaluateFreqtradeShouldExit({
          side: pos.side,
          entryPrice: pos.entryVwap,
          currentPrice: pos.currentPrice,
          slPrice: pos.slPrice,
          isTrailing: pos.isTrailing,
          isBreakEven: pos.isBreakEven,
          openedAt: pos.openedAt || Date.now(),
          liveFeatures: liveExitFeatures,
          minExitSignalNetProfitRatio: 0.0145,
          rsiExitThresholdLong: 73,
          rsiExitThresholdShort: 27,
          roiTable: {
            0: 0.032,
            180: 0.026,
            360: 0.021,
            720: 0.016,
            1080: 0.012,
          },
        });

        if (ftExitCheck.shouldExit && (ftExitCheck.exitType === 'ROI' || ftExitCheck.exitType === 'EXIT_SIGNAL')) {
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const closeRes = await closeRealOkxLivePosition({
              symbol: pos.symbol,
              side: pos.side,
              baseQty: pos.qty,
              algoId: pos.exchangeAlgoId,
            });
            if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
            if (!closeRes.ok) {
              addBotLog({
                botId: pos.botId || 'agent-tp-grid',
                botName: pos.botName || 'Take-Profit Сетки',
                action: 'RISK_GUARD',
                symbol: pos.symbol,
                side: pos.side,
                price: pos.currentPrice,
                message: `Ошибка закрытия ${pos.symbol} по ${ftExitCheck.exitType} на OKX: ${closeRes.retMsg}. Позиция сохранена в терминале.`,
                rttMs: systemState.pings.okx,
              });
              continue;
            }
          }
          systemState.activePositions.splice(i, 1);
          const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, 'TP_HIT', {
            exitType: 'ROI_EXIT',
            exchangeFillPrice: okxCloseFillPrice,
          });

          addBotLog({
            botId: pos.botId || 'agent-tp-grid',
            botName: pos.botName || 'Take-Profit Сетки',
            action: tradeRecord.exitReason,
            symbol: pos.symbol,
            side: pos.side,
            price: pos.currentPrice,
            pnl: tradeRecord.netPnlUsdt,
            message: `Фиксация волны сетки [${ftExitCheck.exitReasonTag}] по ${pos.symbol} (удержание ${ftExitCheck.holdDurationMinutes}м, цена $${pos.currentPrice.toFixed(priceDecimals)}): чистый PnL ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT!`,
            rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          continue;
        }

        // 2e. Fresh Direct Signal-Channel Reversal Exit:
        // Only rotate out if a genuinely NEW opposing signal from a dedicated signal channel (never news feeds like @WatcherGuru)
        // arrives AFTER the position opened, specifically on the exact same symbol, after >= 60m hold.
        const posOpenedAt = Number(pos.openedAt || 0);
        const latestTgForPos = systemState.parsedNewsFeed.find(
          (f) =>
            f.dataSource === 'LIVE_TELEGRAM_WEB' &&
            f.symbol === pos.symbol &&
            Number(f.timestamp || 0) > posOpenedAt + 60_000 &&
            !isNewsOnlySource(f) &&
            !f?.isNewsOnly &&
            Math.abs(Number(f.sentimentScore) || 0) >= 0.78
        );
        const posDir = pos.side === 'LONG' ? 1 : -1;
        const liveTgSent = Number(latestTgForPos?.sentimentScore || 0);
        const isCounterTgSignal =
          Boolean(latestTgForPos) &&
          ftExitCheck.holdDurationMinutes >= 60 &&
          liveTgSent * posDir <= -0.78;

        if (isCounterTgSignal) {
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const closeRes = await closeRealOkxLivePosition({
              symbol: pos.symbol,
              side: pos.side,
              baseQty: pos.qty,
              algoId: pos.exchangeAlgoId,
            });
            if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
            if (!closeRes.ok) {
              addBotLog({
                botId: 'agent-tg-crypto-alpha',
                botName: 'Alpha-Signal · Индекс Каналов',
                action: 'RISK_GUARD',
                symbol: pos.symbol,
                side: pos.side,
                price: pos.currentPrice,
                message: `Ошибка закрытия ${pos.symbol} по встречному сигналу на OKX: ${closeRes.retMsg}. Позиция сохранена в терминале.`,
                rttMs: systemState.pings.okx,
              });
              continue;
            }
          }
          systemState.activePositions.splice(i, 1);
          const estNetReversal = diff * pos.qty - (pos.entryVwap + pos.currentPrice) * pos.qty * 0.0005;
          const exitCode = estNetReversal > 0 ? 'TP_HIT' : 'SL_HIT';
          const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, exitCode, {
            exitType: 'SIGNAL_EXIT',
            exchangeFillPrice: okxCloseFillPrice,
          });
          addBotLog({
            botId: 'agent-tg-crypto-alpha',
            botName: 'Alpha-Signal · Индекс Каналов',
            action: tradeRecord.exitReason,
            symbol: pos.symbol,
            side: pos.side,
            price: pos.currentPrice,
            pnl: tradeRecord.netPnlUsdt,
            message: `Ротация позиции по свежему встречному сигналу канала (${latestTgForPos?.sourceHandle || '@ne_investor'}): закрыт ${pos.side} ${pos.symbol} (${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT).`,
            rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          continue;
        }

        // 2f. Stale Position Time-Stop Rotation (unlocks slots stuck 14h+ in flat chop or 20h+ counter-event)
        const staleExitCheck = evaluateStalePositionExit({
          symbol: pos.symbol,
          side: pos.side,
          entryPrice: pos.entryVwap,
          currentPrice: pos.currentPrice,
          openedAt: pos.openedAt || Date.now(),
          primaryEvent: systemState.currentAiConductorDecision?.primaryEvent,
        });
        if (staleExitCheck.shouldExit) {
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const closeRes = await closeRealOkxLivePosition({
              symbol: pos.symbol,
              side: pos.side,
              baseQty: pos.qty,
              algoId: pos.exchangeAlgoId,
            });
            if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
            if (!closeRes.ok) {
              addBotLog({
                botId: pos.botId || 'agent-tp-grid',
                botName: pos.botName || 'Ротация капитала',
                action: 'RISK_GUARD',
                symbol: pos.symbol,
                side: pos.side,
                price: pos.currentPrice,
                message: `Ошибка ротации застоя ${pos.symbol} на OKX: ${closeRes.retMsg}. Позиция сохранена в терминале.`,
                rttMs: systemState.pings.okx,
              });
              continue;
            }
          }
          systemState.activePositions.splice(i, 1);
          const estNetStale = diff * pos.qty - (pos.entryVwap + pos.currentPrice) * pos.qty * 0.0005;
          const exitCode = estNetStale > 0 ? 'TP_HIT' : 'SL_HIT';
          const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, exitCode, {
            exitType: 'ROTATION_EXIT',
            exchangeFillPrice: okxCloseFillPrice,
          });
          addBotLog({
            botId: pos.botId || 'agent-tp-grid',
            botName: pos.botName || 'Ротация капитала',
            action: tradeRecord.exitReason,
            symbol: pos.symbol,
            side: pos.side,
            price: pos.currentPrice,
            pnl: tradeRecord.netPnlUsdt,
            message: `${staleExitCheck.reason} Итог: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT.`,
            rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          continue;
        }

        // 2g. Counter-Trend AI Policy & News Defense Exit (unloads soft/breakeven counter-trend trades after >=20m instead of letting flush deepen)
        if (counterDefense.shouldExit) {
          if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
            const closeRes = await closeRealOkxLivePosition({
              symbol: pos.symbol,
              side: pos.side,
              baseQty: pos.qty,
              algoId: pos.exchangeAlgoId,
            });
            if (closeRes.ok && closeRes.fillPrice) okxCloseFillPrice = closeRes.fillPrice;
            if (!closeRes.ok) {
              addBotLog({
                botId: pos.botId || 'ai-conductor',
                botName: 'Защита Режим+Новости',
                action: 'RISK_GUARD',
                symbol: pos.symbol,
                side: pos.side,
                price: pos.currentPrice,
                message: `Ошибка разгрузки ${pos.symbol} по политике ИИ/новостей на OKX: ${closeRes.retMsg}.`,
                rttMs: systemState.pings.okx,
              });
              continue;
            }
          }
          systemState.activePositions.splice(i, 1);
          const estNetDefense = diff * pos.qty - (pos.entryVwap + pos.currentPrice) * pos.qty * 0.0005;
          const exitCode = estNetDefense > 0 ? 'TP_HIT' : 'SL_HIT';
          const tradeRecord = recordClosedPosition(pos, okxCloseFillPrice ?? pos.currentPrice, exitCode, {
            exitType: 'POLICY_EXIT',
            exchangeFillPrice: okxCloseFillPrice,
          });
          addBotLog({
            botId: pos.botId || 'ai-conductor',
            botName: 'Защита Режим+Новости',
            action: tradeRecord.exitReason,
            symbol: pos.symbol,
            side: pos.side,
            price: pos.currentPrice,
            pnl: tradeRecord.netPnlUsdt,
            message: `${counterDefense.reason} Итог: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT.`,
            rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          continue;
        }
      }
    }

    // 3. Process Pending Limit Orders against real Bybit L2 price & top-of-book volume
    for (let i = systemState.limitOrdersQueue.length - 1; i >= 0; i--) {
      const ord = systemState.limitOrdersQueue[i];
      const livePrice = priceMap[ord.symbol];
      if (!livePrice || livePrice <= 0) continue;

      const isPriceCrossed =
        ord.side === 'BUY' ? livePrice <= ord.limitPrice : livePrice >= ord.limitPrice;
      const isPriceTouching =
        Math.abs(livePrice - ord.limitPrice) / Math.max(1e-6, ord.limitPrice) <= 0.0025;

      if (isPriceCrossed) {
        ord.volumeSincePlacement = ord.queueAheadQty;
      } else if (isPriceTouching) {
        const book = await fetchRealBybitOrderbook(ord.symbol);
        const topVol =
          ord.side === 'BUY'
            ? book.bids.slice(0, 3).reduce((s, b) => s + b.qty, 0)
            : book.asks.slice(0, 3).reduce((s, a) => s + a.qty, 0);
        ord.volumeSincePlacement = Number((ord.volumeSincePlacement + Math.max(0.1, topVol * 0.25)).toFixed(3));
      }

      if (ord.volumeSincePlacement >= ord.queueAheadQty) {
        systemState.limitOrdersQueue.splice(i, 1);
        const fillSide: 'LONG' | 'SHORT' = ord.side === 'BUY' ? 'LONG' : 'SHORT';
        const fillInst = resolveInstrumentRules(ord.symbol, livePrice);
        const fillPriceDec = fillInst.tickSize < 0.01 ? 4 : fillInst.tickSize < 0.1 ? 2 : 1;
        const fillRisk = computeEffectiveGridRiskStopPct(1.5, false);
        const fillSlDist = ord.limitPrice * (fillRisk.effectiveWorstCaseStopPct / 100);
        const fillSlPrice = Number((fillSide === 'LONG' ? ord.limitPrice - fillSlDist : ord.limitPrice + fillSlDist).toFixed(fillPriceDec));
        const fillTpPrice = Number((fillSide === 'LONG' ? ord.limitPrice * (1 + fillRisk.tpTargetPct / 100) : ord.limitPrice * (1 - fillRisk.tpTargetPct / 100)).toFixed(fillPriceDec));
        const newPos = {
          id: `pos-${ord.symbol.toLowerCase()}-${Date.now().toString().slice(-4)}`,
          symbol: ord.symbol,
          side: fillSide,
          qty: ord.qty,
          entryVwap: ord.limitPrice,
          currentPrice: livePrice,
          peakPrice: livePrice,
          unrealizedPnl: 0.0,
          leverage: 4,
          marginType: 'ISOLATED',
          mode: 'LIVE',
          slPrice: fillSlPrice,
          initialSlPrice: fillSlPrice,
          tpGrid: [{ price: fillTpPrice, qty: ord.qty }],
          fundingPaid: 0.0,
          openedAt: Date.now(),
          botId: 'agent-onnx-ppo-v2',
          botName: 'Delta-L2 · Стакан и Объемы (Лимитный)',
        };
        systemState.activePositions.unshift(newPos);
        addBotLog({
          botId: 'agent-onnx-ppo-v2',
          botName: 'Delta-L2 · Стакан и Объемы',
          action: 'LIMIT_FILL',
          symbol: ord.symbol,
          side: (ord.side === 'BUY' ? 'LONG' : 'SHORT') as 'LONG' | 'SHORT',
          price: ord.limitPrice,
          message: `Лимитный ордер ${ord.side} ${ord.symbol} исполнен в стакане L2 (объем ${ord.qty} по $${ord.limitPrice}, рыночная цена $${livePrice}).`,
          rttMs: systemState.pings.bybit,
        });
        savePersistedState();
      }
    }

    // 4. Autonomous Freqtrade IStrategy + Pairlist Pipeline + ProtectionManager Scanner
    const cycleDdCtrl = computeSystemRealTimeDrawdownState();
    if (cycleDdCtrl.shouldTriggerKillSwitch) {
      syncDrawdownAndAutoRecovery();
      return;
    }

    const effectiveCap = Math.max(1, systemState.capitalUsdt + systemState.totalRealizedPnlUsdt);
    const sessionRisk = getMskSessionRiskProfile({
      nowTs: Date.now(),
      nightModeEnabled: systemState.nightModeEnabled !== false,
      baseMaxSpreadBps: 8.0,
    });
    // Up to 10 concurrent positions on normal balances (1 on micro-balances <= $30 USDT);
    // the night session still applies the tighter session cap from getMskSessionRiskProfile.
    const baseMaxAllowedOpen = resolveBaseMaxOpenSlots(effectiveCap);
    const nightAdjustedCap =
      sessionRisk.maxConcurrentPositionsCap !== null
        ? Math.min(BASE_MAX_OPEN_SLOTS, sessionRisk.maxConcurrentPositionsCap)
        : baseMaxAllowedOpen;
    const maxAllowedOpenPositions =
      cycleDdCtrl.maxOpenPositionsCap !== null
        ? Math.min(baseMaxAllowedOpen, nightAdjustedCap, cycleDdCtrl.maxOpenPositionsCap)
        : Math.min(baseMaxAllowedOpen, nightAdjustedCap);
    const mergedPositions = mergeTerminalAndOkxPositionsSummary({
      activePositions: systemState.activePositions,
      okxCachedOpenPositions: systemState.okxCachedOpenPositions || [],
      includeOkxExchange: systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX',
    });

    if (true) { // scan + journal monitoring runs even when slots are full; real entries are blocked at execution below
      if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX') {
        if (systemState.runtimePhase !== 'READY') {
          if (Date.now() - lastMacroGuardLogTs > 2 * 60 * 1000) {
            lastMacroGuardLogTs = Date.now();
            addBotLog({
              botId: 'system',
              botName: 'Startup Reconciliation',
              action: 'RISK_GUARD',
              symbol: 'GATE',
              message: `Новые входы заблокированы: контур в фазе ${systemState.runtimePhase} (ожидается READY).`,
              rttMs: systemState.pings.okx,
            });
          }
          return;
        }
        if ((systemState.unverifiedProtectionSymbols || []).length > 0) {
          if (Date.now() - lastMacroGuardLogTs > 2 * 60 * 1000) {
            lastMacroGuardLogTs = Date.now();
            addBotLog({
              botId: 'system',
              botName: 'Protection Safety',
              action: 'RISK_GUARD',
              symbol: systemState.unverifiedProtectionSymbols[0],
              message: `Новые входы остановлены: не подтверждён защитный SL на бирже для ${systemState.unverifiedProtectionSymbols.join(', ')}.`,
              rttMs: systemState.pings.okx,
            });
          }
          return;
        }
        if (!cycleMarketGate.allowed) {
          if (Date.now() - lastMacroGuardLogTs > 2 * 60 * 1000) {
            lastMacroGuardLogTs = Date.now();
            addBotLog({
              botId: 'system',
              botName: 'OKX Market Data Gate',
              action: 'RISK_GUARD',
              symbol: 'BTCUSDT',
              message: `Новые входы в OKX LIVE заблокированы: ${cycleMarketGate.reason}`,
              rttMs: systemState.pings.okx,
            });
          }
          return;
        }
      }

      // Macro News Blackout Window Guard (FOMC / CPI / NFP / Live Macro Shock)
      const macroHeadline = getRecentMacroHeadlineFromFeed();
      const macroWindow = evaluateMacroNewsWindow({
        nowTs: Date.now(),
        macroGuardEnabled: systemState.macroGuardEnabled !== false,
        recentMacroHeadlineTs: macroHeadline.ts,
        recentMacroHeadlineTitle: macroHeadline.title,
      });
      if (macroWindow.isBlocked) {
        if (Date.now() - lastMacroGuardLogTs > 5 * 60 * 1000) {
          lastMacroGuardLogTs = Date.now();
          addBotLog({
            botId: 'system',
            botName: 'Макро-Фильтр',
            action: 'RISK_GUARD',
            symbol: 'MACRO',
            message: `Пауза новых входов (${macroWindow.activeWindowLabel}). Открытые сделки продолжают сопровождаться.`,
            rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
        }
        return;
      }

      const activeBots = systemState.agents.filter(
        (a) =>
          a.isEnabled !== false &&
          a.mode !== 'SHADOW' &&
          (a.mode === 'LIVE' || a.mode === 'QUARANTINE') &&
          systemState.activePositions.filter((p) => p.botId === a.agentId).length < (effectiveCap <= 50 ? 1 : a.maxConcurrentPositions || 2)
      );

      if (activeBots.length > 0) {
        const isTradingSignalFeedItem = (f: any) =>
          !isNewsOnlySource(f) &&
          !f?.isNewsOnly &&
          (Boolean(f?.extractedSetup) || String(f?.sourceHandle || '').trim().toLowerCase() === '@ne_investor');

        const goldAllowed = systemState.goldTradingEnabled !== false;
        const maxBotSpreadBps = Math.max(...activeBots.map((b) => b.brain?.maxSpreadBps || 10.0));
        const effectiveGlobalSession = getMskSessionRiskProfile({
          nowTs: Date.now(),
          nightModeEnabled: systemState.nightModeEnabled !== false,
          baseMaxSpreadBps: Math.min(8.0, maxBotSpreadBps),
        });

        // Collect per-bot symbol eligibility and build a single unified market universe for the cycle
        const botAllowedSetMap = new Map<string, Set<string>>();
        const unionBaseSymbols = new Set<string>();

        for (const bot of activeBots) {
          if (!bot.brain) {
            bot.brain = createDefaultBotBrain(bot.engineType, bot.agentId);
          }
          const rawAllowed = Array.isArray(bot.allowedSymbols)
            ? bot.allowedSymbols.filter(
                (s: string) => INSTITUTIONAL_WHITELIST_SET.has(s) && (goldAllowed || s !== 'XAUUSDT')
              )
            : [];
          const baseAllowedSymbols: string[] =
            rawAllowed.length > 0
              ? rawAllowed
              : INSTITUTIONAL_CRYPTO_WHITELIST.filter((s) => goldAllowed || s !== 'XAUUSDT');
          const botDynScan =
            bot.dynamicScreenerScan !== false ||
            (Array.isArray(bot.allowedSymbols) &&
              (bot.allowedSymbols.includes('ALL') || bot.allowedSymbols.includes('DYNAMIC_TRENDS')));
          const botUniverseRes = resolveDynamicCryptoUniverse({
            baseAllowedSymbols,
            coreWhitelist: INSTITUTIONAL_CRYPTO_WHITELIST,
            screenerSymbols: systemState.screenerSymbols,
            goldAllowed,
            isDynamicScanEnabled: botDynScan,
            maxDynamicExtras: botDynScan ? 30 : 0,
            minTurnoverUsdt: 30_000_000,
            maxSpreadBps: 5.0,
          });
          botAllowedSetMap.set(bot.agentId, new Set(botUniverseRes.universe));
          for (const sym of botUniverseRes.universe) unionBaseSymbols.add(sym);
        }

        const rawUniverse = Array.from(unionBaseSymbols);
        const dynamicMaxVolPct = resolveDynamicVolatilityLimitPct({
          currentMarketRegime: systemState.currentMarketRegime,
          isNightSession: sessionRisk.isNightSession,
        });
        const rankedPairlist = applyFreqtradePairlistPipeline({
          candidates: rawUniverse,
          screenerMeta: systemState.screenerSymbols,
          closedTrades: systemState.closedTrades,
          maxSpreadBps: effectiveGlobalSession.maxSpreadBpsLimit,
          minVolatilityPct: 0.35,
          maxVolatilityPct: dynamicMaxVolPct,
        });

        const nowCycleTs = Date.now();
        const orphanedSet = new Set(
          (systemState.orphanedSymbols || [])
            .map((x) => String(x ?? '').trim().toUpperCase())
            .filter(Boolean)
        );
        const hasLiveOkxCatalog =
          systemState.activeExchange === 'OKX' &&
          okxInstrumentRegistry.lastRefreshOk &&
          Object.keys(okxSwapInstrumentsCache).length > 30;
        const availableCandidates = rankedPairlist.filter((s) => {
          if (typeof s !== 'string' || !s) return false;
          if (!isEligibleDynamicCryptoSymbol(s, goldAllowed)) return false;
          if (!unionBaseSymbols.has(s) || mergedPositions.openSymbolsSet.has(s)) return false;
          if (orphanedSet.has(s.toUpperCase())) return false;
          if (systemState.activeExchange === 'OKX' && okxDemoUnsupportedSymbols.has(s)) return false;
          if (hasLiveOkxCatalog && !okxSwapInstrumentsCache[s]) return false;
          if (!evaluateSymbolCooldownGuard(symbolCooldowns, s, nowCycleTs).allowed) return false;
          const lowProfitCheck = evaluateLowProfitPairsProtection({
            symbol: s,
            closedTrades: systemState.closedTrades,
            nowTs: nowCycleTs,
            lookbackMinutes: 360,
            stopDurationMinutes: 90,
          });
          return lowProfitCheck.allowed;
        });

        if (availableCandidates.length === 0) {
          if (Date.now() - lastEmptyCandidatesLogTs > 5 * 60 * 1000) {
            lastEmptyCandidatesLogTs = Date.now();
            addBotLog({
              botId: activeBots[0].agentId,
              botName: activeBots[0].name,
              action: 'RISK_GUARD',
              symbol: 'SCAN',
              message: `Сканер не нашел свободных пар (порог волатильности ≤ ${dynamicMaxVolPct.toFixed(1)}%, спред ≤ ${effectiveGlobalSession.maxSpreadBpsLimit.toFixed(1)} bps, прошли фильтр: ${rankedPairlist.length}).`,
              rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
          }
          return;
        }

        // Hourly universe snapshot: freeze top-N by turnover for the window (BTC/ETH
        // always in). Batch scans walk only this pool; strong TG signals still break in below.
        if (!hourlyUniverse || nowCycleTs >= hourlyUniverse.expiresAt) {
          const turnoverOf = (s: string) =>
            Number(systemState.screenerSymbols.find((m: any) => m.symbol === s)?.turnover24h) || 0;
          const top = selectHourlyUniverseSymbols(availableCandidates, turnoverOf);
          hourlyUniverse = { symbols: top, expiresAt: nowCycleTs + HOURLY_UNIVERSE_TTL_MS };
        }
        const scanUniverse = availableCandidates.filter((s) => hourlyUniverse!.symbols.includes(s));
        const batchPool = scanUniverse.length >= 3 ? scanUniverse : availableCandidates;
        // Keep only instruments verified in the live OKX SWAP catalog — symbols
        // the screener knows but the exchange lacks (e.g. HYPE spot-only) waste
        // cycles and die at set-leverage with 51001. Fail-open if catalog stale.
        // Refresh the catalog here: entries age out (1h) and the only other
        // refresh triggers live in position/order paths, so with no open
        // positions the registry went stale and the filter dropped everything.
        if ((systemState.activeExchange || 'OKX') === 'OKX') {
          await refreshOkxSwapInstrumentsCache(false).catch(() => {});
        }
        const filteredBatchPool =
          (systemState.activeExchange || 'OKX') === 'OKX' && okxInstrumentRegistry.lastRefreshOk
            ? batchPool.filter(
                (s) =>
                  resolveInstrumentForOrder({
                    state: okxInstrumentRegistry,
                    symbol: s,
                    mode: 'LIVE',
                    activeExchange: 'OKX',
                  }).ok
              )
            : batchPool;
        // Fail-open: an empty filtered pool must never feed undefined into the batch.
        const tradableBatchPool = filteredBatchPool.length > 0 ? filteredBatchPool : batchPool;

        // Single-scan market batch shared across all active strategies: 15 symbols per
        // cycle; the cursor below advances 5 per cycle, so the whole 40-symbol universe
        // is covered within ~50 s while exchange calls per cycle stay unchanged.
        const BATCH_SCAN_SIZE = 15;
        const batchSet = new Set<string>();
        const tgSignalSymbols = systemState.parsedNewsFeed
          .filter(
            (f) =>
              f.dataSource === 'LIVE_TELEGRAM_WEB' &&
              isTradingSignalFeedItem(f) &&
              computeFeedItemFreshnessWeight(Number(f.timestamp) || 0, nowCycleTs) > 0 &&
              Math.abs(Number(f.sentimentScore) || 0) >= 0.58
          )
          .map((f) => String(f.symbol || ''))
          .filter((s) => availableCandidates.includes(s) && tradableBatchPool.includes(s));

        for (const tgSym of tgSignalSymbols) {
          if (batchSet.size < 3) batchSet.add(tgSym);
        }
        if (batchSet.size < BATCH_SCAN_SIZE && tradableBatchPool.length > 0) {
          batchSet.add(tradableBatchPool[0]);
        }
        for (let i = 0; i < tradableBatchPool.length && batchSet.size < BATCH_SCAN_SIZE; i++) {
          batchSet.add(tradableBatchPool[(tournamentScanCursor + i) % tradableBatchPool.length]);
        }
        tournamentScanCursor = (tournamentScanCursor + 5) % Math.max(1, tradableBatchPool.length);
        const batchSymbols = Array.from(batchSet);

        const btcMeta = systemState.screenerSymbols.find((s) => s.symbol === 'BTCUSDT');
        const btcChange24h = btcMeta?.priceChangePct || 0;

        // Fetch orderbook & 15m klines ONCE per symbol, then score across all eligible activeBots
        const scannedBatch = await Promise.all(
          batchSymbols.map(async (sym) => {
            const [cBook, cKlines] = await Promise.all([
              fetchRealBybitOrderbook(sym),
              fetchRealBybitKlines(sym, '15', 50),
            ]);
            const cBestBid = cBook.bids[0]?.price || priceMap[sym] || 100;
            const cBestAsk = cBook.asks[0]?.price || priceMap[sym] || 100;

            const cBookMetaRaw = latestOkxOrderbookMetaBySymbol[sym];
            const cBookMeta = cBookMetaRaw
              ? {
                  ...cBookMetaRaw,
                  ageMs:
                    cBookMetaRaw.localTs > 0
                      ? Math.max(0, Date.now() - cBookMetaRaw.localTs)
                      : Number.POSITIVE_INFINITY,
                }
              : buildMarketSnapshotMeta({
                  exchange: systemState.activeExchange === 'BYBIT' ? 'BYBIT' : 'OKX',
                  instId: toOkxSwapInstId(sym),
                  symbol: sym,
                  sourceKind: 'STALE_CACHE',
                  exchangeTs: 0,
                  localTs: 0,
                  connectionOk: false,
                  complete: false,
                });
            const cKlineMeta = latestOkxKlinesMetaBySymbol[`${sym}_15`];
            const cObCheck = validateOkxOrderbookFreshness({
              book: cBook,
              meta: cBookMeta,
              mode: systemState.mode,
              activeExchange: systemState.activeExchange,
            });
            const cKlineCheck = validateOkxKlinesIntegrity({
              bars: cKlines,
              sourceExchange: cKlineMeta?.sourceExchange || (systemState.activeExchange === 'BYBIT' ? 'BYBIT' : 'OKX'),
              sourceKind: cKlineMeta?.sourceKind || 'SYNTHETIC_FALLBACK',
              mode: systemState.mode,
              activeExchange: systemState.activeExchange,
              intervalMs: 15 * 60_000,
            });
            const cMarketGate = canUseMarketDataForLiveEntry({
              mode: systemState.mode,
              activeExchange: systemState.activeExchange,
              orderbookVerdict: cObCheck,
              klinesValid: cKlineCheck.allowed,
              klinesReason: cKlineCheck.reason,
              tickersHealthy: tickers.length > 0 && cBook.bids.length > 0 && cBook.asks.length > 0,
            });

            const exactSymbolFeed = systemState.parsedNewsFeed.filter(
              (item) =>
                item.symbol === sym &&
                isTradingSignalFeedItem(item) &&
                computeFeedItemFreshnessWeight(Number(item.timestamp) || 0, nowCycleTs) > 0
            );
            const recentSymbolFeed =
              exactSymbolFeed.length > 0
                ? exactSymbolFeed
                : systemState.parsedNewsFeed.filter(
                    (item) =>
                      item.symbol === 'BTCUSDT' &&
                      isTradingSignalFeedItem(item) &&
                      computeFeedItemFreshnessWeight(Number(item.timestamp) || 0, nowCycleTs) > 0
                  );

            let feedBias = 0;
            if (recentSymbolFeed.length > 0) {
              let weightedScoreSum = 0;
              let weightSum = 0;
              for (const n of recentSymbolFeed.slice(0, 4)) {
                const freshness = computeFeedItemFreshnessWeight(Number(n.timestamp) || 0, nowCycleTs);
                const w = (Number(n.impactWeight) ?? 0.85) * freshness;
                weightedScoreSum += (Number(n.sentimentScore) || 0) * w;
                weightSum += w;
              }
              feedBias = weightSum > 0 ? weightedScoreSum / weightSum : 0;
            }

            const symMeta = systemState.screenerSymbols.find((s) => s.symbol === sym);
            const symChange24h = symMeta?.priceChangePct || 0;
            const relStrengthScore = Math.tanh((symChange24h - btcChange24h * 0.5) / 4.5);
            const hasDirectTgSignal = exactSymbolFeed.some((f) => f.dataSource === 'LIVE_TELEGRAM_WEB');
            const rawSentiment = hasDirectTgSignal
              ? Math.max(-1, Math.min(1, feedBias * 0.8 + relStrengthScore * 0.2))
              : recentSymbolFeed.length > 0
              ? Math.max(-1, Math.min(1, relStrengthScore * 0.55 + feedBias * 0.45))
              : Math.max(-1, Math.min(1, relStrengthScore * 0.65));

            const usedBars = cKlineCheck.closedBars.length >= 15 ? cKlineCheck.closedBars : cKlines;
            const cFeatures =
              cBook.bids.length > 0 && cBook.asks.length > 0 && usedBars.length > 0
                ? extractMarketFeatures({
                    bids: cBook.bids,
                    asks: cBook.asks,
                    klines: usedBars,
                    sentimentScore: rawSentiment,
                  })
                : {
                    obi: 0,
                    spreadBps: 999,
                    atrPct: 1.5,
                    rsi14: 50,
                    emaTrendBps: 0,
                    vwapDeviationPct: 0,
                    momentumSignal: 0,
                    vwapSignal: 0,
                    sentimentSignal: 0,
                  };
            return {
              symbol: sym,
              book: cBook,
              klines: usedBars,
              bestBid: cBestBid,
              bestAsk: cBestAsk,
              features: cFeatures,
              marketGate: cMarketGate,
            };
          })
        );

        // Single Unified Pre-Trade Policy Context (Rules + Settings + News + Live BTC 15m + AI Conductor Policy)
        const entryNewsCtx = computeLiveNewsContext(nowCycleTs);
        const activePrimaryEvent: MarketEventKey =
          systemState.currentAiConductorDecision?.primaryEvent ||
          detectActiveMarketEvents({
            btcChange24hPct: btcChange24h,
            btcEmaTrendBps,
            btcVwapDevPct,
            marketBreadthPct: cachedMarketTrendAudit?.marketBreadthPct || 50,
            avgAtrPct: cachedMarketTrendAudit?.avgAtrPct || 2.5,
            maxCrowdSharePct: 50,
            isMacroBlocked: macroWindow.isBlocked,
            isNightSession: sessionRisk.isNightSession,
            newsSentimentBias: entryNewsCtx.marketNewsScore,
          }).primaryEvent;
        const activePolicyMode =
          systemState.currentAiConductorDecision?.allowedDirectionMode ||
          resolveDefaultDirectionModeForEvent(activePrimaryEvent);
        setLastSyncedMarketEvent({
          primaryEvent: activePrimaryEvent,
          allowedDirectionMode: activePolicyMode,
          updatedAt: nowCycleTs,
        });
        const aiBlockedSymbols = systemState.currentAiConductorDecision?.blockedSymbols || [];

        type CandidateTuple = {
          bot: (typeof activeBots)[number];
          symbol: string;
          book: (typeof scannedBatch)[number]['book'];
          klines: (typeof scannedBatch)[number]['klines'];
          bestBid: number;
          bestAsk: number;
          features: (typeof scannedBatch)[number]['features'];
          evalResult: ReturnType<typeof evaluateBotSignal>;
        };

        const openBotCounts = new Map<string, number>();
        for (const p of systemState.activePositions) {
          if (p.botId) openBotCounts.set(p.botId, (openBotCounts.get(p.botId) || 0) + 1);
        }

        const evaluatedBatch: CandidateTuple[] = [];
        for (const scanned of scannedBatch) {
          for (const bot of activeBots) {
            const allowedForBot = botAllowedSetMap.get(bot.agentId);
            if (allowedForBot && !allowedForBot.has(scanned.symbol)) continue;
            const rawEval = evaluateBotSignal(bot.brain!, scanned.features, {
              marketRegime: systemState.currentMarketRegime,
              primaryEvent: activePrimaryEvent,
              strategyId: bot.agentId,
            });
            const evalResult = scanned.marketGate.allowed
              ? rawEval
              : {
                  ...rawEval,
                  action: 'SKIP' as const,
                  reasonSummary: `OKX Market Data Gate: ${scanned.marketGate.reason}`,
                };
            evaluatedBatch.push({
              bot,
              symbol: scanned.symbol,
              book: scanned.book,
              klines: scanned.klines,
              bestBid: scanned.bestBid,
              bestAsk: scanned.bestAsk,
              features: scanned.features,
              evalResult,
            });
          }
        }

        if (evaluatedBatch.length === 0) {
          return;
        }

        const checkCandidatePolicy = (cand: CandidateTuple) => {
          if (cand.evalResult.action === 'SKIP') return { allowed: false };
          const symNews = entryNewsCtx.bySymbol[cand.symbol];
          return evaluateUnifiedTradePolicy({
            symbol: cand.symbol,
            side: cand.evalResult.action,
            strategyId: cand.bot.agentId,
            strategyName: cand.bot.name,
            directionBias: cand.bot.directionBias,
            primaryEvent: activePrimaryEvent,
            aiAllowedDirectionMode: activePolicyMode,
            aiBlockedSymbols,
            btcEmaTrendBps,
            btcVwapDevPct,
            macroBlocked: macroWindow.isBlocked,
            goldAllowed,
            symbolNewsScore: symNews?.score || 0,
            marketNewsScore: entryNewsCtx.marketNewsScore,
            hasCriticalRiskNewsOnSymbol: Boolean(symNews?.hasCriticalRisk),
            criticalRiskTag: symNews?.criticalTag,
          });
        };

        // Rank across all (bot, symbol) pairs: policy-compatible actionable setups first, highest conviction + idle-bot tie-breaker
        evaluatedBatch.sort((a, b) => {
          const aCompat = checkCandidatePolicy(a).allowed ? 1 : 0;
          const bCompat = checkCandidatePolicy(b).allowed ? 1 : 0;
          if (aCompat !== bCompat) return bCompat - aCompat;
          const aValid = a.evalResult.action !== 'SKIP' ? 1 : 0;
          const bValid = b.evalResult.action !== 'SKIP' ? 1 : 0;
          if (aValid !== bValid) return bValid - aValid;
          const aScore = Math.abs(a.evalResult.compositeScore) + ((openBotCounts.get(a.bot.agentId) || 0) === 0 ? 0.015 : 0);
          const bScore = Math.abs(b.evalResult.compositeScore) + ((openBotCounts.get(b.bot.agentId) || 0) === 0 ? 0.015 : 0);
          return bScore - aScore;
        });

        // Cheap-to-Expensive Gate Cascade (local rules -> funding/spread -> OKX L/S & OI+CVD -> MTF 1m-1D -> Meta-Filter)
        let chosenCandidate: CandidateTuple | null = null;
        const activeEx = systemState.activeExchange || 'OKX';

        for (const cand of evaluatedBatch) {
          if (cand.evalResult.action === 'SKIP') {
            if (!chosenCandidate) chosenCandidate = cand;
            break;
          }

          const actingBot = cand.bot;
          const side: 'LONG' | 'SHORT' = cand.evalResult.action;

          // 0. Same-bot re-entry cooldown (ZIMA_BOT_REENTRY_COOLDOWN_MIN, default 45 min after a close)
          const reentryGuard = evaluateBotReentryCooldownGuard(
            botReentryCooldowns,
            actingBot.agentId,
            cand.symbol,
            nowCycleTs
          );
          if (!reentryGuard.allowed) {
            addThrottledRiskGuardLog(`reentry:${actingBot.agentId}:${cand.symbol}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `${actingBot.name}: повторный вход ${side} ${cand.symbol} на паузе — ${reentryGuard.reason}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          // 1. Unified Policy Gate (Rules + Settings + News + Live BTC + AI Policy)
          const policyVerdict = checkCandidatePolicy(cand);
          if (!systemState.policyStats) {
            systemState.policyStats = {
              totalChecks: 0,
              allowedCount: 0,
              blockedByAiPolicy: 0,
              blockedByNews: 0,
              blockedByRules: 0,
              blockedBySettings: 0,
            };
          }
          systemState.policyStats.totalChecks += 1;
          // Knife guard (hardVeto) blocks outright; other AI policy vetoes stay advisory so the
          // entry conductor receives the reason in its prompt and makes the final decision itself.
          const policyHardBlock =
            !policyVerdict.allowed &&
            (policyVerdict.vetoSource !== 'AI_POLICY' || Boolean(policyVerdict.hardVeto));
          if (!policyVerdict.allowed && policyVerdict.vetoSource === 'AI_POLICY' && !policyVerdict.hardVeto) {
            (cand as any).policyAdvisory = `${policyVerdict.reason || 'AI policy veto'}`.slice(0, 220);
          }
          if (policyHardBlock) {
            if (policyVerdict.vetoSource === 'NEWS') systemState.policyStats.blockedByNews += 1;
            else if (policyVerdict.vetoSource === 'SETTINGS') systemState.policyStats.blockedBySettings += 1;
            else if (policyVerdict.vetoSource === 'AI_POLICY') systemState.policyStats.blockedByAiPolicy += 1;
            else systemState.policyStats.blockedByRules += 1;
            systemState.policyStats.lastBlockedReason = `${side} ${cand.symbol}: ${policyVerdict.reason || 'policy veto'}`.slice(0, 180);
            systemState.policyStats.lastBlockedAt = nowCycleTs;
            addThrottledRiskGuardLog(`policy:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `${actingBot.name} [${policyVerdict.vetoSource || 'POLICY'}]: пропуск ${side} ${cand.symbol} — ${policyVerdict.reason}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }
          systemState.policyStats.allowedCount += 1;

          // 2. Live BTC impulse / anti-squeeze / anti-dump guards (zero 15m lag)
          const liveBtcVeto = evaluateBtcBounceShortVeto({
            symbol: cand.symbol,
            side,
            btcEmaTrendBps,
            btcVwapDevPct,
            btcLiveUpImpulsePct: btcLiveImpulse.maxUpImpulsePct,
            btcSqueezePauseActive: nowCycleTs < (systemState.btcSqueezeShortPauseUntilTs || 0),
            primaryEvent: activePrimaryEvent,
            aiAllowedDirectionMode: activePolicyMode,
          });
          if (!liveBtcVeto.allowed) {
            addThrottledRiskGuardLog(`btc_veto:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: liveBtcVeto.reason || `Live BTC Impulse Guard отклонил ${side} ${cand.symbol}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          const btcDumpPauseUntilTs = systemState.btcDumpLongPauseUntilTs || 0;
          const btcDumpPauseActive = nowCycleTs < btcDumpPauseUntilTs;
          if (
            cand.symbol !== 'XAUUSDT' &&
            side === 'LONG' &&
            (btcLiveImpulse.maxDownImpulsePct <= -0.45 || btcDumpPauseActive)
          ) {
            const dumpGuardReason = formatBtcDumpGuardMessage({
              symbol: cand.symbol,
              liveDownImpulsePct: btcLiveImpulse.maxDownImpulsePct,
              pauseUntilTs: btcDumpPauseUntilTs,
              nowTs: nowCycleTs,
            });
            // System-wide guard: one log per symbol regardless of how many bot clones hit it.
            addThrottledRiskGuardLog(`btc_dump:${cand.symbol}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: dumpGuardReason,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          // 3. Consecutive StoplossGuard + Same-Direction Correlation Cap + Anti-Self-Hedge + Single-Owner Ownership
          const streakGuard = evaluateConsecutiveLossGuard({
            side,
            closedTrades: systemState.closedTrades,
            nowTs: nowCycleTs,
            minSinceTs: systemState.lastUnblockedAt || 0,
          });
          if (!streakGuard.allowed) {
            addThrottledRiskGuardLog(`streak:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `${streakGuard.reason} Кандидат ${side} ${cand.symbol} отклонён.`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          const dynamicSameDirLimit = resolveCorrelationCapBySlots(
            maxAllowedOpenPositions,
            sessionRisk.isNightSession
          );
          const corrCap = evaluateSameDirectionCorrelationCap({
            symbol: cand.symbol,
            side,
            activePositions: mergedPositions.correlationPositions,
            maxSameDirectionCrypto: dynamicSameDirLimit,
          });
          if (!corrCap.allowed) {
            addThrottledRiskGuardLog(`corr:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `Лимит корреляции: отклонен ${side} ${cand.symbol} — ${corrCap.reason}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          const conflictingPos = systemState.activePositions.find(
            (p) => p.symbol === cand.symbol && p.side !== side
          );
          if (conflictingPos) {
            addThrottledRiskGuardLog(`hedge:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `Блокировка встречного хеджа: по ${cand.symbol} уже открыта позиция ${conflictingPos.side} ботом ${conflictingPos.botName}.`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          const actingPortfolioId = resolvePortfolioIdForStrategy(actingBot.agentId, actingBot.strategyFamily);
          const ownVerdict = checkOwnershipForEntry({
            ownershipRecords: systemState.positionOwnership || [],
            symbol: cand.symbol,
            side,
            strategyId: actingBot.agentId,
            portfolioId: actingPortfolioId,
            okxPosMode: systemState.okxPosMode || 'net_mode',
          });
          if (!ownVerdict.allowed) {
            recordRiskEvent({
              severity: 'INFO',
              code: 'OWNERSHIP_CONFLICT',
              symbol: cand.symbol,
              strategyId: actingBot.agentId,
              virtualPortfolioId: actingPortfolioId,
              reason: ownVerdict.reason || 'Символ уже занят другой стратегией',
              actionTaken: 'SKIP_CANDIDATE',
            });
            continue;
          }

          // 4. Spread & Funding Guards (cheap pre-check before heavy MTF fetches)
          const effectiveBotSession = getMskSessionRiskProfile({
            nowTs: nowCycleTs,
            nightModeEnabled: systemState.nightModeEnabled !== false,
            baseMaxSpreadBps: Math.min(8.0, actingBot.brain?.maxSpreadBps || 10.0),
          });
          const tickerMeta = systemState.screenerSymbols.find((s) => s.symbol === cand.symbol);
          const okxFunding = activeEx === 'OKX' ? await fetchRealOkxFundingRate(cand.symbol) : null;
          const nextFundingTs = okxFunding?.nextFundingTime || tickerMeta?.nextFundingTime || 0;
          const minutesToNextFunding =
            nextFundingTs > nowCycleTs ? Math.round((nextFundingTs - nowCycleTs) / 60000) : 45;
          const projectedFundingRate = okxFunding?.fundingRate ?? tickerMeta?.fundingRate ?? 0.0001;
          // OKX reports the funding rate as a decimal per funding period (0.0001 = 0.01%);
          // hand it to the entry conductor in percent so the prompt shows a real number.
          (cand as any).fundingRatePct = Number((projectedFundingRate * 100).toFixed(4));
          const guards = checkMarketGuards({
            bestBid: cand.bestBid,
            bestAsk: cand.bestAsk,
            minutesToNextFunding,
            projectedFundingRate,
            side,
            maxSpreadPct: effectiveBotSession.maxSpreadBpsLimit / 10000,
          });
          if (!guards.passed) {
            addThrottledRiskGuardLog(`mkt_guard:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: `Риск-Файрвол отклонил вход ${side} ${cand.symbol}: ${guards.reason}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          // 5. OKX Crowd Long/Short & Derivatives Microstructure (OFI + VAMP + VPIN + OI x CVD)
          if (systemState.crowdGuardEnabled !== false) {
            const candRatio = await fetchOkxLongShortRatio(cand.symbol);
            const crowdCheck = evaluateCrowdLongShortGuard({
              side,
              longShortRatio: candRatio,
              maxCrowdSharePct: systemState.maxCrowdSharePct || 78,
              crowdGuardEnabled: true,
            });
            if (!crowdCheck.allowed) {
              addThrottledRiskGuardLog(`crowd:${actingBot.agentId}:${cand.symbol}:${side}`, {
                botId: actingBot.agentId,
                botName: actingBot.name,
                symbol: cand.symbol,
                side,
                price: cand.bestBid,
                message: `Риск-Файрвол отклонил вход ${side} ${cand.symbol}: ${crowdCheck.reason}`,
                rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
              });
              continue;
            }
          }

          const candOfi = computeDynamicOfiAndVamp({
            prevBook: prevOkxBookBySymbol[cand.symbol],
            currBook: cand.book,
          });
          const [candOi, candTaker] = await Promise.all([
            fetchRealOkxOpenInterest(cand.symbol),
            fetchRealOkxTakerFlowCvd(cand.symbol),
          ]);
          const candVpin = computeVpinToxicity({
            klines: cand.klines,
            takerBuyRatio: candTaker.takerBuyRatio,
          });
          const lastCandBar = cand.klines[cand.klines.length - 1];
          const cand15mChangePct =
            lastCandBar && lastCandBar.open > 0 ? ((cand.bestBid - lastCandBar.open) / lastCandBar.open) * 100 : 0;
          const hasDirectCandSignal =
            (side === 'LONG' && cand.features.sentimentSignal >= 0.4) ||
            (side === 'SHORT' && cand.features.sentimentSignal <= -0.4);

          const oiCvdVerdict = evaluateOiCvdRegime({
            side,
            priceChangePct: cand15mChangePct,
            oiChangePct: candOi.oiChangePct,
            cvdDeltaPct: candTaker.cvdDeltaPct,
            takerBuyRatio: candTaker.takerBuyRatio,
            hasDirectChannelSignal: hasDirectCandSignal,
          });
          if (!oiCvdVerdict.allowed) {
            addThrottledRiskGuardLog(`oicvd:${actingBot.agentId}:${cand.symbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: cand.symbol,
              side,
              price: cand.bestBid,
              message: oiCvdVerdict.reason || `OI+CVD Guard отклонил ${side} ${cand.symbol}`,
              rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
            });
            continue;
          }

          // 6. Stage 4 Multi-Timeframe (1m-1D) Validation with 4.5s hard timeout guard
          const candMtf = await Promise.race([
            buildSymbolMtfContext(cand.symbol, cand.klines).catch(() => null),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4500)),
          ]);
          const isMeanRevStrategy =
            String(actingBot.strategyFamily || '').toLowerCase().includes('mean') ||
            actingBot.agentId.includes('reverter') ||
            actingBot.agentId.includes('bounce') ||
            actingBot.agentId.includes('contrarian');
          if (candMtf) {
            const mtfGate = canStrategyTradeUnderMtf({
              mtf: candMtf,
              side,
              isMeanReversionStrategy: isMeanRevStrategy,
            });
            if (!mtfGate.allowed) {
              recordRiskEvent({
                severity: 'INFO',
                code: 'MTF_CONFLICT',
                symbol: cand.symbol,
                strategyId: actingBot.agentId,
                virtualPortfolioId: actingPortfolioId,
                reason: mtfGate.reason || 'Конфликт MTF контекста 1m–1D',
                actionTaken: 'SKIP_CANDIDATE',
              });
              addThrottledRiskGuardLog(`mtf:${actingBot.agentId}:${cand.symbol}:${side}`, {
                botId: actingBot.agentId,
                botName: actingBot.name,
                symbol: cand.symbol,
                side,
                price: cand.bestBid,
                message: `MTF-фильтр (1m–1D) отклонил ${side} ${cand.symbol}: ${mtfGate.reason}`,
                rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
              });
              continue;
            }
          }

          // 7. Secondary Meta-Labeling Quality Gate
          // Win rate comes from the persistent knowledge base (survives the stats reset on
          // deploy), not from systemState.closedTrades which is empty right after an update.
          const recentSideCases = recentSideCasesForMeta()
            .filter((c) => c.side === side && (c.outcome === 'WIN' || c.outcome === 'LOSS'))
            .slice(0, 25);
          const recentSideWinRatePct =
            recentSideCases.length >= 6
              ? (recentSideCases.filter((c) => Number(c.netPnlUsdt) > 0).length / recentSideCases.length) * 100
              : null;

          const metaVerdict = evaluateMetaLabelQualityGate({
            side,
            compositeScore: cand.evalResult.compositeScore,
            confidenceThreshold: Math.max(0.26, actingBot.brain?.confidenceThreshold || 0.27),
            spreadBps: cand.features.spreadBps,
            targetTpPct: actingBot.targetTpPct || 2.75,
            atrPct: cand.features.atrPct,
            mtfAlignmentScore: candMtf?.alignmentScore || 0,
            oiQuadrant: oiCvdVerdict.quadrant,
            cvdDivergence: oiCvdVerdict.cvdDivergence,
            vpin: candVpin.vpin,
            ofiNormalized: candOfi.ofiNormalized,
            quantRegime: systemState.quantRegime?.state || 'QUIET_TREND',
            strategyFamily: actingBot.strategyFamily,
            hasDirectChannelSignal: hasDirectCandSignal,
            recentSideWinRatePct,
          });

          if (!systemState.metaFilterStats) {
            systemState.metaFilterStats = { totalEvaluated: 0, passedCount: 0, rejectedCount: 0 };
          }
          systemState.metaFilterStats.totalEvaluated += 1;
          systemState.metaFilterStats.lastMetaProbability = metaVerdict.metaProbability;
          if (!metaVerdict.passed) {
            // Demoted from hard gate to advisory: the entry conductor sees the
            // meta-probability reason in its prompt and decides itself.
            systemState.metaFilterStats.rejectedCount += 1;
            systemState.metaFilterStats.lastRejectReason =
              `${side} ${cand.symbol}: ${metaVerdict.reason || 'Meta-Filter reject'}`.slice(0, 180);
            const metaAdv = `Meta-Filter [p=${Math.round(metaVerdict.metaProbability * 100)}%]: ${metaVerdict.reason || 'низкая вероятность TP до SL'}`.slice(0, 200);
            (cand as any).policyAdvisory = [(cand as any).policyAdvisory, metaAdv].filter(Boolean).join('; ').slice(0, 340);
          } else {
            systemState.metaFilterStats.passedCount += 1;
          }

          (cand as any).mtfContext = candMtf || undefined;
          (cand as any).effectiveBotSession = effectiveBotSession;
          (cand as any).microMeta = {
            ofiNormalized: candOfi.ofiNormalized,
            vampBiasBps: candOfi.vampBiasBps,
            vpin: candVpin.vpin,
            oiQuadrant: oiCvdVerdict.quadrant,
            metaProbability: metaVerdict.metaProbability,
          };
          chosenCandidate = cand;
          break;
        }
        if (!chosenCandidate) {
          return;
        }
        const bestCandidate = chosenCandidate;
        const actingBot = bestCandidate.bot;
        const effectiveBotSession = (bestCandidate as any).effectiveBotSession || effectiveGlobalSession;
        const bestMtfContext: MtfContextSnapshot | undefined = (bestCandidate as any).mtfContext;

        const targetSymbol = bestCandidate.symbol;
        if (typeof targetSymbol !== 'string' || !targetSymbol.trim()) {
          console.warn('[engine] skip candidate without symbol:', JSON.stringify({ bot: actingBot.agentId }));
          return;
        }
        const book = bestCandidate.book;
        const bestBid = bestCandidate.bestBid;
        const bestAsk = bestCandidate.bestAsk;
        const features = bestCandidate.features;
        const evalResult = bestCandidate.evalResult;
        const xaiId = `xai-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

        if (evalResult.action === 'SKIP') {
          const skipRecord: XaiDecisionRecord = {
            id: xaiId,
            timestamp: Date.now(),
            botId: actingBot.agentId,
            botName: actingBot.name,
            engineType: actingBot.engineType,
            symbol: targetSymbol,
            action: 'SKIP',
            entryPrice: bestBid,
            compositeScore: evalResult.compositeScore,
            confidenceThreshold: actingBot.brain.confidenceThreshold,
            atrPct: features.atrPct,
            slDistancePct: evalResult.slDistancePct,
            spreadBps: features.spreadBps,
            factors: {
              obi: features.obi,
              rsi14: features.rsi14,
              emaTrendBps: features.emaTrendBps,
              vwapDevPct: features.vwapDeviationPct,
              sentiment: features.sentimentSignal,
            },
            contributions: evalResult.contributions,
            reasonSummary: evalResult.reasonSummary,
          };
          systemState.xaiDecisions.unshift(skipRecord);
          if (systemState.xaiDecisions.length > 80) systemState.xaiDecisions.pop();
          savePersistedState();
          return;
        }

        const side: 'LONG' | 'SHORT' = evalResult.action;

        // Variant 3 Trend-Grid Safe Leverage: base bounded to 3x - 5x (default 4x);
        // very high conductor confidence can lift it to 10x (resolveEntryLeverage below).
        const baseBotLeverage = Math.max(3, Math.min(5, Number(actingBot.leverage) || 4));
        const baseBotRiskPct = Math.max(0.5, Math.min(1.05, Number(actingBot.riskPerTradePct) || 0.95));
        let botRiskPct = Number(
          Math.max(0.45, baseBotRiskPct * effectiveBotSession.riskMultiplier * cycleDdCtrl.riskMultiplier).toFixed(2)
        );

        // AI conductor is the SOLE entry decision-maker. Deterministic gates above/below
        // only block for safety; they never open trades. No valid verdict -> no trade.
        let approvedConfidence: number | null = null;
        // Verdict + market context captured at entry, stored on the position and
        // written to the AI trade knowledge base when the trade closes.
        let approvedEntryContext: Record<string, any> | null = null;
        {
          const liveNewsForGate = computeLiveNewsContext(Date.now());
          const sameSymbolNews = liveNewsForGate.strongestItems.filter((n) => n.symbol === targetSymbol);
          const otherNews = liveNewsForGate.strongestItems.filter((n) => n.symbol !== targetSymbol);
          if (!cycleBudgetAllowsCall({ startedAt: cycleStartedAt, nowMs: Date.now() })) {
            // Not enough of the 26s cycle left for a 10s LLM verdict: skip this entry
            // for this cycle instead of timing the whole cycle out mid-LLM-call.
            addThrottledRiskGuardLog(`cycle-budget:${targetSymbol}:${side}`, {
              botId: actingBot.agentId,
              botName: actingBot.name,
              symbol: targetSymbol,
              side,
              price: bestAsk,
              message:
                'Бюджет времени цикла исчерпан до вызова ИИ-дирижёра — вход отложен до следующего цикла.',
              rttMs: systemState.pings.okx || systemState.pings.bybit,
            });
            return;
          }
          const orderFlowAdvisories = await fetchOrderFlowAdvisories(targetSymbol);
          // Kronos K-line forecast (advisory): cached 10 min per symbol, fail-open (null when sidecar is unavailable).
          // Never awaits inference (~12 s on CPU): a miss/stale symbol is refreshed in the background.
          const kronosForecast = fetchKronosForecast(targetSymbol);
          const knowledgeAtEntry = loadAiTradeKnowledgeStore();
          const verdict = await runConductorEntryVerdict(
            {
              symbol: targetSymbol,
              side,
              botId: actingBot.agentId,
              botName: actingBot.name,
              engineType: actingBot.engineType,
              compositeScore: evalResult.compositeScore,
              confidenceThreshold: actingBot.brain.confidenceThreshold,
              slDistancePct: evalResult.slDistancePct,
              features: {
                obi: features.obi,
                rsi14: features.rsi14,
                emaTrendBps: features.emaTrendBps,
                vwapDeviationPct: features.vwapDeviationPct,
                spreadBps: features.spreadBps,
                atrPct: features.atrPct,
                sentimentSignal: features.sentimentSignal,
                fundingRatePct: (bestCandidate as any).fundingRatePct ?? (features as any).fundingRatePct ?? null,
              },
              contributions: (evalResult as any).contributions,
            },
            {
              regime: cachedMarketTrendAudit?.regime ?? null,
              regimeTitleRu: cachedMarketTrendAudit?.regimeTitle ?? null,
              marketBreadthPct: cachedMarketTrendAudit?.marketBreadthPct ?? null,
              avgAtrPct: cachedMarketTrendAudit?.avgAtrPct ?? null,
              btcChange24hPct: cachedMarketTrendAudit?.btcChange24hPct ?? null,
              ethChange24hPct: cachedMarketTrendAudit?.ethChange24hPct ?? null,
              solChange24hPct: cachedMarketTrendAudit?.solChange24hPct ?? null,
              primaryEvent: systemState.currentAiConductorDecision?.primaryEvent ?? null,
              allowedDirectionMode: systemState.currentAiConductorDecision?.allowedDirectionMode ?? null,
              blockedSymbols: systemState.currentAiConductorDecision?.blockedSymbols ?? [],
              policyAdvisories: (bestCandidate as any).policyAdvisory ? [String((bestCandidate as any).policyAdvisory)] : [],
              orderFlowAdvisories,
              kronosAdvisory: formatKronosAdvisory(kronosForecast),
              macroAdvisory: getMacroBackdropAdvisory(),
              marketNewsScore: liveNewsForGate.marketNewsScore,
              strongestNews: [...sameSymbolNews, ...otherNews].slice(0, 8),
              knowledgeBlock: (() => {
                const kb = knowledgeAtEntry;
                return (
                  buildKnowledgePromptBlock(
                    kb.cases,
                    {
                      symbol: targetSymbol,
                      side,
                      marketRegime: systemState.currentAiConductorDecision?.primaryEvent ?? null,
                      symbolNewsScore:
                        liveNewsForGate.bySymbol?.[targetSymbol]?.score ?? sameSymbolNews[0]?.sentimentScore ?? null,
                      marketNewsScore: liveNewsForGate.marketNewsScore,
                      compositeScore: evalResult.compositeScore,
                      slDistancePct: evalResult.slDistancePct,
                      tpDistancePct: evalResult.slDistancePct * (Number(actingBot.tpSlRatio) || 1.9),
                      features: {
                        obi: features.obi,
                        rsi14: features.rsi14,
                        emaTrendBps: features.emaTrendBps,
                        vwapDevPct: features.vwapDeviationPct,
                        atrPct: features.atrPct,
                        spreadBps: features.spreadBps,
                      },
                    },
                    kb.insights
                  ) || null
                );
              })(),
              openPositionsCount: systemState.activePositions.length,
              maxConcurrentPositions: actingBot.maxConcurrentPositions ?? null,
            }
          );
          // The confidence floor can be lifted by the knowledge base: a confidence band
          // concluded as FAILS on enough own trades raises the minimum for a real entry.
          const knowledgeFloor = Math.max(
            CONDUCTOR_MIN_CONFIDENCE,
            adaptiveMinConfidence(knowledgeAtEntry.insights, CONDUCTOR_MIN_CONFIDENCE)
          );
          // Confidence calibration: map the LLM's confidence scale to the observed win
          // probability from own closed trades (identity while the sample is too small).
          const calibration = fitConfidenceCalibration(extractCalibrationSamples(knowledgeAtEntry.cases));
          const calibratedWinProb = verdict ? calibratedWinProbability(verdict.confidence, calibration) : null;
          // Journal every fresh verdict and paper-track the candidate with the bot's
          // SL/TP distances — this measures whether REJECTs avoid losers (see summary).
          if (verdict && !verdict.fromCache) {
            // Append-only ledger (never reset on deploy): the raw history for calibration,
            // drift detection and offline evaluation.
            appendLedgerDecision({
              id: xaiId,
              ts: Date.now(),
              symbol: targetSymbol,
              side,
              decision: verdict.decision,
              confidence: verdict.confidence,
              modelUsed: verdict.modelUsed || verdict.rawSource || null,
              reasonRu: verdict.reasonRu || null,
              compositeScore: evalResult.compositeScore,
              slDistancePct: evalResult.slDistancePct,
              tpDistancePct: evalResult.slDistancePct * (Number(actingBot.tpSlRatio) || 1.9),
              botId: actingBot.agentId,
              botName: actingBot.name,
              marketRegime: systemState.currentAiConductorDecision?.primaryEvent ?? null,
              symbolNewsScore:
                liveNewsForGate.bySymbol?.[targetSymbol]?.score ?? sameSymbolNews[0]?.sentimentScore ?? null,
              marketNewsScore: liveNewsForGate.marketNewsScore,
              confidenceFloor: knowledgeFloor,
              calibratedWinProb,
              calibrationSample: calibration?.sample ?? 0,
              accepted:
                verdict.decision === 'APPROVE' &&
                verdict.confidence >= knowledgeFloor &&
                noteAcceptedEpisode(
                  targetSymbol,
                  side,
                  Date.now(),
                  envPositiveNumber('ZIMA_JOURNAL_DEDUP_MIN', 10) * 60_000
                ),
            });
            // Dedup: at most one entry per symbol+side+decision per window (10 min) keeps stats
            // clean; override: ZIMA_JOURNAL_DEDUP_MIN. The decision is part of the key: a REJECT
            // must not swallow a later APPROVE (it opens a trade and was lost from the journal),
            // and repeated APPROVE retries for an already-handled candidate must not flood it.
            const journalDedupMs = envPositiveNumber('ZIMA_JOURNAL_DEDUP_MIN', 10) * 60_000;
            const journalDup = (systemState.conductorJournal || []).some(
              (e) =>
                e.symbol === targetSymbol &&
                e.side === side &&
                e.decision === verdict.decision &&
                Date.now() - e.ts < journalDedupMs
            );
            if (!journalDup) {
            systemState.conductorJournal.unshift({
              id: xaiId,
              ts: Date.now(),
              symbol: targetSymbol,
              side,
              decision: verdict.decision,
              confidence: verdict.confidence,
              reasonRu: verdict.reasonRu,
              modelUsed: verdict.modelUsed || verdict.rawSource,
              compositeScore: evalResult.compositeScore,
              entryPrice: side === 'LONG' ? bestAsk : bestBid,
              slDistancePct: evalResult.slDistancePct,
              tpDistancePct: evalResult.slDistancePct * (Number(actingBot.tpSlRatio) || 1.9),
              outcome: 'OPEN',
              bestPnlPct: 0,
              worstPnlPct: 0,
              policyAdvisory: (bestCandidate as any).policyAdvisory || undefined,
              orderFlowAdvisory: orderFlowAdvisories.length
                ? orderFlowAdvisories.join('; ').slice(0, 340)
                : undefined,
              ...kronosJournalFields(kronosForecast),
              variantOutcomes: createPaperVariantOutcomes(),
              marketRegime: systemState.currentAiConductorDecision?.primaryEvent ?? undefined,
            });
            if (systemState.conductorJournal.length > 500) systemState.conductorJournal.pop();
            }
          }
          const baseAllows = verdictAllowsTrade(verdict, { symbol: targetSymbol, side });
          const floorBlocks = baseAllows && verdict!.confidence < knowledgeFloor;
          if (!baseAllows || floorBlocks) {
            const gateReason = floorBlocks
              ? `Порог уверенности поднят по выводам базы знаний до ${knowledgeFloor.toFixed(2)}: APPROVE ${verdict!.confidence.toFixed(2)} не принят (${verdict!.reasonRu})`
              : verdict
              ? `Дирижёр отклонил вход (${verdict.decision}, уверенность ${verdict.confidence.toFixed(2)}): ${verdict.reasonRu}`
              : 'Дирижёр недоступен или вердикт невалиден — вход запрещён (fail-safe)';
            const gateRecord: XaiDecisionRecord = {
              id: xaiId,
              timestamp: Date.now(),
              botId: actingBot.agentId,
              botName: actingBot.name,
              engineType: actingBot.engineType,
              symbol: targetSymbol,
              action: 'SKIP',
              entryPrice: side === 'LONG' ? bestAsk : bestBid,
              compositeScore: evalResult.compositeScore,
              confidenceThreshold: actingBot.brain.confidenceThreshold,
              atrPct: features.atrPct,
              slDistancePct: evalResult.slDistancePct,
              spreadBps: features.spreadBps,
              factors: {
                obi: features.obi,
                rsi14: features.rsi14,
                emaTrendBps: features.emaTrendBps,
                vwapDevPct: features.vwapDeviationPct,
                sentiment: features.sentimentSignal,
              },
              contributions: evalResult.contributions,
              reasonSummary: gateReason,
            };
            if (!verdict?.fromCache) {
              systemState.xaiDecisions.unshift(gateRecord);
              if (systemState.xaiDecisions.length > 80) systemState.xaiDecisions.pop();
              addBotLog({
                botId: actingBot.agentId,
                botName: actingBot.name,
                action: 'RISK_GUARD',
                symbol: targetSymbol,
                side,
                price: side === 'LONG' ? bestAsk : bestBid,
                message: gateReason,
                rttMs: systemState.pings.okx,
              });
            }
            savePersistedState();
            return;
          }
          // Size by the calibrated win probability: bare-minimum risks half the budget.
          const riskMult = confidenceRiskMultiplier(calibratedWinProb ?? verdict!.confidence);
          if (riskMult < 1) {
            botRiskPct = Number(Math.max(0.45, botRiskPct * riskMult).toFixed(2));
          }
          addBotLog({
            botId: actingBot.agentId,
            botName: actingBot.name,
            action: 'SCAN_PASS',
            symbol: targetSymbol,
            side,
            price: side === 'LONG' ? bestAsk : bestBid,
            message: `Дирижёр одобрил вход: уверенность ${verdict!.confidence.toFixed(2)} (${verdict!.modelUsed || verdict!.rawSource || 'llm'}), риск ${botRiskPct}% (x${riskMult}). ${verdict!.reasonRu}`,
            rttMs: systemState.pings.okx,
          });
          // Sub-threshold APPROVE: journaled above (paper tracking continues) but
          // no real order. Threshold is env-tunable via ZIMA_REAL_MIN_CONFIDENCE.
          const minRealEntryConfidence = realEntryMinConfidence();
          if (!confidenceAllowsRealEntry(verdict!.confidence, minRealEntryConfidence)) {
            addBotLog({
              botId: actingBot.agentId,
              botName: actingBot.name,
              action: 'SCAN_PASS',
              symbol: targetSymbol,
              side,
              price: side === 'LONG' ? bestAsk : bestBid,
              message: `Бумажный мониторинг: одобрение с уверенностью ${verdict!.confidence.toFixed(2)} ниже боевого порога ${minRealEntryConfidence} — реальный вход не открывается.`,
              rttMs: systemState.pings.okx,
            });
            savePersistedState();
            return;
          }
          approvedConfidence = verdict!.confidence;
          approvedEntryContext = {
            confidence: verdict!.confidence,
            modelUsed: verdict!.modelUsed || verdict!.rawSource || null,
            reasonRu: verdict!.reasonRu,
            riskNoteRu: verdict!.riskNoteRu || null,
            marketRegime: systemState.currentAiConductorDecision?.primaryEvent ?? null,
            marketNewsScore: liveNewsForGate.marketNewsScore,
            symbolNewsScore: liveNewsForGate.bySymbol?.[targetSymbol]?.score ?? (sameSymbolNews[0]?.sentimentScore ?? null),
            topNews: sameSymbolNews[0]?.headline ?? null,
            compositeScore: evalResult.compositeScore,
            slDistancePct: evalResult.slDistancePct,
            tpDistancePct: evalResult.slDistancePct * (Number(actingBot.tpSlRatio) || 1.9),
            features: {
              obi: features.obi,
              rsi14: features.rsi14,
              emaTrendBps: features.emaTrendBps,
              vwapDevPct: features.vwapDeviationPct,
              atrPct: features.atrPct,
              spreadBps: features.spreadBps,
            },
          };
        }

        // Paper-scan mode: verdict is already journaled above; when all slots are
        // occupied the conductor keeps monitoring (journal keeps learning) but no real order opens.
        if (mergedPositions.totalLiveCount >= maxAllowedOpenPositions || systemState.activePositions.length >= maxAllowedOpenPositions) {
          addBotLog({
            botId: actingBot.agentId,
            botName: actingBot.name,
            action: 'SCAN_PASS',
            symbol: targetSymbol,
            side,
            price: side === 'LONG' ? bestAsk : bestBid,
            message: `Бумажный мониторинг: дирижёр одобрил, но слоты заняты (${mergedPositions.totalLiveCount}/${maxAllowedOpenPositions}) — реальный вход не открывается.`,
            rttMs: systemState.pings.okx,
          });
          savePersistedState();
          return;
        }

        const topBookPrice = side === 'LONG' ? bestAsk : bestBid;
        if (activeEx === 'OKX') {
          await refreshOkxSwapInstrumentsCache(false).catch(() => {});
          if (systemState.mode === 'LIVE') {
            const strictCheck = resolveInstrumentForOrder({
              state: okxInstrumentRegistry,
              symbol: targetSymbol,
              mode: systemState.mode,
              activeExchange: activeEx,
              referencePrice: topBookPrice,
            });
            if (!strictCheck.ok) {
              addBotLog({
                botId: actingBot.agentId,
                botName: actingBot.name,
                action: 'RISK_GUARD',
                symbol: targetSymbol,
                side,
                price: topBookPrice,
                message: `OKX Instrument Gate заблокировал ${targetSymbol}: ${strictCheck.reason}`,
                rttMs: systemState.pings.okx,
              });
              return;
            }
          }
        }
        const inst = resolveInstrumentRules(targetSymbol, topBookPrice);
        // Very-high conductor confidence opens at 10x (capped by the instrument's max);
        // order size still comes from stop risk, so only the locked margin drops.
        const botLeverage = resolveEntryLeverage({
          confidence: approvedConfidence,
          baseLeverage: baseBotLeverage,
          instrumentMaxLeverage: inst.maxLeverage,
        });
        const priceDecimals = inst.tickSize < 0.01 ? 4 : inst.tickSize < 0.1 ? 2 : 1;
        const qtyDecimals = Math.max(0, -Math.floor(Math.log10(inst.qtyStep) + 1e-9));

        // Single-shot Stop-Loss sizing (Stage 3 P0: DCA=OFF, no SO1/SO2 averaging; sizing SL == actual OKX SL)
        const gridRiskMetrics = computeEffectiveGridRiskStopPct(features.atrPct, false);
        const effectiveSlPct = gridRiskMetrics.effectiveWorstCaseStopPct;
        const slDist = topBookPrice * (effectiveSlPct / 100);
        const slPrice = side === 'LONG' ? topBookPrice - slDist : topBookPrice + slDist;

        const effectiveCapital = Math.max(1, systemState.capitalUsdt + systemState.totalRealizedPnlUsdt);
        const usedMargin = systemState.activePositions.reduce(
          (acc, p) => acc + (p.qty * p.entryVwap) / (p.leverage || 4),
          0
        );

        const sizeCalc = calculateRiskFirewallOrderSize({
          capital: effectiveCapital,
          entryPrice: topBookPrice,
          stopLossPrice: slPrice,
          side,
          requestedLeverage: botLeverage,
          instrument: inst,
          riskPctLimit: botRiskPct / 100,
        });

        // Strict Risk Firewall & Stage 2 Global Risk Manager enforcement
        const targetPortfolioId = resolvePortfolioIdForStrategy(actingBot.agentId, actingBot.strategyFamily);
        const syncedPortfoliosPre = syncVirtualPortfolioAndOwnershipState();
        const targetPortfolio =
          syncedPortfoliosPre.find((vp) => vp.id === targetPortfolioId) || syncedPortfoliosPre[0];
        const currentDdPct = cycleDdCtrl.worstDrawdownPct;
        const runtimeSafetyCfg = buildRuntimeSafetyConfig({
          activeExchange: activeEx,
          mode: systemState.mode,
          okxDemoTrading: systemState.okxDemoTrading,
        });
        const globalRiskVerdict = evaluateGlobalRiskGate({
          mode: systemState.mode,
          runtimePhase: systemState.runtimePhase,
          runtimeSafetyConfig: runtimeSafetyCfg,
          isKillSwitchActive: systemState.isKillSwitchActive,
          killSwitchReason: systemState.killSwitchTriggerReason,
          totalAccountCapitalUsdt: effectiveCapital,
          rolling24hDrawdownPct: currentDdPct,
          portfolio: targetPortfolio,
          activePositions: (systemState.activePositions || []).map((p: any) => ({
            symbol: p.symbol,
            side: p.side,
            qty: Number(p.qty) || 0,
            entryVwap: Number(p.entryVwap) || 0,
            slPrice: Number(p.slPrice) || Number(p.entryVwap) || 0,
            leverage: Number(p.leverage) || 4,
            virtualPortfolioId: p.virtualPortfolioId,
          })),
          candidate: {
            symbol: targetSymbol,
            side,
            entryPrice: topBookPrice,
            stopLossPrice: slPrice,
            qty: sizeCalc.qty,
            requestedLeverage: botLeverage,
            isDcaAddOrder: false,
          },
        });

        if (
          !sizeCalc.allowed ||
          sizeCalc.qty <= 0 ||
          usedMargin + sizeCalc.marginRequired > effectiveCapital * 0.8 ||
          !globalRiskVerdict.allowed
        ) {
          const rejectReason =
            sizeCalc.rejectReason ||
            (!globalRiskVerdict.allowed ? globalRiskVerdict.reason : 'Превышен лимит загрузки свободной маржи (80%)');
          recordRiskEvent({
            severity: 'WARNING',
            code: globalRiskVerdict.rejectCode || 'RISK_FIREWALL_BLOCK',
            symbol: targetSymbol,
            strategyId: actingBot.agentId,
            virtualPortfolioId: targetPortfolioId,
            reason: rejectReason || 'Отказ риск-менеджера',
            actionTaken: 'ENTRY_REJECTED',
          });
          addBotLog({
            botId: actingBot.agentId,
            botName: actingBot.name,
            action: 'RISK_GUARD',
            symbol: targetSymbol,
            side,
            price: topBookPrice,
            message: `Риск-Файрвол заблокировал ордер ${targetSymbol}: ${rejectReason}.`,
            rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          return;
        }

        // Single-shot entry plan (dcaEnabled: false => 100% baseOrderQty, safetyOrders: [])
        const strategyTpPct = typeof actingBot.targetTpPct === 'number' ? actingBot.targetTpPct : 2.75;
        const gridPlan = buildTrendGridPlan({
          side,
          entryPrice: topBookPrice,
          totalPlannedQty: sizeCalc.qty,
          atrPct: features.atrPct,
          qtyStep: inst.qtyStep,
          minQty: inst.minQty,
          priceDecimals,
          tpTargetPct: strategyTpPct,
          dcaEnabled: false,
        });

        let plannedQty = gridPlan.baseOrderQty;
        const targetSideLevels = side === 'LONG' ? book.asks : book.bids;
        const topLevelsDepth = targetSideLevels.slice(0, 20).reduce((acc, lvl) => acc + lvl.qty, 0);

        if (topLevelsDepth > 0 && plannedQty > topLevelsDepth * 0.4) {
          const clamped = Math.floor((topLevelsDepth * 0.35) / inst.qtyStep) * inst.qtyStep;
          if (clamped >= inst.minQty) {
            plannedQty = Number(clamped.toFixed(qtyDecimals));
          }
        }

        const takerFeeRate = activeEx === 'OKX' ? 0.0005 : 0.00055;
        // Walk L2-50 Orderbook for realistic VWAP execution & slippage verification
        let l2Exec = executeMarketOrderL2(book, side === 'LONG' ? 'BUY' : 'SELL', plannedQty, takerFeeRate);
        if ((!l2Exec.filled || l2Exec.slippagePct > 0.002) && plannedQty > inst.minQty) {
          const fallbackQty = Math.max(inst.minQty, Number((Math.floor((plannedQty * 0.5) / inst.qtyStep) * inst.qtyStep).toFixed(qtyDecimals)));
          if (fallbackQty < plannedQty) {
            plannedQty = fallbackQty;
            l2Exec = executeMarketOrderL2(book, side === 'LONG' ? 'BUY' : 'SELL', plannedQty, takerFeeRate);
          }
        }

        if (!l2Exec.filled || l2Exec.slippagePct > 0.0025) {
          addBotLog({
            botId: actingBot.agentId,
            botName: actingBot.name,
            action: 'RISK_GUARD',
            symbol: targetSymbol,
            side,
            price: topBookPrice,
            message: `Защита от проскальзывания L2: VWAP slippage ${(l2Exec.slippagePct * 100).toFixed(3)}% по ${targetSymbol} превышает лимит безопасности 0.25%.`,
            rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
          });
          return;
        }

        let qty = l2Exec.executedQty;
        let entryPrice = l2Exec.vwapPrice;
        let finalGridPlan = buildTrendGridPlan({
          side,
          entryPrice,
          totalPlannedQty: sizeCalc.qty,
          atrPct: features.atrPct,
          qtyStep: inst.qtyStep,
          minQty: inst.minQty,
          priceDecimals,
          tpTargetPct: strategyTpPct,
          dcaEnabled: false,
        });

        let exchangeOrderId: string | undefined;
        let exchangeAlgoId: string | undefined;
        let actualEntryFeeRate = takerFeeRate;
        let executionModeLabel: 'POST_ONLY_MAKER' | 'MARKET' = 'MARKET';

        if (systemState.mode === 'LIVE') {
          if (activeEx === 'OKX') {
            const preOrderSlPrice = finalGridPlan.catastrophicSlPrice;
            const makerPlan = buildPostOnlyMakerPlan({
              side,
              bestBid,
              bestAsk,
              tickSize: inst.tickSize,
              spreadBps: features.spreadBps,
              isUrgentImpulse:
                Math.abs(evalResult.compositeScore) >= 0.42 ||
                Math.abs(btcLiveImpulse.currentCandlePct) >= 0.35,
              maxWaitMs: 3200,
            });
            const liveRes = await executeRealOkxLiveEntry({
              symbol: targetSymbol,
              side,
              baseQty: qty,
              leverage: botLeverage,
              slPrice: finalGridPlan.catastrophicSlPrice,
              tpPrice: finalGridPlan.initialTpPrice,
              priceDecimals,
              strategyId: actingBot.agentId,
              virtualPortfolioId: actingBot.agentId,
              executionMode: makerPlan.executionMode,
              limitPrice: makerPlan.limitPrice,
              maxWaitMs: makerPlan.maxWaitMs,
              expectedFeeSavingsBps: makerPlan.expectedFeeSavingsBps,
            });
            if (liveRes.ok && liveRes.filledAsMaker) {
              actualEntryFeeRate = 0.0002;
              executionModeLabel = 'POST_ONLY_MAKER';
            }
            if (!liveRes.ok) {
              const errMsg = String(liveRes.retMsg || '');
              const lowerErr = errMsg.toLowerCase();
              if (
                errMsg.includes('51001') ||
                errMsg.includes('51155') ||
                lowerErr.includes('instrument id') ||
                lowerErr.includes('compliance')
              ) {
                okxDemoUnsupportedSymbols.add(targetSymbol);
                const nowTs = Date.now();
                symbolCooldowns[targetSymbol] = {
                  symbol: targetSymbol,
                  untilTs: nowTs + 12 * 60 * 60 * 1000,
                  lastExitReason: 'SL_HIT',
                  consecutiveSlCount: 0,
                  lastClosedAt: nowTs,
                };
              }
              addBotLog({
                botId: actingBot.agentId,
                botName: actingBot.name,
                action: 'RISK_GUARD',
                symbol: targetSymbol,
                side,
                price: entryPrice,
                message: `OKX ${systemState.okxDemoTrading ? 'Demo' : 'Live'} отклонил ордер ${side} ${targetSymbol}: ${liveRes.retMsg}`,
                rttMs: systemState.pings.okx,
              });
              return;
            }
            if (liveRes.executedBaseQty > 0) {
              qty = liveRes.executedBaseQty;
            }
            exchangeOrderId = liveRes.orderId;
            exchangeAlgoId = liveRes.algoId;
            if (liveRes.averageFillPrice && liveRes.averageFillPrice > 0) {
              entryPrice = liveRes.averageFillPrice;
              finalGridPlan = buildTrendGridPlan({
                side,
                entryPrice,
                totalPlannedQty: qty,
                atrPct: features.atrPct,
                qtyStep: inst.qtyStep,
                minQty: inst.minQty,
                priceDecimals,
                tpTargetPct: strategyTpPct,
                dcaEnabled: false,
              });
              if (Math.abs(finalGridPlan.catastrophicSlPrice - preOrderSlPrice) > inst.tickSize * 2) {
                const syncProtRes = await updateOkxLivePositionProtection({
                  symbol: targetSymbol,
                  algoId: liveRes.algoId,
                  slPrice: finalGridPlan.catastrophicSlPrice,
                  tpPrice: finalGridPlan.initialTpPrice,
                  priceDecimals,
                }).catch(() => ({ ok: false, algoId: liveRes.algoId, retMsg: 'sync failed' }));
                if (syncProtRes.algoId) {
                  exchangeAlgoId = syncProtRes.algoId;
                }
              }
            }
          } else {
            const bybitRes = await executeRealBybitV5Order({
              symbol: targetSymbol,
              side: side === 'LONG' ? 'Buy' : 'Sell',
              orderType: 'Market',
              qty: String(qty),
              stopLoss: String(finalGridPlan.catastrophicSlPrice),
              takeProfit: String(finalGridPlan.initialTpPrice),
            });
            if (!bybitRes.ok) {
              addBotLog({
                botId: actingBot.agentId,
                botName: actingBot.name,
                action: 'RISK_GUARD',
                symbol: targetSymbol,
                side,
                price: entryPrice,
                message: `Bybit Live отклонил ордер ${side} ${targetSymbol}: ${bybitRes.retMsg}`,
                rttMs: systemState.pings.bybit,
              });
              return;
            }
            exchangeOrderId = bybitRes.orderId;
          }
        }

        const tpGrid = [{ price: finalGridPlan.initialTpPrice, qty: Number(qty.toFixed(qtyDecimals)) }];
        const posId = exchangeOrderId || `pos-${targetSymbol.toLowerCase()}-${Date.now().toString().slice(-4)}`;

        const newPos = {
          id: posId,
          symbol: targetSymbol,
          side,
          qty: Number(qty.toFixed(qtyDecimals)),
          entryVwap: Number(entryPrice.toFixed(priceDecimals)),
          currentPrice: Number(entryPrice.toFixed(priceDecimals)),
          peakPrice: Number(entryPrice.toFixed(priceDecimals)),
          unrealizedPnl: 0.0,
          leverage: botLeverage,
          marginType: 'ISOLATED',
          mode: systemState.mode,
          exchange: activeEx,
          okxDemo: activeEx === 'OKX' ? systemState.okxDemoTrading !== false : undefined,
          exchangeOrderId,
          exchangeAlgoId,
          slPrice: finalGridPlan.catastrophicSlPrice,
          initialSlPrice: finalGridPlan.catastrophicSlPrice,
          tpGrid,
          safetyOrders: [],
          tpTargetPct: finalGridPlan.tpTargetPct,
          fundingPaid: 0.0,
          openedAt: Date.now(),
          botId: actingBot.agentId,
          botName: actingBot.name,
          virtualPortfolioId: targetPortfolioId,
          mtfSummary: bestMtfContext
            ? {
                globalMacroBias: bestMtfContext.globalMacroBias,
                primaryTrend4h: bestMtfContext.primaryTrend4h,
                structure1h: bestMtfContext.structure1h,
                setup15m: bestMtfContext.setup15m,
                confirm5m: bestMtfContext.confirm5m,
                alignmentScore: bestMtfContext.alignmentScore,
              }
            : undefined,
          xaiDecisionId: xaiId,
          aiContext: approvedEntryContext,
          isBreakEven: false,
          isTrailing: false,
          entryFeatures: {
            obi: features.obi,
            momentum: features.momentumSignal,
            vwap: features.vwapSignal,
            sentiment: features.sentimentSignal,
          },
        };

        systemState.activePositions.unshift(newPos);
        systemState.positionOwnership = acquirePositionOwnership(systemState.positionOwnership || [], {
          symbol: targetSymbol,
          side,
          ownerStrategyId: actingBot.agentId,
          ownerPortfolioId: targetPortfolioId,
          clientOrderId: posId,
          exchangeOrderId: exchangeOrderId ?? null,
        });
        const entryMarginUsdt = Number(((newPos.entryVwap * newPos.qty) / newPos.leverage).toFixed(4));
        const entryFeeUsdt = Number((newPos.entryVwap * newPos.qty * actualEntryFeeRate).toFixed(4));
        const botFill: ExchangeFillRecord = {
          id: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: Date.now(),
          clientOrderId: posId,
          exchangeOrderId: exchangeOrderId ?? null,
          strategyId: actingBot.agentId,
          virtualPortfolioId: targetPortfolioId,
          symbol: targetSymbol,
          side,
          filledQty: newPos.qty,
          fillPrice: newPos.entryVwap,
          feeUsdt: entryFeeUsdt,
          mode: systemState.mode,
        };
        systemState.exchangeFills = [botFill, ...(systemState.exchangeFills || [])].slice(0, 200);
        const syncedAfterEntry = syncVirtualPortfolioAndOwnershipState();
        const entryVp = syncedAfterEntry.find((vp) => vp.id === targetPortfolioId);
        systemState.portfolioLedger = [
          createPortfolioLedgerEntry({
            virtualPortfolioId: targetPortfolioId,
            strategyId: actingBot.agentId,
            symbol: targetSymbol,
            eventType: 'RESERVE_MARGIN',
            amountUsdt: -entryMarginUsdt,
            balanceAfterUsdt: entryVp?.freeCapitalUsdt ?? systemState.capitalUsdt,
            clientOrderId: posId,
            exchangeOrderId,
            description: `Резерв маржи ${side} ${targetSymbol} (${newPos.qty} · ${newPos.leverage}x) [${targetPortfolioId}]`,
          }),
          ...(systemState.portfolioLedger || []),
        ].slice(0, 300);

        const xaiRecord: XaiDecisionRecord = {
          id: xaiId,
          timestamp: Date.now(),
          botId: actingBot.agentId,
          botName: actingBot.name,
          engineType: actingBot.engineType,
          symbol: targetSymbol,
          action: side,
          entryPrice: newPos.entryVwap,
          compositeScore: evalResult.compositeScore,
          confidenceThreshold: actingBot.brain.confidenceThreshold,
          atrPct: features.atrPct,
          slDistancePct: evalResult.slDistancePct,
          spreadBps: features.spreadBps,
          factors: {
            obi: features.obi,
            rsi14: features.rsi14,
            emaTrendBps: features.emaTrendBps,
            vwapDevPct: features.vwapDeviationPct,
            sentiment: features.sentimentSignal,
          },
          contributions: evalResult.contributions,
          reasonSummary: evalResult.reasonSummary,
          positionId: posId,
          virtualPortfolioId: targetPortfolioId,
          mtfSummary: newPos.mtfSummary,
        };

        systemState.xaiDecisions.unshift(xaiRecord);
        if (systemState.xaiDecisions.length > 80) {
          systemState.xaiDecisions.pop();
        }

        const envPrefix =
          systemState.mode === 'LIVE'
            ? activeEx === 'OKX'
              ? systemState.okxDemoTrading
                ? 'OKX Demo'
                : 'OKX LIVE'
              : 'Bybit LIVE'
            : `${activeEx} Учебн.`;

        addBotLog({
          botId: actingBot.agentId,
          botName: actingBot.name,
          action: 'ORDER_OPEN',
          symbol: targetSymbol,
          side,
          price: newPos.entryVwap,
          message: `Вход [${envPrefix} · ${executionModeLabel === 'POST_ONLY_MAKER' ? 'Post-Only Maker' : 'Market'} · DCA OFF · ${newPos.leverage}x]: ${side} ${targetSymbol} (${newPos.qty}) по $${newPos.entryVwap.toFixed(priceDecimals)}. Стоп: $${finalGridPlan.catastrophicSlPrice.toFixed(priceDecimals)}. TP: $${finalGridPlan.initialTpPrice.toFixed(priceDecimals)} (+${finalGridPlan.tpTargetPct}%).`,
          rttMs: activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
        });

        emitAppNotification({
          category: 'TRADE_OPEN',
          severity: 'INFO',
          title: `🟢 ${envPrefix}: ${targetSymbol} ${side} ${newPos.leverage}x`,
          message: `${actingBot.name}: Вход $${newPos.entryVwap.toFixed(priceDecimals)} (${newPos.qty}), ${executionModeLabel === 'POST_ONLY_MAKER' ? 'Maker' : 'Market'}, DCA=OFF, SL $${finalGridPlan.catastrophicSlPrice.toFixed(priceDecimals)}, TP $${finalGridPlan.initialTpPrice.toFixed(priceDecimals)} (+${finalGridPlan.tpTargetPct}%)`,
          symbol: targetSymbol,
          botName: actingBot.name,
          isUrgent: systemState.mode === 'LIVE',
        });

        savePersistedState();
      }
    }


    // Measure real exchange network RTT latency (Bybit / OKX / MEXC)
    await measureRealExchangePings(false);
    }, BOT_ENGINE_CYCLE_HARD_TIMEOUT_MS, 'BOT_ENGINE_CYCLE');
  } catch (err: any) {
    timedOutOrFailed = true;
    const stackHead = typeof err?.stack === 'string' ? err.stack.split('\n').slice(1, 4).map((l: string) => l.trim()).join(' | ') : '';
    console.warn('Bot engine cycle error:', err?.message || err, stackHead);
  } finally {
    releaseBotCycleLock(botCycleWatchdog, cycleRunId, Date.now(), { timedOutOrFailed });
  }
}
