// OKX V5 live/demo execution layer: signed private requests, account state sync,
// startup reconciliation, entry/add/protection/close. Extracted verbatim from server.ts.
import crypto from 'crypto';
import https from 'https';
import { isKeyValid } from './telegram-defaults.ts';
import { systemState, savePersistedState } from './runtime-state.ts';
import { recordClosedPosition, addBotLog } from './trade-recording.ts';
import { computeWorkingCapitalUsdt } from './wallet-math.ts';
import { resolveInstrumentForOrder } from './okx-instrument-registry.ts';
import {
  buildOkxV5Headers,
  buildOkxSetLeveragePayload,
  buildOkxMarketOrderPayload,
  buildOkxPostOnlyOrderPayload,
  buildOkxCancelOrderPayload,
  buildOkxAmendAlgoPayload,
  OKX_PRIMARY_API_BASE,
  isTransientOkxRetryable,
  convertBaseQtyToOkxContracts,
  convertOkxContractsToBaseQty,
  DEFAULT_OKX_SWAP_INSTRUMENTS,
  type OkxSwapInstrument,
  type OkxPositionMode,
} from './okx-exchange.ts';
import {
  generateDeterministicClOrdId,
  parseOkxOrderDetails,
  shouldLookupOrderBeforeRetry,
  evaluateProtectionSafety,
  type ExchangeOrderRecord,
} from './okx-execution-service.ts';
import {
  reconcileOkxLivePositions,
  normalizeOkxOpenPositions,
  buildOkxPositionDiff,
  mergeTerminalAndOkxPositionsSummary,
  type OkxPositionsHistoryRow,
  type NormalizedOkxOpenPosition,
} from './bot-engine-resilience.ts';
import {
  reconcileStartupState,
} from './trade-reconciliation.ts';
import {
  resolveInstrumentRules,
  toOkxSwapInstId,
  getOkxSwapInstrument,
  fetchOkxPublicJson,
  okxInstrumentRegistry,
  refreshOkxSwapInstrumentsCache,
  okxSwapInstrumentsCache,
} from './okx-market.ts';

// Real OKX V5 HMAC-SHA256 Base64 Live & Demo Execution Engine
export function areOkxKeysConfigured(): boolean {
  return (
    isKeyValid(process.env.OKX_API_KEY) &&
    isKeyValid(process.env.OKX_API_SECRET) &&
    isKeyValid(process.env.OKX_PASSPHRASE)
  );
}

function performHttpsJsonRequest(params: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}): Promise<{ status: number; json: any; rawText: string }> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(params.url);
    const reqHeaders: Record<string, string> = {
      'User-Agent': 'ZimaTrade/1.0',
      Connection: 'close',
      ...params.headers,
    };
    if (params.method === 'POST' && params.body !== undefined) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(params.body, 'utf8'));
    }

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: params.method,
        headers: reqHeaders,
        family: 4,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, rawText });
        });
      }
    );

    req.setTimeout(params.timeoutMs, () => {
      req.destroy(Object.assign(new Error(`HTTPS timeout (${params.timeoutMs}ms)`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => reject(err));

    if (params.method === 'POST' && params.body) {
      req.write(params.body, 'utf8');
    }
    req.end();
  });
}

export async function executeOkxPrivateRequest(params: {
  method: 'GET' | 'POST';
  requestPath: string;
  bodyObj?: Record<string, any>;
  timeoutMs?: number;
}): Promise<{ attempted: boolean; ok: boolean; data?: any; retMsg: string; rttMs: number }> {
  if (!areOkxKeysConfigured()) {
    return {
      attempted: false,
      ok: false,
      retMsg: 'OKX_API_KEY / OKX_API_SECRET / OKX_PASSPHRASE не заданы',
      rttMs: 0,
    };
  }

  const bodyStr = params.bodyObj ? JSON.stringify(params.bodyObj) : '';
  const retryDelaysMs = [0, 350, 700];
  let lastError = 'OKX network error';
  let lastRttMs = 120;

  for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
    if (retryDelaysMs[attempt] > 0) {
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
    }
    try {
      const headers = buildOkxV5Headers({
        apiKey: process.env.OKX_API_KEY!,
        secretKey: process.env.OKX_API_SECRET!,
        passphrase: process.env.OKX_PASSPHRASE!,
        method: params.method,
        requestPath: params.requestPath,
        body: bodyStr,
        isDemo: systemState.okxDemoTrading !== false,
      });

      const t0 = Date.now();
      const { status, json, rawText } = await performHttpsJsonRequest({
        url: `${OKX_PRIMARY_API_BASE}${params.requestPath}`,
        method: params.method,
        headers,
        body: params.method === 'POST' ? bodyStr : undefined,
        timeoutMs: params.timeoutMs || 6500,
      });
      const rttMs = Date.now() - t0;
      lastRttMs = rttMs;

      if (status >= 200 && status < 300 && json && json.code === '0') {
        systemState.pings.okx = Math.min(200, Math.max(10, rttMs));
        return { attempted: true, ok: true, data: json.data, retMsg: json.msg || 'OK', rttMs };
      }

      const firstItem = Array.isArray(json?.data) ? json.data[0] : null;
      const sMsg = firstItem?.sMsg || json?.msg || (rawText ? rawText.slice(0, 120) : `HTTP ${status}`);
      const sCode = firstItem?.sCode || json?.code || status;
      const detail = `[${sCode}] ${sMsg}`;
      lastError = detail;

      const retryable = isTransientOkxRetryable({
        status,
        code: sCode,
        msg: sMsg,
      });
      if (!retryable) {
        return { attempted: true, ok: false, data: json?.data, retMsg: detail, rttMs };
      }
    } catch (err: any) {
      const code = err?.code || err?.cause?.code || '';
      const msg = err?.cause?.message || err?.message || 'OKX network error';
      lastError = `${code ? `${code} ` : ''}${msg}`;

      if (!isTransientOkxRetryable({ netCode: code, msg })) {
        return { attempted: true, ok: false, retMsg: lastError, rttMs: lastRttMs };
      }
    }
  }

  return {
    attempted: true,
    ok: false,
    retMsg: `${lastError} (попыток: ${retryDelaysMs.length})`,
    rttMs: lastRttMs,
  };
}

export let okxMissingStreaks: Record<string, number> = {};

