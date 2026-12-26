// OKX V5 SWAP market data layer: instrument rules/registry, tickers, funding,
// open interest, taker flow, liquidations, long/short ratio. Extracted verbatim from server.ts.
import {
  buildOkxInstrumentRules,
  DEFAULT_OKX_SWAP_INSTRUMENTS,
  OKX_PRIMARY_API_BASE,
  isTransientOkxRetryable,
  type OkxSwapInstrument,
} from './okx-exchange.ts';
import {
  createOkxInstrumentRegistry,
  ingestOkxSwapCatalogRows,
  isOkxCryptoOrAllowedGoldRow,
  resolveInstrumentForOrder,
} from './okx-instrument-registry.ts';
import { type InstrumentRules } from './engine-math.ts';
import { isEligibleDynamicCryptoSymbol } from './bot-learning-math.ts';
import { systemState } from './runtime-state.ts';

export const BYBIT_PUBLIC_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const instrumentRules: Record<string, InstrumentRules> = {
  BTCUSDT: {
    exchange: 'bybit',
    symbol: 'BTCUSDT',
    tickSize: 0.1,
    qtyStep: 0.001,
    minQty: 0.001,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  ETHUSDT: {
    exchange: 'bybit',
    symbol: 'ETHUSDT',
    tickSize: 0.01,
    qtyStep: 0.01,
    minQty: 0.01,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  SOLUSDT: {
    exchange: 'bybit',
    symbol: 'SOLUSDT',
    tickSize: 0.01,
    qtyStep: 0.1,
    minQty: 0.1,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  DOGEUSDT: {
    exchange: 'bybit',
    symbol: 'DOGEUSDT',
    tickSize: 0.0001,
    qtyStep: 10,
    minQty: 10,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  NEARUSDT: {
    exchange: 'bybit',
    symbol: 'NEARUSDT',
    tickSize: 0.001,
    qtyStep: 0.1,
    minQty: 0.5,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  XRPUSDT: {
    exchange: 'bybit',
    symbol: 'XRPUSDT',
    tickSize: 0.0001,
    qtyStep: 1,
    minQty: 5,
    minNotional: 5.0,
    maxLeverage: 20,
  },
  AVAXUSDT: {
    exchange: 'bybit',
    symbol: 'AVAXUSDT',
    tickSize: 0.01,
    qtyStep: 0.1,
    minQty: 0.2,
    minNotional: 5.0,
    maxLeverage: 20,
  },
};

// Live OKX V5 SWAP instrument cache + strict verified registry (refreshed from /api/v5/public/instruments?instType=SWAP)
export const okxSwapInstrumentsCache: Record<string, OkxSwapInstrument> = { ...DEFAULT_OKX_SWAP_INSTRUMENTS };
const okxSwapInstCategoryBySymbol: Record<string, string> = {};
export const okxInstrumentRegistry = createOkxInstrumentRegistry(DEFAULT_OKX_SWAP_INSTRUMENTS);
let lastOkxInstrumentsFetchTs = 0;

// Demo trading runs on a subset of the OKX catalog (e.g. HYPE-USDT-SWAP and
// ZEC-USDT-SWAP exist live but not in demo: set-leverage answers 51001). The
// instrument registry must therefore be built from the SAME environment the
// orders go to.
export function okxPublicRequestHeaders(isDemo: boolean): Record<string, string> {
  return isDemo ? { ...BYBIT_PUBLIC_HEADERS, 'x-simulated-trading': '1' } : BYBIT_PUBLIC_HEADERS;
}

export async function refreshOkxSwapInstrumentsCache(force = false): Promise<boolean> {
  const now = Date.now();
  if (!force && okxInstrumentRegistry.lastRefreshOk && now - lastOkxInstrumentsFetchTs < 5 * 60 * 1000) {
    return true;
  }
  lastOkxInstrumentsFetchTs = now;
  try {
    const { ok, data } = await fetchOkxPublicJson(
      '/api/v5/public/instruments?instType=SWAP',
      5000,
      okxPublicRequestHeaders(systemState.okxDemoTrading !== false)
    );
    if (ok && Array.isArray(data?.data)) {
      const verifiedCount = ingestOkxSwapCatalogRows(okxInstrumentRegistry, data.data, now);
      for (const row of data.data) {
        const instId = String(row.instId || '').toUpperCase();
        if (!instId.endsWith('-USDT-SWAP')) continue;
        const sym = fromOkxSwapInstId(instId);
        const instCat = String(row.instCategory || '').trim();
        if (instCat) {
          okxSwapInstCategoryBySymbol[sym] = instCat;
        }
        if (!isOkxCryptoOrAllowedGoldRow(row, true)) {
          delete okxSwapInstrumentsCache[sym];
          continue;
        }
        const ctVal = parseFloat(row.ctVal || '0');
        const lotSz = parseFloat(row.lotSz || '0');
        const minSz = parseFloat(row.minSz || '0');
        const tickSz = parseFloat(row.tickSz || '0');
        const maxLever = parseFloat(row.lever || '20');
        if (ctVal > 0 && lotSz > 0 && minSz > 0 && tickSz > 0) {
          okxSwapInstrumentsCache[sym] = { instId, symbol: sym, ctVal, lotSz, minSz, tickSz, maxLever };
        }
      }
      return verifiedCount > 0;
    }
    okxInstrumentRegistry.lastError = 'OKX instruments catalog returned empty response';
  } catch (err: any) {
    okxInstrumentRegistry.lastError = err?.message || 'OKX instruments fetch failed';
  }
  return false;
}

export function getOkxSwapInstrument(symbol: string): OkxSwapInstrument | null {
  const sym = symbol.toUpperCase();
  const strictRes = resolveInstrumentForOrder({
    state: okxInstrumentRegistry,
    symbol: sym,
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
  });
  if (strictRes.ok && strictRes.instrument) {
    return strictRes.instrument;
  }
  if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX') {
    return null;
  }
  return okxSwapInstrumentsCache[sym] || {
    instId: toOkxSwapInstId(sym),
    symbol: sym,
    ctVal: 1,
    lotSz: 0.1,
    minSz: 0.1,
    tickSz: 0.001,
    maxLever: 50,
  };
}

export function resolveInstrumentRules(symbol: string, referencePrice?: number): InstrumentRules {
  const sym = symbol.toUpperCase();
  const price =
    referencePrice ||
    systemState.screenerSymbols.find((s) => s.symbol === sym)?.price ||
    (sym === 'BTCUSDT' ? 68500 : sym === 'XAUUSDT' ? 3536.5 : sym === 'ETHUSDT' ? 2500 : sym === 'SOLUSDT' ? 145 : 10.0);

  if (systemState.activeExchange === 'OKX') {
    if (Date.now() - lastOkxInstrumentsFetchTs > 5 * 60 * 1000) {
      refreshOkxSwapInstrumentsCache(false).catch(() => {});
    }
    const inst = getOkxSwapInstrument(sym) || okxSwapInstrumentsCache[sym] || DEFAULT_OKX_SWAP_INSTRUMENTS.BTCUSDT;
    return buildOkxInstrumentRules(inst, price);
  }

  const isMicroAccount = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt) < 500;
  const exName = (systemState.activeExchange || 'OKX').toLowerCase();

  if (isMicroAccount) {
    // Micro-lot rules for small Bybit SHADOW testing
    if (price >= 10000) {
      return { exchange: exName, symbol: sym, tickSize: 0.1, qtyStep: 0.00001, minQty: 0.00001, minNotional: 0.5, maxLeverage: 20 };
    }
    if (price >= 500) {
      return { exchange: exName, symbol: sym, tickSize: 0.01, qtyStep: 0.0001, minQty: 0.0001, minNotional: 0.5, maxLeverage: 20 };
    }
    if (price >= 50) {
      return { exchange: exName, symbol: sym, tickSize: 0.01, qtyStep: 0.001, minQty: 0.001, minNotional: 0.5, maxLeverage: 20 };
    }
    if (price >= 1) {
      return { exchange: exName, symbol: sym, tickSize: 0.001, qtyStep: 0.01, minQty: 0.05, minNotional: 0.5, maxLeverage: 20 };
    }
    return { exchange: exName, symbol: sym, tickSize: 0.0001, qtyStep: 1, minQty: 1, minNotional: 0.5, maxLeverage: 20 };
  }

  if (instrumentRules[sym]) {
    return { ...instrumentRules[sym], exchange: exName };
  }
  if (price >= 10000) {
    return { exchange: exName, symbol: sym, tickSize: 0.1, qtyStep: 0.001, minQty: 0.001, minNotional: 5.0, maxLeverage: 20 };
  }
  if (price >= 100) {
    return { exchange: exName, symbol: sym, tickSize: 0.01, qtyStep: 0.01, minQty: 0.01, minNotional: 5.0, maxLeverage: 20 };
  }
  if (price >= 1) {
    return { exchange: exName, symbol: sym, tickSize: 0.001, qtyStep: 0.1, minQty: 0.5, minNotional: 5.0, maxLeverage: 20 };
  }
  return { exchange: exName, symbol: sym, tickSize: 0.0001, qtyStep: 10, minQty: 10, minNotional: 5.0, maxLeverage: 20 };
}

export function toOkxSwapInstId(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (/^[A-Z0-9]+-USDT-SWAP$/.test(upper)) {
    return upper;
  }
  const clean = upper.replace(/[^A-Z0-9]/g, '');
  if (clean.endsWith('USDTSWAP')) {
    return `${clean.slice(0, -8)}-USDT-SWAP`;
  }
  if (clean.endsWith('USDT')) {
    return `${clean.slice(0, -4)}-USDT-SWAP`;
  }
  return `${clean}-USDT-SWAP`;
}

export function fromOkxSwapInstId(instId: string): string {
  const parts = String(instId || '').toUpperCase().split('-');
  if (parts.length >= 2 && parts[1] === 'USDT') {
    return `${parts[0]}USDT`;
  }
  return String(instId || '').replace(/[^A-Z0-9]/g, '');
}

export async function fetchOkxPublicJson(
  pathAndQuery: string,
  timeoutMs = 4500,
  extraHeaders?: Record<string, string>
): Promise<{ ok: boolean; data: any; rttMs: number }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t0 = Date.now();
      const res = await fetch(`${OKX_PRIMARY_API_BASE}${pathAndQuery}`, {
        headers: extraHeaders ? { ...BYBIT_PUBLIC_HEADERS, ...extraHeaders } : BYBIT_PUBLIC_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rttMs = Date.now() - t0;
      if (res.ok) {
        const data = await res.json();
        if (data && data.code === '0') {
          return { ok: true, data, rttMs };
        }
        if (!isTransientOkxRetryable({ status: res.status, code: data?.code, msg: data?.msg })) {
          break;
        }
      } else if (!isTransientOkxRetryable({ status: res.status })) {
        break;
      }
    } catch {
      // retry once on transient network hiccup
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return { ok: false, data: null, rttMs: 120 };
}

const cachedOkxFunding: Record<string, { fundingRate: number; nextFundingTime: number; fetchedAt: number }> = {};

export async function fetchRealOkxFundingRate(symbol: string): Promise<{ fundingRate: number; nextFundingTime: number }> {
  const sym = symbol.toUpperCase();
  const cached = cachedOkxFunding[sym];
  const now = Date.now();
  if (cached && now - cached.fetchedAt < 120_000) {
    return { fundingRate: cached.fundingRate, nextFundingTime: cached.nextFundingTime };
  }
  try {
    const instId = toOkxSwapInstId(sym);
    const { ok, data } = await fetchOkxPublicJson(`/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`, 3500);
    const item = Array.isArray(data?.data) ? data.data[0] : null;
    if (ok && item) {
      const rate = parseFloat(item.fundingRate || '0.0001');
      const nextTs = parseInt(item.nextFundingTime || String(now + 3600000), 10);
      cachedOkxFunding[sym] = { fundingRate: rate, nextFundingTime: nextTs, fetchedAt: now };
      return { fundingRate: rate, nextFundingTime: nextTs };
    }
  } catch {
    // ignore funding fetch error
  }
  return cached
    ? { fundingRate: cached.fundingRate, nextFundingTime: cached.nextFundingTime }
    : { fundingRate: 0.0001, nextFundingTime: now + 3600000 };
}

const cachedOkxOpenInterest: Record<
  string,
  { oiUsd: number; oiChangePct: number; history: Array<{ oiUsd: number; ts: number }>; fetchedAt: number }
> = {};

export async function fetchRealOkxOpenInterest(symbol: string): Promise<{ oiUsd: number; oiChangePct: number }> {
  const sym = symbol.toUpperCase();
  const cached = cachedOkxOpenInterest[sym];
  const now = Date.now();
  if (cached && now - cached.fetchedAt < 45_000) {
    return { oiUsd: cached.oiUsd, oiChangePct: cached.oiChangePct };
  }
  try {
    const instId = toOkxSwapInstId(sym);
    const { ok, data } = await fetchOkxPublicJson(
      `/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`,
      3000
    );
    const item = Array.isArray(data?.data) ? data.data[0] : null;
    if (ok && item) {
      const oiUsd = parseFloat(item.oiUsd || item.oiCcy || '0') || 0;
      const prevHist = (cached?.history || []).filter((h) => now - h.ts <= 20 * 60_000);
      const nextHist = oiUsd > 0 ? [...prevHist, { oiUsd, ts: now }].slice(-12) : prevHist;
      const baseOi = nextHist.length >= 2 ? nextHist[0].oiUsd : oiUsd;
      const oiChangePct = baseOi > 0 ? Number((((oiUsd - baseOi) / baseOi) * 100).toFixed(3)) : 0;
      cachedOkxOpenInterest[sym] = { oiUsd, oiChangePct, history: nextHist, fetchedAt: now };
      return { oiUsd, oiChangePct };
    }
  } catch {
    // ignore OKX OI fetch error
  }
  return cached ? { oiUsd: cached.oiUsd, oiChangePct: cached.oiChangePct } : { oiUsd: 0, oiChangePct: 0 };
}

const cachedOkxTakerFlow: Record<string, { takerBuyRatio: number; cvdDeltaPct: number; fetchedAt: number }> = {};

export async function fetchRealOkxTakerFlowCvd(symbol: string): Promise<{ takerBuyRatio: number; cvdDeltaPct: number }> {
  const sym = symbol.toUpperCase();
  const baseCcy = sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  if (!baseCcy || baseCcy === 'XAU') {
    return { takerBuyRatio: 0.5, cvdDeltaPct: 0 };
  }
  const cached = cachedOkxTakerFlow[sym];
  const now = Date.now();
  if (cached && now - cached.fetchedAt < 45_000) {
    return { takerBuyRatio: cached.takerBuyRatio, cvdDeltaPct: cached.cvdDeltaPct };
  }
  try {
    const instId = toOkxSwapInstId(sym);
    let { ok, data } = await fetchOkxPublicJson(
      `/api/v5/rubik/stat/taker-volume-contract?instId=${encodeURIComponent(instId)}&period=5m`,
      3000
    );
    if (!ok || !Array.isArray(data?.data) || data.data.length === 0) {
      const fallback = await fetchOkxPublicJson(
        `/api/v5/rubik/stat/taker-volume?ccy=${encodeURIComponent(baseCcy)}&instType=CONTRACTS&period=5m`,
        3000
      );
      ok = fallback.ok;
      data = fallback.data;
    }
    const rows = Array.isArray(data?.data) ? data.data : [];
    if (ok && rows.length > 0) {
      const recent = rows.slice(0, 3);
      let buySum = 0;
      let sellSum = 0;
      for (const row of recent) {
        if (Array.isArray(row)) {
          // [ts, sellVol, buyVol] on OKX rubik taker-volume
          sellSum += Math.max(0, parseFloat(String(row[1] || '0')) || 0);
          buySum += Math.max(0, parseFloat(String(row[2] || '0')) || 0);
        } else if (row && typeof row === 'object') {
          sellSum += Math.max(0, parseFloat(String(row.sellVol || row.sVol || '0')) || 0);
          buySum += Math.max(0, parseFloat(String(row.buyVol || row.bVol || '0')) || 0);
        }
      }
      const total = buySum + sellSum;
      if (total > 0) {
        const takerBuyRatio = Number((buySum / total).toFixed(3));
        const cvdDeltaPct = Number((((buySum - sellSum) / total) * 100).toFixed(2));
        cachedOkxTakerFlow[sym] = { takerBuyRatio, cvdDeltaPct, fetchedAt: now };
        return { takerBuyRatio, cvdDeltaPct };
      }
    }
  } catch {
    // ignore OKX taker volume fetch error
  }
  return cached ? { takerBuyRatio: cached.takerBuyRatio, cvdDeltaPct: cached.cvdDeltaPct } : { takerBuyRatio: 0.5, cvdDeltaPct: 0 };
}

const cachedOkxLiquidations: Record<
  string,
  { liqLongUsd15m: number; liqShortUsd15m: number; recentPeakLiqUsd: number; fetchedAt: number }
> = {};

export async function fetchRealOkxLiquidationOrders(
  symbol: string
): Promise<{ liqLongUsd15m: number; liqShortUsd15m: number; recentPeakLiqUsd: number }> {
  const sym = symbol.toUpperCase();
  const baseCcy = sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  if (!baseCcy || baseCcy === 'XAU') {
    return { liqLongUsd15m: 0, liqShortUsd15m: 0, recentPeakLiqUsd: 0 };
  }
  const cached = cachedOkxLiquidations[sym];
  const now = Date.now();
  if (cached && now - cached.fetchedAt < 45_000) {
    return {
      liqLongUsd15m: cached.liqLongUsd15m,
      liqShortUsd15m: cached.liqShortUsd15m,
      recentPeakLiqUsd: cached.recentPeakLiqUsd,
    };
  }
  try {
    const uly = `${baseCcy}-USDT`;
    const { ok, data } = await fetchOkxPublicJson(
      `/api/v5/public/liquidation-orders?instType=SWAP&state=filled&uly=${encodeURIComponent(uly)}`,
      3000
    );
    const groups = Array.isArray(data?.data) ? data.data : [];
    if (ok && groups.length > 0) {
      const inst = getOkxSwapInstrument(sym) || okxSwapInstrumentsCache[sym];
      const ctVal = inst?.ctVal || 1;
      let liqLongUsd15m = 0;
      let liqShortUsd15m = 0;
      let recentPeakLiqUsd = 0;
      const cutoffTs = now - 15 * 60_000;
      for (const grp of groups) {
        const details = Array.isArray(grp?.details) ? grp.details : [];
        for (const d of details) {
          const ts = parseInt(String(d?.ts || '0'), 10);
          if (ts > 0 && ts < cutoffTs) continue;
          const sz = parseFloat(String(d?.sz || '0')) || 0;
          const bkPx = parseFloat(String(d?.bkPx || '0')) || 0;
          const usdVal = sz * ctVal * bkPx;
          if (!Number.isFinite(usdVal) || usdVal <= 0) continue;
          if (usdVal > recentPeakLiqUsd) recentPeakLiqUsd = usdVal;
          const posSide = String(d?.posSide || '').toLowerCase();
          const side = String(d?.side || '').toLowerCase();
          if (posSide === 'long' || (posSide !== 'short' && side === 'sell')) {
            liqLongUsd15m += usdVal;
          } else {
            liqShortUsd15m += usdVal;
          }
        }
      }
      const resObj = {
        liqLongUsd15m: Number(liqLongUsd15m.toFixed(0)),
        liqShortUsd15m: Number(liqShortUsd15m.toFixed(0)),
        recentPeakLiqUsd: Number(recentPeakLiqUsd.toFixed(0)),
        fetchedAt: now,
      };
      cachedOkxLiquidations[sym] = resObj;
      return {
        liqLongUsd15m: resObj.liqLongUsd15m,
        liqShortUsd15m: resObj.liqShortUsd15m,
        recentPeakLiqUsd: resObj.recentPeakLiqUsd,
      };
    }
  } catch {
    // ignore OKX liquidation fetch error
  }
  return cached
    ? {
        liqLongUsd15m: cached.liqLongUsd15m,
        liqShortUsd15m: cached.liqShortUsd15m,
        recentPeakLiqUsd: cached.recentPeakLiqUsd,
      }
    : { liqLongUsd15m: 0, liqShortUsd15m: 0, recentPeakLiqUsd: 0 };
}

const cachedOkxCrowdRatio: Record<string, { ratio: number | null; fetchedAt: number }> = {};
const CROWD_SNAPSHOT_SYMBOLS = ['BTCUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'SUIUSDT'];
let lastCrowdSnapshotBgFetchTs = 0;

export async function fetchOkxLongShortRatio(symbol: string): Promise<number | null> {
  const sym = symbol.toUpperCase();
  const baseCcy = sym.endsWith('USDT') ? sym.slice(0, -4) : sym;
  if (!baseCcy || baseCcy === 'XAU') return null;
  const cached = cachedOkxCrowdRatio[sym];
  const now = Date.now();
  if (cached && now - cached.fetchedAt < 180_000) {
    return cached.ratio;
  }
  try {
    const { ok, data } = await fetchOkxPublicJson(
      `/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${encodeURIComponent(baseCcy)}&period=1H`,
      3500
    );
    const latest = Array.isArray(data?.data) ? data.data[0] : null;
    const rawRatio = Array.isArray(latest) ? parseFloat(latest[1]) : NaN;
    if (ok && Number.isFinite(rawRatio) && rawRatio > 0) {
      cachedOkxCrowdRatio[sym] = { ratio: rawRatio, fetchedAt: now };
      return rawRatio;
    }
    cachedOkxCrowdRatio[sym] = { ratio: null, fetchedAt: now };
    return null;
  } catch {
    return cached ? cached.ratio : null;
  }
}

function triggerBackgroundCrowdSnapshotRefresh(): void {
  const now = Date.now();
  if (now - lastCrowdSnapshotBgFetchTs < 90_000) return;
  lastCrowdSnapshotBgFetchTs = now;
  Promise.all(CROWD_SNAPSHOT_SYMBOLS.map((sym) => fetchOkxLongShortRatio(sym))).catch(() => {});
}

export function getCrowdRatioSnapshotList() {
  triggerBackgroundCrowdSnapshotRefresh();
  const threshold = systemState.maxCrowdSharePct || 78;
  return CROWD_SNAPSHOT_SYMBOLS.map((sym) => {
    const ratio = cachedOkxCrowdRatio[sym]?.ratio;
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return null;
    const longSharePct = Number(((ratio / (1 + ratio)) * 100).toFixed(1));
    const shortSharePct = Number((100 - longSharePct).toFixed(1));
    const crowdedSide: 'LONG' | 'SHORT' | 'BALANCED' =
      longSharePct >= threshold ? 'LONG' : shortSharePct >= threshold ? 'SHORT' : 'BALANCED';
    return {
      symbol: sym,
      ratio: Number(ratio.toFixed(2)),
      longSharePct,
      shortSharePct,
      crowdedSide,
    };
  }).filter((item): item is NonNullable<typeof item> => Boolean(item));
}

export function getRecentMacroHeadlineFromFeed(): { ts: number | null; title: string | null } {
  const macroPattern = /\b(FOMC|CPI|PPI|NFP|NON-FARM|NONFARM|FED\s+RATE|POWELL|INFLATION\s+DATA|INTEREST\s+RATE)\b/i;
  const now = Date.now();
  const recentItem = systemState.parsedNewsFeed.find(
    (item) =>
      typeof item?.timestamp === 'number' &&
      now - item.timestamp <= 15 * 60 * 1000 &&
      macroPattern.test(String(item?.rawText || ''))
  );
  if (!recentItem) return { ts: null, title: null };
  const snippet = String(recentItem.rawText || '').replace(/\s+/g, ' ').trim().slice(0, 64);
  return { ts: recentItem.timestamp, title: snippet || 'Макро-событие США' };
}

export async function fetchRealOkxTickers(): Promise<any[]> {
  try {
    if (!okxInstrumentRegistry.lastRefreshOk) {
      void refreshOkxSwapInstrumentsCache(false).catch(() => {});
    }
    const goldAllowed = systemState.goldTradingEnabled !== false;
    const { ok, data, rttMs } = await fetchOkxPublicJson('/api/v5/market/tickers?instType=SWAP', 5000);
    if (ok && Array.isArray(data?.data)) {
      systemState.pings.okx = Math.min(200, Math.max(10, rttMs));
      const filtered = data.data
        .filter((t: any) => typeof t.instId === 'string' && t.instId.endsWith('-USDT-SWAP'))
        .filter((t: any) => {
          const sym = fromOkxSwapInstId(t.instId);
          const instCat = okxSwapInstCategoryBySymbol[sym];
          if (instCat) {
            return isOkxCryptoOrAllowedGoldRow({ instId: t.instId, instCategory: instCat }, goldAllowed);
          }
          return true;
        })
        .map((t: any) => {
          const sym = fromOkxSwapInstId(t.instId);
          const price = parseFloat(t.last || '0');
          const bid = parseFloat(t.bidPx || '0') || price;
          const ask = parseFloat(t.askPx || '0') || price;
          const open24h = parseFloat(t.open24h || '0') || price;
          const high24h = parseFloat(t.high24h || '0');
          const low24h = parseFloat(t.low24h || '0');
          // OKX volCcy24h on SWAP is in base coin; multiply by price for USDT turnover
          const volBase = parseFloat(t.volCcy24h || '0');
          const turnover = volBase * price;
          const spreadBps = bid > 0 ? ((ask - bid) / bid) * 10000 : 1.0;
          const priceChangePct = open24h > 0 ? Number((((price - open24h) / open24h) * 100).toFixed(2)) : 0;
          const absChange = Math.abs(priceChangePct);
          // Scaled intraday ATR proxy from 24h High-Low range (prevents false LIQUIDATION_CHAOS spikes)
          const rawAtrPct =
            high24h > low24h && low24h > 0 && price > 0
              ? ((high24h - low24h) / price) * 100 * 0.35
              : absChange * 0.42 + 0.55;
          const calibratedAtrPct = Number(Math.max(0.45, Math.min(8.5, rawAtrPct)).toFixed(2));
          const trendDirection = priceChangePct >= 1.0 ? 'BULLISH' : priceChangePct <= -1.0 ? 'BEARISH' : 'NEUTRAL';
          const isTrendHot = absChange >= 2.0 && turnover >= 2000000;
          const cachedFr = cachedOkxFunding[sym];
          return {
            symbol: sym,
            exchange: 'OKX',
            turnover24h: turnover,
            spreadBps: Number(Math.max(0.2, spreadBps).toFixed(1)),
            atrPct: calibratedAtrPct,
            priceChangePct,
            trendDirection,
            isTrendHot,
            status: isTrendHot ? 'TREND' : turnover >= 3000000 ? 'READY' : 'WARMING_UP',
            price,
            fundingRate: cachedFr?.fundingRate ?? 0.0001,
            nextFundingTime: cachedFr?.nextFundingTime ?? Date.now() + 3600000,
          };
        })
        .filter(
          (t: any) =>
            isEligibleDynamicCryptoSymbol(t.symbol, goldAllowed) &&
            t.price > 0 &&
            t.turnover24h >= 1500000 &&
            t.spreadBps <= 35.0
        )
        .sort((a: any, b: any) => b.turnover24h - a.turnover24h)
        .slice(0, 150);

      if (filtered.length > 0) {
        return filtered;
      }
    }
  } catch {
    // ignore OKX fetch error
  }
  return [];
}