export async function syncOkxAccountState(options?: { forceReconcile?: boolean }): Promise<{
  ok: boolean;
  equityUsdt?: number;
  availUsdt?: number;
  posMode?: OkxPositionMode;
  acctLv?: string;
  positionsCount?: number;
  reconciledCount?: number;
  retMsg: string;
  rttMs?: number;
}> {
  if (!areOkxKeysConfigured()) {
    return { ok: false, retMsg: 'OKX ключи не настроены' };
  }

  const [balRes, cfgRes, posRes] = await Promise.all([
    executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/balance?ccy=USDT' }),
    executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/config' }),
    executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/positions?instType=SWAP' }),
  ]);

  if (!balRes.ok) {
    return { ok: false, retMsg: balRes.retMsg, rttMs: balRes.rttMs };
  }

  const balRoot = Array.isArray(balRes.data) ? balRes.data[0] : null;
  const usdtDetail = Array.isArray(balRoot?.details)
    ? balRoot.details.find((d: any) => d.ccy === 'USDT')
    : null;
  const equityUsdt = parseFloat(usdtDetail?.eq || balRoot?.totalEq || '0');
  const availUsdt = parseFloat(usdtDetail?.availEq || usdtDetail?.cashBal || '0');

  if (cfgRes.ok && Array.isArray(cfgRes.data) && cfgRes.data[0]) {
    if (cfgRes.data[0]?.posMode) {
      const pm = String(cfgRes.data[0].posMode);
      systemState.okxPosMode = pm === 'long_short_mode' ? 'long_short_mode' : 'net_mode';
    }
    if (cfgRes.data[0]?.acctLv) {
      systemState.okxAccountLevel = String(cfgRes.data[0].acctLv);
    }
  }

  const okxOpenPositions = Array.isArray(posRes.data)
    ? posRes.data.filter((p: any) => Math.abs(parseFloat(p.pos || '0')) > 0)
    : [];

  systemState.okxAccountEquityUsdt = Number(equityUsdt.toFixed(2));
  systemState.okxAvailableBalanceUsdt = Number(availUsdt.toFixed(2));
  systemState.okxLastSyncedAt = Date.now();
  if (posRes.ok && Array.isArray(posRes.data)) {
    systemState.okxCachedOpenPositions = normalizeOkxOpenPositions(
      okxOpenPositions,
      systemState.okxPosMode || 'net_mode'
    );
  }

  let reconciledCount = 0;
  if (
    posRes.ok &&
    Array.isArray(posRes.data) &&
    systemState.mode === 'LIVE' &&
    systemState.activeExchange === 'OKX'
  ) {
    let histItems: OkxPositionsHistoryRow[] | undefined;
    let okxOrderStates: Record<string, string> | undefined;
    const liveOkxPos = systemState.activePositions.filter((p) => p.mode === 'LIVE' && p.exchange === 'OKX');
    if (liveOkxPos.length > 0) {
      const normalizedOpen = normalizeOkxOpenPositions(okxOpenPositions, systemState.okxPosMode || 'net_mode');
      const openKeySet = new Set(normalizedOpen.map((o) => `${o.symbol}:${o.side}`));
      const hasAnyMissing = liveOkxPos.some((p) => !openKeySet.has(`${p.symbol}:${p.side}`));
      if (hasAnyMissing) {
        const [histRes, ordHistRes] = await Promise.all([
          executeOkxPrivateRequest({
            method: 'GET',
            requestPath: '/api/v5/account/positions-history?instType=SWAP&limit=30',
          }).catch(() => ({ ok: false, data: null })),
          executeOkxPrivateRequest({
            method: 'GET',
            requestPath: '/api/v5/trade/orders-history?instType=SWAP&limit=30',
          }).catch(() => ({ ok: false, data: null })),
        ]);
        if (histRes.ok && Array.isArray(histRes.data)) {
          histItems = histRes.data;
        }
        if (ordHistRes.ok && Array.isArray(ordHistRes.data)) {
          okxOrderStates = {};
          for (const ord of ordHistRes.data) {
            const ordId = String(ord?.ordId || '').trim();
            const state = String(ord?.state || '').trim();
            if (ordId && state) {
              okxOrderStates[ordId] = state;
            }
          }
        }
      }
    }

    const rec = reconcileOkxLivePositions({
      activePositions: systemState.activePositions,
      okxOpenPositions,
      okxPosMode: systemState.okxPosMode || 'net_mode',
      okxPositionsHistory: histItems,
      okxOrderStates,
      previousMissingStreaks: okxMissingStreaks,
      minConsecutiveMisses: options?.forceReconcile ? 1 : 2,
      gracePeriodMs: 90_000,
    });
    okxMissingStreaks = rec.updatedStreaks;

    // Sync mark prices onto live open positions when available
    for (const p of systemState.activePositions) {
      const liveMark = rec.syncedMarkPrices[p.symbol];
      if (liveMark && liveMark > 0) {
        p.currentPrice = liveMark;
        const dirSign = p.side === 'LONG' ? 1 : -1;
        p.unrealizedPnl = Number(((liveMark - p.entryVwap) * dirSign * p.qty).toFixed(2));
      }
    }

    if (rec.orphanedPositions.length > 0) {
      const historyList = Array.isArray(histItems) ? histItems : [];

      for (const orphan of rec.orphanedPositions) {
        const idx = systemState.activePositions.findIndex((p) => p.id === orphan.id);
        if (idx === -1) continue;
        const removed = systemState.activePositions.splice(idx, 1)[0];

        const okxInstId = toOkxSwapInstId(removed.symbol);
        const histMatch = historyList.find((h) => {
          if (String(h?.instId || '').toUpperCase() !== okxInstId) return false;
          const uTime = Number(h?.uTime || 0);
          if (!Number.isFinite(uTime) || uTime <= 0) return false;
          return removed.openedAt ? uTime >= removed.openedAt + 5_000 : true;
        });
        const histClosePx = parseFloat(String(histMatch?.closeAvgPx || '0'));
        const exitPrice =
          Number.isFinite(histClosePx) && histClosePx > 0
            ? histClosePx
            : Number(removed.currentPrice) || Number(removed.entryVwap);

        const dirSign = removed.side === 'LONG' ? 1 : -1;
        const estGross = (exitPrice - removed.entryVwap) * dirSign * Number(removed.qty || 0);
        const estFees = (Number(removed.entryVwap || 0) + exitPrice) * Number(removed.qty || 0) * 0.0005;
        const exitReason: 'TP_HIT' | 'SL_HIT' = estGross - estFees > 0 ? 'TP_HIT' : 'SL_HIT';
        const okxReportedPnl = parseFloat(String(histMatch?.pnl ?? ''));
        const tradeRecord = recordClosedPosition(removed, exitPrice, exitReason, {
          exitType: 'EXCHANGE_RECONCILE',
          exchangeFillPrice: Number.isFinite(histClosePx) && histClosePx > 0 ? histClosePx : undefined,
          okxReportedPnlUsdt: Number.isFinite(okxReportedPnl) ? okxReportedPnl : undefined,
        });
        if (
          typeof tradeRecord.pnlDiscrepancyUsdt === 'number' &&
          Math.abs(tradeRecord.pnlDiscrepancyUsdt) >= Math.max(0.05, Math.abs(tradeRecord.okxReportedPnlUsdt || 0) * 0.1)
        ) {
          addBotLog({
            botId: 'system',
            botName: 'Сверка PnL OKX',
            action: 'RISK_GUARD',
            symbol: removed.symbol,
            side: removed.side,
            price: exitPrice,
            pnl: tradeRecord.pnlDiscrepancyUsdt,
            message: `Расхождение PnL по ${removed.symbol}: локально ${tradeRecord.netPnlUsdt} USDT, OKX ${tradeRecord.okxReportedPnlUsdt} USDT (разница ${tradeRecord.pnlDiscrepancyUsdt} USDT).`,
            rttMs: systemState.pings.okx,
          });
        }
        reconciledCount += 1;

        addBotLog({
          botId: removed.botId || 'system',
          botName: removed.botName || 'Синхронизация OKX',
          action: tradeRecord.exitReason,
          symbol: removed.symbol,
          side: removed.side,
          price: exitPrice,
          pnl: tradeRecord.netPnlUsdt,
          message: `Авто-сверка OKX: позиция ${removed.side} ${removed.symbol} подтверждена закрытой в истории OKX (выход $${exitPrice}). Слот освобождён, итог: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT.`,
          rttMs: balRes.rttMs || systemState.pings.okx,
        });
      }

      if (reconciledCount > 0) {
        savePersistedState();
      }
    }
  }

  if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX' && equityUsdt > 0 && systemState.okxAccountLevel !== '1') {
    systemState.capitalUsdt = computeWorkingCapitalUsdt({
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      exchangeEquityUsdt: equityUsdt,
      fallbackCapitalUsdt: systemState.capitalUsdt,
      capitalCapUsdt: systemState.tradingCapitalCapUsdt,
    });
  }

  // Refresh startup/live reconciliation phase & ORPHANED symbol lock map (never auto-close stray exchange positions)
  if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX') {
    const recStartup = reconcileStartupState({
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      okxKeysConfigured: areOkxKeysConfigured(),
      okxSyncOk: posRes.ok,
      instrumentCatalogVerified: okxInstrumentRegistry.lastRefreshOk,
      activePositions: systemState.activePositions,
      okxOpenPositions: systemState.okxCachedOpenPositions || [],
    });
    systemState.orphanedSymbols = recStartup.blockedSymbols;
    if (systemState.runtimePhase !== 'READY' && recStartup.nextPhase === 'READY') {
      systemState.runtimePhase = 'READY';
      systemState.lastRecoveryAt = Date.now();
      systemState.systemRecoveryLog.unshift(recStartup.logEntry);
      if (systemState.systemRecoveryLog.length > 40) systemState.systemRecoveryLog.pop();
    } else if (!posRes.ok && systemState.runtimePhase === 'RECOVERY') {
      systemState.runtimePhase = 'DEGRADED';
    }
  } else {
    systemState.orphanedSymbols = [];
    systemState.runtimePhase = 'READY';
  }

  return {
    ok: true,
    equityUsdt: systemState.okxAccountEquityUsdt,
    availUsdt: systemState.okxAvailableBalanceUsdt,
    posMode: systemState.okxPosMode,
    acctLv: systemState.okxAccountLevel,
    positionsCount: okxOpenPositions.length,
    reconciledCount,
    retMsg: 'OK',
    rttMs: balRes.rttMs,
  };
}

export async function runStartupReconciliation(): Promise<void> {
  if (systemState.mode !== 'LIVE' || systemState.activeExchange !== 'OKX') {
    systemState.runtimePhase = 'READY';
    systemState.orphanedSymbols = [];
    systemState.lastRecoveryAt = Date.now();
    return;
  }

  systemState.runtimePhase = 'RECOVERY';
  const catalogOk = await refreshOkxSwapInstrumentsCache(true).catch(() => false);
  const syncRes = areOkxKeysConfigured()
    ? await syncOkxAccountState({ forceReconcile: true }).catch(() => ({ ok: false, retMsg: 'Sync exception' }))
    : { ok: false, retMsg: 'OKX keys missing' };

  const verdict = reconcileStartupState({
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
    okxKeysConfigured: areOkxKeysConfigured(),
    okxSyncOk: Boolean(syncRes.ok),
    instrumentCatalogVerified: Boolean(catalogOk || okxInstrumentRegistry.lastRefreshOk),
    activePositions: systemState.activePositions,
    okxOpenPositions: systemState.okxCachedOpenPositions || [],
  });

  systemState.runtimePhase = verdict.nextPhase;
  systemState.orphanedSymbols = verdict.blockedSymbols;
  systemState.lastRecoveryAt = Date.now();
  systemState.systemRecoveryLog.unshift(verdict.logEntry);
  if (systemState.systemRecoveryLog.length > 40) systemState.systemRecoveryLog.pop();

  if (verdict.orphanedExchangePositions.length > 0) {
    addBotLog({
      botId: 'system',
      botName: 'Startup Reconciliation',
      action: 'RISK_GUARD',
      symbol: verdict.blockedSymbols.join(','),
      message: `На старте обнаружены ORPHANED позиции на OKX (${verdict.blockedSymbols.join(', ')}). Авто-закрытие отключено, новые входы по этим парам заблокированы до ручной сверки.`,
      rttMs: systemState.pings.okx,
    });
  }
  savePersistedState();
}

async function fetchOkxPendingAlgos(symbolOrInstId: string): Promise<Array<{ instId: string; algoId: string }>> {
  const instId = toOkxSwapInstId(symbolOrInstId);
  const found = new Map<string, { instId: string; algoId: string }>();
  for (const ordType of ['oco', 'conditional'] as const) {
    const res = await executeOkxPrivateRequest({
      method: 'GET',
      requestPath: `/api/v5/trade/orders-algo-pending?instType=SWAP&instId=${encodeURIComponent(instId)}&ordType=${ordType}`,
    });
    if (res.ok && Array.isArray(res.data)) {
      for (const a of res.data) {
        const algoId = String(a?.algoId || '').trim();
        if (algoId) {
          found.set(algoId, { instId: String(a?.instId || instId), algoId });
        }
      }
    }
  }
  return Array.from(found.values());
}

export async function cancelAllOkxPendingAlgos(symbolOrInstId: string, knownAlgoId?: string): Promise<number> {
  const instId = toOkxSwapInstId(symbolOrInstId);
  const algos = await fetchOkxPendingAlgos(instId);
  if (knownAlgoId && !algos.some((a) => a.algoId === knownAlgoId)) {
    algos.unshift({ instId, algoId: knownAlgoId });
  }
  if (algos.length === 0) return 0;

  let cancelled = 0;
  for (let i = 0; i < algos.length; i += 10) {
    const batch = algos.slice(i, i + 10);
    const res = await executeOkxPrivateRequest({
      method: 'POST',
      requestPath: '/api/v5/trade/cancel-algos',
      bodyObj: batch as any,
    }).catch(() => ({ ok: false, data: null }));
    if (res.ok) {
      cancelled += batch.length;
    }
  }
  return cancelled;
}

async function fetchOkxPendingAlgoId(symbol: string): Promise<string | undefined> {
  const algos = await fetchOkxPendingAlgos(symbol);
  return algos[0]?.algoId;
}

async function queryOkxOrderByClientOrOrderId(params: {
  symbol: string;
  ordId?: string;
  clOrdId?: string;
}): Promise<any | null> {
  const instId = toOkxSwapInstId(params.symbol);
  const queryParts = [`instId=${encodeURIComponent(instId)}`];
  if (params.ordId) {
    queryParts.push(`ordId=${encodeURIComponent(params.ordId)}`);
  } else if (params.clOrdId) {
    queryParts.push(`clOrdId=${encodeURIComponent(params.clOrdId)}`);
  } else {
    return null;
  }
  const res = await executeOkxPrivateRequest({
    method: 'GET',
    requestPath: `/api/v5/trade/order?${queryParts.join('&')}`,
  }).catch(() => ({ ok: false, data: null }));
  if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
    return res.data[0];
  }
  return null;
}

export async function executeRealOkxLiveEntry(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  baseQty: number;
  leverage: number;
  slPrice?: number;
  tpPrice?: number;
  priceDecimals?: number;
  strategyId?: string;
  virtualPortfolioId?: string;
  executionMode?: 'POST_ONLY_MAKER' | 'MARKET';
  limitPrice?: number;
  maxWaitMs?: number;
  expectedFeeSavingsBps?: number;
}): Promise<{
  attempted: boolean;
  ok: boolean;
  orderId?: string;
  clientOrderId?: string;
  algoId?: string;
  contractsSz?: string;
  executedBaseQty: number;
  averageFillPrice?: number;
  feeUsdt?: number;
  protectionVerified?: boolean;
  filledAsMaker?: boolean;
  executionModeUsed?: 'POST_ONLY_MAKER' | 'MARKET';
  retMsg: string;
}> {
  if (!areOkxKeysConfigured()) {
    return { attempted: false, ok: false, executedBaseQty: 0, retMsg: 'OKX ключи не заданы' };
  }
  await refreshOkxSwapInstrumentsCache(false);
  const strictInst = resolveInstrumentForOrder({
    state: okxInstrumentRegistry,
    symbol: params.symbol,
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
  });
  if (!strictInst.ok || !strictInst.instrument) {
    return {
      attempted: false,
      ok: false,
      executedBaseQty: 0,
      retMsg: strictInst.reason || `Спецификация OKX для ${params.symbol} не подтверждена`,
    };
  }
  const inst = strictInst.instrument;
  const conv = convertBaseQtyToOkxContracts(params.baseQty, inst);
  if (!conv.ok) {
    return { attempted: false, ok: false, executedBaseQty: 0, retMsg: conv.reason || 'Конвертация контрактов OKX не удалась' };
  }

  if (!systemState.makerExecutionStats) {
    systemState.makerExecutionStats = {
      makerFillsCount: 0,
      takerFallbacksCount: 0,
      directMarketCount: 0,
      estimatedFeeSavedUsdt: 0,
    };
  }

  // 1. Ensure isolated leverage on OKX SWAP
  const levPayload = buildOkxSetLeveragePayload({
    symbol: params.symbol,
    leverage: params.leverage,
    side: params.side,
    posMode: systemState.okxPosMode || 'net_mode',
  });
  const levRes = await executeOkxPrivateRequest({
    method: 'POST',
    requestPath: '/api/v5/account/set-leverage',
    bodyObj: levPayload,
  });
  if (!levRes.ok) {
    return {
      attempted: true,
      ok: false,
      executedBaseQty: 0,
      retMsg: `OKX set-leverage: ${levRes.retMsg}`,
    };
  }

  // 2. Smart Execution: Optional Post-Only Maker limit entry (0.02% fee) with timed cancel & Market fallback (0.05%)
  const createdTs = Date.now();
  let clOrdId = generateDeterministicClOrdId('zt');
  let orderId: string | undefined;
  let filledAsMaker = false;
  let makerPartialBaseQty = 0;
  let makerPartialAvgPx = 0;
  let makerPartialFee = 0;
  let remainingContractsSz = conv.contractsSz;
  let shouldRunMarketOrder = true;
  let usedFallback = false;

  if (params.executionMode === 'POST_ONLY_MAKER' && params.limitPrice && params.limitPrice > 0) {
    const makerClOrdId = generateDeterministicClOrdId('zm');
    const makerAttachAlgoClOrdId = generateDeterministicClOrdId('za');
    const makerPayload = buildOkxPostOnlyOrderPayload({
      symbol: params.symbol,
      side: params.side,
      contractsSz: conv.contractsSz,
      limitPrice: params.limitPrice,
      slTriggerPrice: params.slPrice,
      tpTriggerPrice: params.tpPrice,
      priceDecimals: params.priceDecimals ?? 4,
      clOrdId: makerClOrdId,
      attachAlgoClOrdId: makerAttachAlgoClOrdId,
      posMode: systemState.okxPosMode || 'net_mode',
    });

    const makerRes = await executeOkxPrivateRequest({
      method: 'POST',
      requestPath: '/api/v5/trade/order',
      bodyObj: makerPayload,
    });
    const mItem = Array.isArray(makerRes.data) ? makerRes.data[0] : null;
    const makerOrdId = mItem?.ordId ? String(mItem.ordId) : undefined;

    if (makerRes.ok && (!mItem || mItem.sCode === '0') && makerOrdId) {
      const waitDeadline = Date.now() + Math.min(3500, Math.max(1200, params.maxWaitMs || 3000));
      let makerFill = parseOkxOrderDetails({
        orderRow: null,
        instrument: inst,
        requestedBaseQty: conv.actualBaseQty,
      });

      while (Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 700));
        const row = await queryOkxOrderByClientOrOrderId({
          symbol: params.symbol,
          ordId: makerOrdId,
          clOrdId: makerClOrdId,
        });
        if (row) {
          makerFill = parseOkxOrderDetails({
            orderRow: row,
            instrument: inst,
            requestedBaseQty: conv.actualBaseQty,
          });
          if (makerFill.state === 'filled') {
            break;
          }
          if (makerFill.isTerminal && !makerFill.hasAnyFill) {
            break;
          }
        }
      }

      if (makerFill.state !== 'filled' && !makerFill.isTerminal) {
        await executeOkxPrivateRequest({
          method: 'POST',
          requestPath: '/api/v5/trade/cancel-order',
          bodyObj: buildOkxCancelOrderPayload({
            symbol: params.symbol,
            ordId: makerOrdId,
            clOrdId: makerClOrdId,
          }),
        }).catch(() => null);

        const finalRow = await queryOkxOrderByClientOrOrderId({
          symbol: params.symbol,
          ordId: makerOrdId,
          clOrdId: makerClOrdId,
        });
        if (finalRow) {
          makerFill = parseOkxOrderDetails({
            orderRow: finalRow,
            instrument: inst,
            requestedBaseQty: conv.actualBaseQty,
          });
        }
      }

      if (makerFill.state === 'filled' && makerFill.filledBaseQty > 0) {
        shouldRunMarketOrder = false;
        filledAsMaker = true;
        orderId = makerOrdId;
        clOrdId = makerClOrdId;
        const estNotional = (makerFill.avgPx || params.limitPrice) * makerFill.filledBaseQty;
        systemState.makerExecutionStats.makerFillsCount += 1;
        systemState.makerExecutionStats.estimatedFeeSavedUsdt = Number(
          (systemState.makerExecutionStats.estimatedFeeSavedUsdt + estNotional * 0.0003).toFixed(4)
        );

        let algoId = (await fetchOkxPendingAlgoId(params.symbol)) || undefined;
        let fallbackSlConfirmed = false;
        if (!algoId && params.slPrice && params.slPrice > 0) {
          const slSide = params.side === 'LONG' ? 'sell' : 'buy';
          const prec = params.priceDecimals ?? 4;
          const standaloneSl = await executeOkxPrivateRequest({
            method: 'POST',
            requestPath: '/api/v5/trade/order-algo',
            bodyObj: {
              instId: toOkxSwapInstId(params.symbol),
              tdMode: 'isolated',
              side: slSide,
              ordType: 'conditional',
              sz: conv.contractsSz,
              reduceOnly: true,
              slTriggerPx: Number(params.slPrice).toFixed(prec),
              slOrdPx: '-1',
              slTriggerPxType: 'mark',
              ...(systemState.okxPosMode === 'long_short_mode'
                ? { posSide: params.side === 'LONG' ? 'long' : 'short' }
                : {}),
            },
          }).catch(() => ({ ok: false, data: null }));
          const slItem = Array.isArray(standaloneSl.data) ? standaloneSl.data[0] : null;
          if (standaloneSl.ok && slItem?.algoId) {
            algoId = String(slItem.algoId);
            fallbackSlConfirmed = true;
          }
        }
        const protVerdict = evaluateProtectionSafety({
          filledBaseQty: makerFill.filledBaseQty,
          algoId: algoId || null,
          fallbackSlOrderConfirmed: fallbackSlConfirmed,
        });
        const orderRec: ExchangeOrderRecord = {
          clientOrderId: makerClOrdId,
          exchangeOrderId: makerOrdId,
          strategyId: params.strategyId || 'unknown',
          virtualPortfolioId: params.virtualPortfolioId || params.strategyId || 'default',
          symbol: params.symbol,
          side: params.side,
          requestedQty: conv.actualBaseQty,
          filledQty: makerFill.filledBaseQty,
          averageFillPrice: makerFill.avgPx || params.limitPrice,
          fee: makerFill.feeUsdt,
          status: 'FILLED',
          createdAt: createdTs,
          updatedAt: Date.now(),
          protectionAlgoId: algoId || null,
          protectionVerified: protVerdict.protectionVerified,
        };
        systemState.exchangeOrders.unshift(orderRec);
        if (systemState.exchangeOrders.length > 200) systemState.exchangeOrders.pop();

        return {
          attempted: true,
          ok: true,
          orderId: makerOrdId,
          clientOrderId: makerClOrdId,
          algoId,
          contractsSz: conv.contractsSz,
          executedBaseQty: makerFill.filledBaseQty,
          averageFillPrice: makerFill.avgPx || params.limitPrice,
          feeUsdt: makerFill.feeUsdt,
          protectionVerified: protVerdict.protectionVerified,
          filledAsMaker: true,
          executionModeUsed: 'POST_ONLY_MAKER',
          retMsg: 'OK (Post-Only Maker)',
        };
      } else if (makerFill.hasAnyFill && makerFill.filledBaseQty > 0) {
        makerPartialBaseQty = makerFill.filledBaseQty;
        makerPartialAvgPx = makerFill.avgPx || params.limitPrice;
        makerPartialFee = makerFill.feeUsdt;
        const remBase = Math.max(0, conv.actualBaseQty - makerPartialBaseQty);
        const remConv = convertBaseQtyToOkxContracts(remBase, inst);
        if (!remConv.ok) {
          shouldRunMarketOrder = false;
          filledAsMaker = true;
          orderId = makerOrdId;
          clOrdId = makerClOrdId;
          const estNotional = makerPartialAvgPx * makerPartialBaseQty;
          systemState.makerExecutionStats.makerFillsCount += 1;
          systemState.makerExecutionStats.estimatedFeeSavedUsdt = Number(
            (systemState.makerExecutionStats.estimatedFeeSavedUsdt + estNotional * 0.0003).toFixed(4)
          );
          let algoId = (await fetchOkxPendingAlgoId(params.symbol)) || undefined;
          let fallbackSlConfirmed = false;
          const partialConv = convertBaseQtyToOkxContracts(makerPartialBaseQty, inst);
          const partialContractsSz = partialConv.ok
            ? partialConv.contractsSz
            : String(makerFill.filledContracts || conv.contractsSz);
          if (!algoId && params.slPrice && params.slPrice > 0) {
            const slSide = params.side === 'LONG' ? 'sell' : 'buy';
            const prec = params.priceDecimals ?? 4;
            const standaloneSl = await executeOkxPrivateRequest({
              method: 'POST',
              requestPath: '/api/v5/trade/order-algo',
              bodyObj: {
                instId: toOkxSwapInstId(params.symbol),
                tdMode: 'isolated',
                side: slSide,
                ordType: 'conditional',
                sz: partialContractsSz,
                reduceOnly: true,
                slTriggerPx: Number(params.slPrice).toFixed(prec),
                slOrdPx: '-1',
                slTriggerPxType: 'mark',
                ...(systemState.okxPosMode === 'long_short_mode'
                  ? { posSide: params.side === 'LONG' ? 'long' : 'short' }
                  : {}),
              },
            }).catch(() => ({ ok: false, data: null }));
            const slItem = Array.isArray(standaloneSl.data) ? standaloneSl.data[0] : null;
            if (standaloneSl.ok && slItem?.algoId) {
              algoId = String(slItem.algoId);
              fallbackSlConfirmed = true;
            }
          }
          const protVerdict = evaluateProtectionSafety({
            filledBaseQty: makerPartialBaseQty,
            algoId: algoId || null,
            fallbackSlOrderConfirmed: fallbackSlConfirmed,
          });
          if (protVerdict.blockFurtherRiskExpansion && !systemState.unverifiedProtectionSymbols.includes(params.symbol)) {
            systemState.unverifiedProtectionSymbols.push(params.symbol);
          }
          const orderRec: ExchangeOrderRecord = {
            clientOrderId: makerClOrdId,
            exchangeOrderId: makerOrdId,
            strategyId: params.strategyId || 'unknown',
            virtualPortfolioId: params.virtualPortfolioId || params.strategyId || 'default',
            symbol: params.symbol,
            side: params.side,
            requestedQty: conv.actualBaseQty,
            filledQty: makerPartialBaseQty,
            averageFillPrice: makerPartialAvgPx,
            fee: makerPartialFee,
            status: 'PARTIALLY_FILLED',
            createdAt: createdTs,
            updatedAt: Date.now(),
            protectionAlgoId: algoId || null,
            protectionVerified: protVerdict.protectionVerified,
          };
          systemState.exchangeOrders.unshift(orderRec);
          if (systemState.exchangeOrders.length > 200) systemState.exchangeOrders.pop();
          return {
            attempted: true,
            ok: true,
            orderId: makerOrdId,
            clientOrderId: makerClOrdId,
            algoId,
            contractsSz: partialContractsSz,
            executedBaseQty: makerPartialBaseQty,
            averageFillPrice: makerPartialAvgPx,
            feeUsdt: makerPartialFee,
            protectionVerified: protVerdict.protectionVerified,
            filledAsMaker: true,
            executionModeUsed: 'POST_ONLY_MAKER',
            retMsg: 'OK (Partial Post-Only Maker)',
          };
        }
        remainingContractsSz = remConv.contractsSz;
        usedFallback = true;
      } else {
        usedFallback = true;
      }
    } else {
      usedFallback = true;
    }

    if (shouldRunMarketOrder && usedFallback) {
      systemState.makerExecutionStats.takerFallbacksCount += 1;
    }
  } else {
    systemState.makerExecutionStats.directMarketCount += 1;
  }

  // 2b. Place Market Entry with deterministic clOrdId + attached Algo SL/TP
  clOrdId = generateDeterministicClOrdId('zt');
  const attachAlgoClOrdId = generateDeterministicClOrdId('za');
  const orderPayload = buildOkxMarketOrderPayload({
    symbol: params.symbol,
    side: params.side,
    contractsSz: remainingContractsSz,
    slTriggerPrice: params.slPrice,
    tpTriggerPrice: params.tpPrice,
    priceDecimals: params.priceDecimals ?? 4,
    clOrdId,
    attachAlgoClOrdId,
    posMode: systemState.okxPosMode || 'net_mode',
  });

  const ordRes = await executeOkxPrivateRequest({
    method: 'POST',
    requestPath: '/api/v5/trade/order',
    bodyObj: orderPayload,
  });

  let item = Array.isArray(ordRes.data) ? ordRes.data[0] : null;
  orderId = item?.ordId ? String(item.ordId) : undefined;

  // Idempotent timeout recovery: lookup original order by clOrdId before retrying or marking failed
  if ((!ordRes.ok || (item && item.sCode !== '0')) && shouldLookupOrderBeforeRetry({ submitOk: ordRes.ok, errorMsg: item?.sMsg || ordRes.retMsg })) {
    const recoveredRow = await queryOkxOrderByClientOrOrderId({ symbol: params.symbol, clOrdId });
    if (recoveredRow && recoveredRow.ordId) {
      orderId = String(recoveredRow.ordId);
      item = { ordId: orderId, sCode: '0', sMsg: '' };
    }
  }

  if (!orderId && (!ordRes.ok || (item && item.sCode !== '0'))) {
    const rejectReason = item?.sMsg || ordRes.retMsg;
    const rejectedRec: ExchangeOrderRecord = {
      clientOrderId: clOrdId,
      exchangeOrderId: null,
      strategyId: params.strategyId || 'unknown',
      virtualPortfolioId: params.virtualPortfolioId || params.strategyId || 'default',
      symbol: params.symbol,
      side: params.side,
      requestedQty: conv.actualBaseQty,
      filledQty: 0,
      averageFillPrice: 0,
      fee: 0,
      status: shouldLookupOrderBeforeRetry({ submitOk: ordRes.ok, errorMsg: rejectReason })
        ? 'AMBIGUOUS_TIMEOUT'
        : 'REJECTED',
      createdAt: createdTs,
      updatedAt: Date.now(),
      cancelReason: rejectReason,
      protectionVerified: false,
    };
    systemState.exchangeOrders.unshift(rejectedRec);
    if (systemState.exchangeOrders.length > 200) systemState.exchangeOrders.pop();
    return {
      attempted: true,
      ok: false,
      clientOrderId: clOrdId,
      executedBaseQty: 0,
      retMsg: rejectReason,
    };
  }

  // 3. Query /api/v5/trade/order to confirm actual exchange fill (`accFillSz`, `avgPx`, `fee`)
  let parsedFill = parseOkxOrderDetails({
    orderRow: null,
    instrument: inst,
    requestedBaseQty: conv.actualBaseQty,
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
    const orderRow = await queryOkxOrderByClientOrOrderId({
      symbol: params.symbol,
      ordId: orderId,
      clOrdId,
    });
    if (orderRow) {
      parsedFill = parseOkxOrderDetails({
        orderRow,
        instrument: inst,
        requestedBaseQty: conv.actualBaseQty,
      });
      if (parsedFill.isTerminal || parsedFill.hasAnyFill) {
        break;
      }
    }
  }

  const confirmedQty = parsedFill.found ? parsedFill.filledBaseQty : 0;
  if (parsedFill.found && confirmedQty <= 0 && parsedFill.isTerminal && makerPartialBaseQty <= 0) {
    const canceledRec: ExchangeOrderRecord = {
      clientOrderId: clOrdId,
      exchangeOrderId: orderId || null,
      strategyId: params.strategyId || 'unknown',
      virtualPortfolioId: params.virtualPortfolioId || params.strategyId || 'default',
      symbol: params.symbol,
      side: params.side,
      requestedQty: conv.actualBaseQty,
      filledQty: 0,
      averageFillPrice: 0,
      fee: 0,
      status: 'CANCELED',
      createdAt: createdTs,
      updatedAt: Date.now(),
      cancelReason: `OKX order ${parsedFill.state} with 0 accFillSz`,
      protectionVerified: false,
    };
    systemState.exchangeOrders.unshift(canceledRec);
    if (systemState.exchangeOrders.length > 200) systemState.exchangeOrders.pop();
    return {
      attempted: true,
      ok: false,
      orderId,
      clientOrderId: clOrdId,
      executedBaseQty: 0,
      retMsg: `OKX ордер отменён без исполнения (state=${parsedFill.state})`,
    };
  }

  const mktExecutedQty = confirmedQty > 0 ? confirmedQty : conv.actualBaseQty - makerPartialBaseQty;
  const finalExecutedBaseQty = Number((makerPartialBaseQty + Math.max(0, mktExecutedQty)).toFixed(8));
  const blendedAvgPx =
    makerPartialBaseQty > 0 && makerPartialAvgPx > 0 && parsedFill.avgPx > 0
      ? Number(
          (
            (makerPartialAvgPx * makerPartialBaseQty + parsedFill.avgPx * mktExecutedQty) /
            Math.max(1e-8, finalExecutedBaseQty)
          ).toFixed(params.priceDecimals ?? 4)
        )
      : parsedFill.avgPx || makerPartialAvgPx || 0;
  const totalFeeUsdt = Number((makerPartialFee + parsedFill.feeUsdt).toFixed(6));

  // 4. Verify protective Algo SL exists on OKX; unify split-fill protection or attach standalone conditional SL if missing
  let algoId = (await fetchOkxPendingAlgoId(params.symbol)) || undefined;
  let fallbackSlConfirmed = false;
  if ((makerPartialBaseQty > 0 || !algoId) && params.slPrice && params.slPrice > 0) {
    if (makerPartialBaseQty > 0) {
      await cancelAllOkxPendingAlgos(toOkxSwapInstId(params.symbol)).catch(() => 0);
      algoId = undefined;
    }
    const slSide = params.side === 'LONG' ? 'sell' : 'buy';
    const prec = params.priceDecimals ?? 4;
    const totalConv = convertBaseQtyToOkxContracts(finalExecutedBaseQty, inst);
    const totalSz = totalConv.ok ? totalConv.contractsSz : conv.contractsSz;
    const hasTp = Boolean(params.tpPrice && params.tpPrice > 0);
    const unifiedProto = hasTp
      ? await executeOkxPrivateRequest({
          method: 'POST',
          requestPath: '/api/v5/trade/order-algo',
          bodyObj: {
            instId: toOkxSwapInstId(params.symbol),
            tdMode: 'isolated',
            side: slSide,
            ordType: 'oco',
            sz: totalSz,
            reduceOnly: true,
            slTriggerPx: Number(params.slPrice).toFixed(prec),
            slOrdPx: '-1',
            slTriggerPxType: 'mark',
            tpTriggerPx: Number(params.tpPrice).toFixed(prec),
            tpOrdPx: '-1',
            tpTriggerPxType: 'mark',
            ...(systemState.okxPosMode === 'long_short_mode'
              ? { posSide: params.side === 'LONG' ? 'long' : 'short' }
              : {}),
          },
        }).catch(() => ({ ok: false, data: null }))
      : null;
    const ocoItem = unifiedProto && Array.isArray(unifiedProto.data) ? unifiedProto.data[0] : null;
    if (unifiedProto?.ok && ocoItem?.algoId) {
      algoId = String(ocoItem.algoId);
      fallbackSlConfirmed = true;
    } else {
      const standaloneSl = await executeOkxPrivateRequest({
        method: 'POST',
        requestPath: '/api/v5/trade/order-algo',
        bodyObj: {
          instId: toOkxSwapInstId(params.symbol),
          tdMode: 'isolated',
          side: slSide,
          ordType: 'conditional',
          sz: totalSz,
          reduceOnly: true,
          slTriggerPx: Number(params.slPrice).toFixed(prec),
          slOrdPx: '-1',
          slTriggerPxType: 'mark',
          ...(systemState.okxPosMode === 'long_short_mode'
            ? { posSide: params.side === 'LONG' ? 'long' : 'short' }
            : {}),
        },
      }).catch(() => ({ ok: false, data: null }));
      const slItem = Array.isArray(standaloneSl.data) ? standaloneSl.data[0] : null;
      if (standaloneSl.ok && slItem?.algoId) {
        algoId = String(slItem.algoId);
        fallbackSlConfirmed = true;
      }
    }
  }

  const protVerdict = evaluateProtectionSafety({
    filledBaseQty: finalExecutedBaseQty,
    algoId: algoId || null,
    fallbackSlOrderConfirmed: fallbackSlConfirmed,
  });

  if (protVerdict.blockFurtherRiskExpansion) {
    if (!systemState.unverifiedProtectionSymbols.includes(params.symbol)) {
      systemState.unverifiedProtectionSymbols.push(params.symbol);
    }
    addBotLog({
      botId: params.strategyId || 'system',
      botName: 'OKX Execution Safety',
      action: 'RISK_GUARD',
      symbol: params.symbol,
      side: params.side,
      price: blendedAvgPx || undefined,
      message: `ВНИМАНИЕ: Защитный Stop-Loss по ${params.symbol} не подтверждён на OKX после исполнения! Дальнейшее наращивание риска заблокировано.`,
      rttMs: systemState.pings.okx,
    });
  }

  const orderStatus: ExchangeOrderRecord['status'] =
    parsedFill.found && parsedFill.state === 'partially_filled' ? 'PARTIALLY_FILLED' : 'FILLED';

  const orderRec: ExchangeOrderRecord = {
    clientOrderId: clOrdId,
    exchangeOrderId: orderId || clOrdId,
    strategyId: params.strategyId || 'unknown',
    virtualPortfolioId: params.virtualPortfolioId || params.strategyId || 'default',
    symbol: params.symbol,
    side: params.side,
    requestedQty: conv.actualBaseQty,
    filledQty: finalExecutedBaseQty,
    averageFillPrice: blendedAvgPx,
    fee: totalFeeUsdt,
    status: orderStatus,
    createdAt: createdTs,
    updatedAt: Date.now(),
    protectionAlgoId: algoId || null,
    protectionVerified: protVerdict.protectionVerified,
  };
  systemState.exchangeOrders.unshift(orderRec);
  if (systemState.exchangeOrders.length > 200) systemState.exchangeOrders.pop();

  return {
    attempted: true,
    ok: true,
    orderId: orderId || clOrdId,
    clientOrderId: clOrdId,
    algoId,
    contractsSz: conv.contractsSz,
    executedBaseQty: finalExecutedBaseQty,
    averageFillPrice: blendedAvgPx || undefined,
    feeUsdt: totalFeeUsdt,
    protectionVerified: protVerdict.protectionVerified,
    filledAsMaker,
    executionModeUsed: 'MARKET',
    retMsg: 'OK',
  };
}

async function executeRealOkxLiveAddQty(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  addedBaseQty: number;
}): Promise<{ attempted: boolean; ok: boolean; orderId?: string; executedBaseQty: number; retMsg: string }> {
  // Stage 3 hard guard: DCA=OFF completely disables adding size to losing/existing positions
  return {
    attempted: false,
    ok: false,
    executedBaseQty: 0,
    retMsg: `DCA_DISABLED_BY_SYSTEM_POLICY (${params.symbol})`,
  };
}

export async function updateOkxLivePositionProtection(params: {
  symbol: string;
  algoId?: string;
  slPrice?: number;
  tpPrice?: number;
  priceDecimals?: number;
}): Promise<{ ok: boolean; algoId?: string; retMsg: string }> {
  if (!areOkxKeysConfigured()) {
    return { ok: false, retMsg: 'OKX ключи не заданы' };
  }
  let targetAlgoId = params.algoId || (await fetchOkxPendingAlgoId(params.symbol));
  if (!targetAlgoId) {
    return { ok: false, retMsg: 'Активный Algo SL/TP ордер на OKX не найден' };
  }

  const amendPayload = buildOkxAmendAlgoPayload({
    symbol: params.symbol,
    algoId: targetAlgoId,
    slTriggerPrice: params.slPrice,
    tpTriggerPrice: params.tpPrice,
    priceDecimals: params.priceDecimals ?? 4,
  });

  const res = await executeOkxPrivateRequest({
    method: 'POST',
    requestPath: '/api/v5/trade/amend-algos',
    bodyObj: amendPayload,
  });
  const item = Array.isArray(res.data) ? res.data[0] : null;
  if (res.ok && (!item || item.sCode === '0')) {
    return { ok: true, algoId: targetAlgoId, retMsg: 'OK' };
  }
  return { ok: false, algoId: targetAlgoId, retMsg: item?.sMsg || res.retMsg };
}

/**
 * Real close fill price from OKX positions-history for an instrument closed around sinceTs.
 * Returns null when unavailable, so callers can fall back to the engine's last known price.
 */
export async function fetchOkxClosedPositionFillPrice(
  symbol: string,
  side: 'LONG' | 'SHORT',
  sinceTs: number
): Promise<number | null> {
  try {
    const instId = toOkxSwapInstId(symbol);
    const res = await executeOkxPrivateRequest({
      method: 'GET',
      requestPath: `/api/v5/account/positions-history?instType=SWAP&instId=${encodeURIComponent(instId)}&limit=5`,
    });
    if (!res.ok || !Array.isArray(res.data)) return null;
    for (const h of res.data as any[]) {
      if (String(h?.instId || '').toUpperCase() !== instId) continue;
      const uTime = Number(h?.uTime || 0);
      if (Number.isFinite(uTime) && uTime > 0 && uTime < sinceTs - 5_000) continue;
      const dir = String(h?.direction || '').toLowerCase();
      if (dir === 'long' || dir === 'short') {
        if ((side === 'LONG' && dir !== 'long') || (side === 'SHORT' && dir !== 'short')) continue;
      }
      const px = parseFloat(String(h?.closeAvgPx || '0'));
      if (Number.isFinite(px) && px > 0) return px;
    }
  } catch {
    // best-effort instrumentation: never break a close because history lookup failed
  }
  return null;
}

export async function closeRealOkxLivePosition(params: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  baseQty: number;
  algoId?: string;
}): Promise<{ ok: boolean; alreadyClosed?: boolean; orderId?: string; retMsg: string; fillPrice?: number }> {
  if (!areOkxKeysConfigured()) {
    return { ok: false, retMsg: 'OKX ключи не заданы' };
  }
  const instId = toOkxSwapInstId(params.symbol);

  // Cancel ALL pending OCO/conditional algo orders first so reduceOnly or close-position never conflicts
  await cancelAllOkxPendingAlgos(instId, params.algoId);

  // 1. Primary path: OKX native full close-position endpoint (handles exact exchange size regardless of partial fills)
  const closeAllRes = await executeOkxPrivateRequest({
    method: 'POST',
    requestPath: '/api/v5/trade/close-position',
    bodyObj: {
      instId,
      mgnMode: 'isolated',
      ...(systemState.okxPosMode === 'long_short_mode'
        ? { posSide: params.side === 'LONG' ? 'long' : 'short' }
        : {}),
    },
  });
  if (closeAllRes.ok) {
    const fillPrice = await fetchOkxClosedPositionFillPrice(params.symbol, params.side, Date.now() - 60_000);
    return fillPrice ? { ok: true, retMsg: 'OK', fillPrice } : { ok: true, retMsg: 'OK' };
  }

  const closeErrLower = String(closeAllRes.retMsg || '').toLowerCase();
  if (
    closeErrLower.includes('51023') ||
    closeErrLower.includes("doesn't exist") ||
    closeErrLower.includes('does not exist')
  ) {
    return { ok: true, alreadyClosed: true, retMsg: closeAllRes.retMsg };
  }

  // 2. Fallback: explicit reduceOnly Market close using exchange contract sizing
  const inst = getOkxSwapInstrument(params.symbol) || okxSwapInstrumentsCache[params.symbol.toUpperCase()];
  if (!inst) {
    return { ok: false, retMsg: closeAllRes.retMsg || `Нет спецификации OKX для закрытия ${params.symbol}` };
  }
  const conv = convertBaseQtyToOkxContracts(params.baseQty, inst);
  if (!conv.ok) {
    return { ok: false, retMsg: closeAllRes.retMsg || conv.reason || 'Ошибка конвертации контрактов OKX' };
  }

  const payload = buildOkxMarketOrderPayload({
    symbol: params.symbol,
    side: params.side,
    contractsSz: conv.contractsSz,
    reduceOnly: true,
    posMode: systemState.okxPosMode || 'net_mode',
  });
  const ordRes = await executeOkxPrivateRequest({
    method: 'POST',
    requestPath: '/api/v5/trade/order',
    bodyObj: payload,
  });
  const item = Array.isArray(ordRes.data) ? ordRes.data[0] : null;
  if (!ordRes.ok || (item && item.sCode !== '0')) {
    return { ok: false, retMsg: item?.sMsg || ordRes.retMsg || closeAllRes.retMsg };
  }
  const fallbackFill = await fetchOkxClosedPositionFillPrice(params.symbol, params.side, Date.now() - 60_000);
  return fallbackFill
    ? { ok: true, orderId: item?.ordId, retMsg: 'OK', fillPrice: fallbackFill }
    : { ok: true, orderId: item?.ordId, retMsg: 'OK' };
}
