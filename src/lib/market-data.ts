// Market data layer: Bybit/OKX tickers, orderbooks, klines caches, exchange ping probe,
// seed calibration and the Bybit V5 order call.
// Extracted verbatim from server.ts.
import crypto from 'crypto';
import {
  aggregateBarsToTimeframe,
  buildMtfContextSnapshot,
  type MtfContextSnapshot,
  type MtfTimeframeKey,
} from './mtf-context.ts';
import { systemState, savePersistedState } from './runtime-state.ts';
import { isKeyValid } from './telegram-defaults.ts';
import { isEligibleDynamicCryptoSymbol } from './bot-learning-math.ts';
import { fetchRealOkxTickers } from './okx-market.ts';
import {
  fetchOkxPublicJson,
  toOkxSwapInstId,
  resolveInstrumentRules,
  okxInstrumentRegistry,
  okxSwapInstrumentsCache,
  getOkxSwapInstrument,
  BYBIT_PUBLIC_HEADERS,
} from './okx-market.ts';
import { OKX_PRIMARY_API_BASE, isTransientOkxRetryable } from './okx-exchange.ts';
import type { OrderbookL2 } from './engine-math.ts';
import type { KlineBar } from './bot-learning-math.ts';
import { buildMarketSnapshotMeta, type OkxMarketSnapshotMeta } from './okx-market-data.ts';

let cachedTickers: any[] = [];

export let lastTickersFetchTs = 0;

/** Drops the cached tickers/orderbooks so the next read refetches them. */
export function resetMarketDataCaches(): void {
  lastTickersFetchTs = 0;
  for (const k of Object.keys(cachedOrderbooks)) {
    delete cachedOrderbooks[k];
  }
}

export const cachedOrderbooks: Record<string, { book: OrderbookL2; fetchedAt: number }> = {};

async function fetchBybitPublicJson(pathAndQuery: string, timeoutMs = 4500): Promise<{ ok: boolean; data: any; rttMs: number }> {
  const endpoints = ['https://api.bybit.com', 'https://api.bytick.com'];
  for (const base of endpoints) {
    try {
      const t0 = Date.now();
      const res = await fetch(`${base}${pathAndQuery}`, {
        headers: BYBIT_PUBLIC_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rttMs = Date.now() - t0;
      if (res.ok) {
        const data = await res.json();
        if (data && data.retCode === 0) {
          return { ok: true, data, rttMs };
        }
      }
    } catch {
      // try next mirror
    }
  }
  return { ok: false, data: null, rttMs: 100 };
}

function resolveSafeSymbolFallbackPrice(symbol: string): number {
  const fromScreener = systemState.screenerSymbols.find((s) => s.symbol === symbol)?.price;
  if (fromScreener && fromScreener > 0) return fromScreener;
  const fromPos = systemState.activePositions.find((p) => p.symbol === symbol);
  if (fromPos) {
    if (fromPos.currentPrice && fromPos.currentPrice > 0) return fromPos.currentPrice;
    if (fromPos.entryVwap && fromPos.entryVwap > 0) return fromPos.entryVwap;
  }
  const fromOrd = systemState.limitOrdersQueue.find((o) => o.symbol === symbol);
  if (fromOrd && fromOrd.limitPrice > 0) return fromOrd.limitPrice;
  if (symbol === 'BTCUSDT') return 68500.0;
  if (symbol === 'XAUUSDT') return 3536.5;
  if (symbol === 'ETHUSDT') return 2550.0;
  if (symbol === 'SOLUSDT') return 145.0;
  if (symbol === 'BNBUSDT') return 580.0;
  return 1.0;
}

export async function fetchRealBybitTickers(): Promise<any[]> {
  const now = Date.now();
  if (cachedTickers.length > 0 && now - lastTickersFetchTs < 5000) {
    return cachedTickers;
  }

  if (systemState.activeExchange === 'OKX') {
    const okxList = await fetchRealOkxTickers();
    if (okxList.length > 0) {
      cachedTickers = okxList;
      systemState.screenerSymbols = okxList;
      systemState.okxMarketDataHealthy = true;
      lastTickersFetchTs = now;
      return cachedTickers;
    }
    if (systemState.mode === 'LIVE') {
      // Strict Stage 1 invariant: NEVER fall back to Bybit tickers in OKX LIVE mode
      systemState.okxMarketDataHealthy = false;
      return [];
    }
  }

  try {
    const goldAllowed = systemState.goldTradingEnabled !== false;
    const { ok, data, rttMs } = await fetchBybitPublicJson('/v5/market/tickers?category=linear', 5000);
    if (ok && data) {
      systemState.pings.bybit = Math.min(150, Math.max(10, rttMs));
      const list = data?.result?.list || [];
      const filtered = list
        .filter((t: any) => t.symbol.endsWith('USDT'))
        .map((t: any) => {
          const price = parseFloat(t.lastPrice || '0');
          const bid = parseFloat(t.bid1Price || '0');
          const ask = parseFloat(t.ask1Price || '0');
          const high24h = parseFloat(t.highPrice24h || '0');
          const low24h = parseFloat(t.lowPrice24h || '0');
          const turnover = parseFloat(t.turnover24h || '0');
          const spreadBps = bid > 0 ? ((ask - bid) / bid) * 10000 : 1.0;
          const rawPriceChange = parseFloat(t.price24hPcnt || '0');
          const priceChangePct = Number((rawPriceChange * 100).toFixed(2));
          const absChange = Math.abs(priceChangePct);
          const rawAtrPct =
            high24h > low24h && low24h > 0 && price > 0
              ? ((high24h - low24h) / price) * 100 * 0.35
              : absChange * 0.42 + 0.55;
          const calibratedAtrPct = Number(Math.max(0.45, Math.min(8.5, rawAtrPct)).toFixed(2));
          const trendDirection = priceChangePct >= 1.0 ? 'BULLISH' : priceChangePct <= -1.0 ? 'BEARISH' : 'NEUTRAL';
          const isTrendHot = absChange >= 2.0 && turnover >= 2000000;
          return {
            symbol: t.symbol,
            exchange: 'BYBIT',
            turnover24h: turnover,
            spreadBps: Number(spreadBps.toFixed(1)),
            atrPct: calibratedAtrPct,
            priceChangePct,
            trendDirection,
            isTrendHot,
            status: isTrendHot ? 'TREND' : turnover >= 3000000 ? 'READY' : 'WARMING_UP',
            price,
            fundingRate: parseFloat(t.fundingRate || '0.0001'),
            nextFundingTime: parseInt(t.nextFundingTime || '0'),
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
        cachedTickers = filtered;
        systemState.screenerSymbols = filtered;
        lastTickersFetchTs = now;
        return cachedTickers;
      }
    }
  } catch (err) {
    console.warn('Primary exchange tickers fetch error, trying backup exchange:', err);
  }

  // Automatic failover to OKX if Bybit failed
  const backupOkx = await fetchRealOkxTickers();
  if (backupOkx.length > 0) {
    cachedTickers = backupOkx;
    systemState.screenerSymbols = backupOkx;
    lastTickersFetchTs = now;
  }
  return cachedTickers;
}

let lastExchangePingProbeTs = 0;

export let lastBybitClockSync = {
  bybitServerTime: Date.now(),
  localTime: Date.now(),
  driftDeltaMs: 0,
  lastSyncedAt: Date.now(),
};

export async function measureRealExchangePings(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastExchangePingProbeTs < 15000) return;
  lastExchangePingProbeTs = now;

  await Promise.allSettled([
    (async () => {
      try {
        const t0 = Date.now();
        const res = await fetch('https://api.bybit.com/v5/market/time', {
          signal: AbortSignal.timeout(3500),
        });
        const rtt = Date.now() - t0;
        if (res.ok) {
          systemState.pings.bybit = Math.max(8, Math.min(250, rtt));
          const data = await res.json().catch(() => null);
          const serverNano = data?.result?.timeNano;
          const serverSec = data?.result?.timeSecond;
          const localNow = Date.now();
          const serverMs = serverNano
            ? Math.round(Number(serverNano) / 1e6)
            : serverSec
            ? Number(serverSec) * 1000
            : localNow;
          lastBybitClockSync = {
            bybitServerTime: serverMs,
            localTime: localNow,
            driftDeltaMs: Math.round(localNow - serverMs),
            lastSyncedAt: localNow,
          };
        }
      } catch {
        // keep previous measured ping
      }
    })(),
    (async () => {
      try {
        const t0 = Date.now();
        const res = await fetch('https://www.okx.com/api/v5/public/time', {
          signal: AbortSignal.timeout(3500),
        });
        const rtt = Date.now() - t0;
        if (res.ok) {
          systemState.pings.okx = Math.max(10, Math.min(300, rtt));
        }
      } catch {
        // keep previous measured ping
      }
    })(),
    (async () => {
      try {
        const t0 = Date.now();
        const res = await fetch('https://api.mexc.com/api/v3/time', {
          signal: AbortSignal.timeout(3500),
        });
        const rtt = Date.now() - t0;
        if (res.ok) {
          systemState.pings.mexc = Math.max(10, Math.min(300, rtt));
        }
      } catch {
        // keep previous measured ping
      }
    })(),
  ]);
}

let initialCalibrationDone = false;

export async function calibrateSeedStateWithLiveBybit(): Promise<void> {
  if (initialCalibrationDone) return;
  initialCalibrationDone = true;

  try {
    const tickers = await fetchRealBybitTickers();
    if (!tickers || tickers.length === 0) return;

    const priceMap: Record<string, number> = {};
    for (const t of tickers) {
      if (t.price > 0) priceMap[t.symbol] = t.price;
    }

    let changed = false;

    for (const pos of systemState.activePositions) {
      const liveP = priceMap[pos.symbol];
      if (!liveP || liveP <= 0) continue;

      const driftRatio = Math.abs(liveP - pos.entryVwap) / Math.max(1e-6, pos.entryVwap);
      // If a seed position's entry price is >6% off current live market price, recalibrate it to live market
      if (driftRatio > 0.06) {
        const inst = resolveInstrumentRules(pos.symbol, liveP);
        const priceDecimals = inst.tickSize < 0.01 ? 4 : inst.tickSize < 0.1 ? 2 : 1;
        const dirSign = pos.side === 'LONG' ? 1 : -1;
        const entryVwap = Number((liveP * (1 - 0.0018 * dirSign)).toFixed(priceDecimals));
        const slDist = entryVwap * 0.0085;
        pos.entryVwap = entryVwap;
        pos.currentPrice = Number(liveP.toFixed(priceDecimals));
        pos.slPrice = Number((entryVwap - slDist * dirSign).toFixed(priceDecimals));
        const tp1P = Number((entryVwap + slDist * 1.8 * dirSign).toFixed(priceDecimals));
        const tp2P = Number((entryVwap + slDist * 2.9 * dirSign).toFixed(priceDecimals));
        if (Array.isArray(pos.tpGrid) && pos.tpGrid.length >= 2) {
          pos.tpGrid[0].price = tp1P;
          pos.tpGrid[1].price = tp2P;
        } else if (Array.isArray(pos.tpGrid) && pos.tpGrid.length === 1) {
          pos.tpGrid[0].price = tp1P;
        }
        pos.unrealizedPnl = Number(((pos.currentPrice - pos.entryVwap) * dirSign * pos.qty).toFixed(2));
        changed = true;
      }
    }

    for (const ord of systemState.limitOrdersQueue) {
      const liveP = priceMap[ord.symbol];
      if (!liveP || liveP <= 0) continue;
      const driftRatio = Math.abs(liveP - ord.limitPrice) / Math.max(1e-6, ord.limitPrice);
      if (driftRatio > 0.05) {
        const inst = resolveInstrumentRules(ord.symbol, liveP);
        const priceDecimals = inst.tickSize < 0.01 ? 4 : inst.tickSize < 0.1 ? 2 : 1;
        ord.limitPrice = Number(
          (ord.side === 'BUY' ? liveP * 0.996 : liveP * 1.004).toFixed(priceDecimals)
        );
        changed = true;
      }
    }

    if (changed) {
      savePersistedState();
    }
  } catch (_err) {
    // ignore calibration error
  }
}

export async function executeRealBybitV5Order(params: {
  symbol: string;
  side: 'Buy' | 'Sell';
  orderType: 'Market' | 'Limit';
  qty: string;
  price?: string;
  stopLoss?: string;
  takeProfit?: string;
}): Promise<{ attempted: boolean; ok: boolean; orderId?: string; retMsg?: string }> {
  const apiKey = process.env.BYBIT_API_KEY;
  const apiSecret = process.env.BYBIT_API_SECRET;
  if (!isKeyValid(apiKey) || !isKeyValid(apiSecret)) {
    return { attempted: false, ok: false, retMsg: 'BYBIT_API_KEY / BYBIT_API_SECRET не заданы' };
  }

  const baseUrl =
    process.env.BYBIT_TESTNET === 'true'
      ? 'https://api-testnet.bybit.com'
      : 'https://api.bybit.com';

  const timestamp = Date.now().toString();
  const recvWindow = '5000';
  const payloadObj: Record<string, any> = {
    category: 'linear',
    symbol: params.symbol,
    side: params.side,
    orderType: params.orderType,
    qty: params.qty,
    timeInForce: params.orderType === 'Limit' ? 'GTC' : 'IOC',
  };
  if (params.price && params.orderType === 'Limit') payloadObj.price = params.price;
  if (params.stopLoss) payloadObj.stopLoss = params.stopLoss;
  if (params.takeProfit) payloadObj.takeProfit = params.takeProfit;

  const bodyStr = JSON.stringify(payloadObj);
  const preSign = `${timestamp}${apiKey!.trim()}${recvWindow}${bodyStr}`;
  const signature = crypto.createHmac('sha256', apiSecret!.trim()).update(preSign).digest('hex');

  try {
    const res = await fetch(`${baseUrl}/v5/order/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BAPI-API-KEY': apiKey!.trim(),
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': recvWindow,
        'X-BAPI-SIGN': signature,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.retCode === 0) {
      return {
        attempted: true,
        ok: true,
        orderId: data?.result?.orderId,
        retMsg: data?.retMsg || 'OK',
      };
    }
    return {
      attempted: true,
      ok: false,
      retMsg: data?.retMsg || `HTTP ${res.status}`,
    };
  } catch (err: any) {
    return {
      attempted: true,
      ok: false,
      retMsg: err.message,
    };
  }
}

export const latestOkxOrderbookMetaBySymbol: Record<string, OkxMarketSnapshotMeta> = {};

export const latestOkxKlinesMetaBySymbol: Record<string, { fetchedAt: number; sourceExchange: 'OKX' | 'BYBIT'; sourceKind: 'OKX_REST_WS' | 'BYBIT_FALLBACK' | 'SYNTHETIC_FALLBACK' }> = {};

export const prevOkxBookBySymbol: Record<string, OrderbookL2> = {};

const lastOkxBookBySymbol: Record<string, OrderbookL2> = {};

async function fetchRealOkxOrderbook(symbol: string): Promise<OrderbookL2 | null> {
  const sym = symbol.toUpperCase();
  const instId = toOkxSwapInstId(sym);
  try {
    const { ok, data, rttMs } = await fetchOkxPublicJson(`/api/v5/market/books?instId=${encodeURIComponent(instId)}&sz=50`, 4000);
    if (ok && Array.isArray(data?.data) && data.data.length > 0) {
      systemState.pings.okx = Math.min(200, Math.max(10, rttMs));
      const bookData = data.data[0];
      const rawBids = bookData.bids || [];
      const rawAsks = bookData.asks || [];
      const bids = rawBids.map((b: string[]) => ({
        price: parseFloat(b[0]),
        qty: parseFloat(b[1]),
      }));
      const asks = rawAsks.map((a: string[]) => ({
        price: parseFloat(a[0]),
        qty: parseFloat(a[1]),
      }));
      const localTs = Date.now();
      const exchangeTs = parseInt(bookData.ts || localTs.toString(), 10);
      const seqId = parseInt(bookData.seqId || Math.floor(localTs / 100).toString(), 10);
      if (bids.length > 0 && asks.length > 0) {
        latestOkxOrderbookMetaBySymbol[sym] = buildMarketSnapshotMeta({
          exchange: 'OKX',
          instId,
          symbol: sym,
          sourceKind: 'OKX_REST_WS',
          exchangeTs,
          localTs,
          seqId,
          connectionOk: true,
          complete: true,
          nowTs: localTs,
        });
        const newBook: OrderbookL2 = {
          timestamp: exchangeTs,
          seqId,
          bids,
          asks,
        };
        if (lastOkxBookBySymbol[sym] && lastOkxBookBySymbol[sym].seqId !== seqId) {
          prevOkxBookBySymbol[sym] = lastOkxBookBySymbol[sym];
        }
        lastOkxBookBySymbol[sym] = newBook;
        return newBook;
      }
    }
  } catch {
    // ignore OKX orderbook error
  }
  latestOkxOrderbookMetaBySymbol[sym] = buildMarketSnapshotMeta({
    exchange: 'OKX',
    instId,
    symbol: sym,
    sourceKind: 'STALE_CACHE',
    exchangeTs: 0,
    localTs: 0,
    seqId: null,
    connectionOk: false,
    complete: false,
  });
  return null;
}

export async function fetchRealBybitOrderbook(symbol: string): Promise<OrderbookL2> {
  const sym = symbol.toUpperCase();
  const now = Date.now();
  const cached = cachedOrderbooks[sym];
  if (cached && now - cached.fetchedAt < 1000) {
    return cached.book;
  }

  if (systemState.activeExchange === 'OKX') {
    const okxBook = await fetchRealOkxOrderbook(sym);
    if (okxBook) {
      cachedOrderbooks[sym] = { book: okxBook, fetchedAt: now };
      systemState.okxMarketDataHealthy = true;
      return okxBook;
    }
    if (systemState.mode === 'LIVE') {
      // Strict Stage 1 invariant: NEVER fall back to Bybit or synthetic orderbook in OKX LIVE
      systemState.okxMarketDataHealthy = false;
      return { timestamp: 0, seqId: 0, bids: [], asks: [] };
    }
  }

  try {
    const { ok, data, rttMs } = await fetchBybitPublicJson(
      `/v5/market/orderbook?category=linear&symbol=${encodeURIComponent(sym)}&limit=50`,
      4000
    );
    if (ok && data?.result) {
      systemState.pings.bybit = Math.min(150, Math.max(10, rttMs));
      const rawBids = data.result.b || [];
      const rawAsks = data.result.a || [];

      const bids = rawBids.map((b: string[]) => ({
        price: parseFloat(b[0]),
        qty: parseFloat(b[1]),
      }));

      const asks = rawAsks.map((a: string[]) => ({
        price: parseFloat(a[0]),
        qty: parseFloat(a[1]),
      }));

      if (bids.length > 0 && asks.length > 0) {
        const book: OrderbookL2 = {
          timestamp: parseInt(data.result.ts || Date.now().toString()),
          seqId: parseInt(data.result.u || Math.floor(Date.now() / 100).toString()),
          bids,
          asks,
        };

        cachedOrderbooks[sym] = { book, fetchedAt: now };
        return book;
      }
    }
  } catch (err) {
    console.warn(`Failed to fetch real Bybit book for ${sym}:`, err);
  }

  const fallbackOkxBook = await fetchRealOkxOrderbook(sym);
  if (fallbackOkxBook) {
    cachedOrderbooks[sym] = { book: fallbackOkxBook, fetchedAt: now };
    return fallbackOkxBook;
  }

  if (cached) return cached.book;

  const mid = resolveSafeSymbolFallbackPrice(sym);
  const inst = resolveInstrumentRules(sym, mid);
  const tick = inst.tickSize;
  const priceDecimals = tick < 0.01 ? 4 : tick < 0.1 ? 2 : 1;
  const bids = [];
  const asks = [];
  for (let i = 0; i < 50; i++) {
    bids.push({
      price: Number(Math.max(tick, mid - (i + 1) * tick).toFixed(priceDecimals)),
      qty: Number(Math.max(inst.minQty, (250 / Math.max(0.0001, mid)) * (1 + (i % 3) * 0.25)).toFixed(3)),
    });
    asks.push({
      price: Number((mid + (i + 1) * tick).toFixed(priceDecimals)),
      qty: Number(Math.max(inst.minQty, (250 / Math.max(0.0001, mid)) * (1 + (i % 3) * 0.25)).toFixed(3)),
    });
  }
  return { timestamp: Date.now(), seqId: Date.now(), bids, asks };
}

const cachedKlines: Record<string, { bars: KlineBar[]; fetchedAt: number }> = {};

async function fetchRealOkxKlines(symbol: string, interval: string = '5', limit: number = 60): Promise<KlineBar[]> {
  const sym = symbol.toUpperCase();
  try {
    const instId = toOkxSwapInstId(sym);
    const barMap: Record<string, string> = {
      '1': '1m',
      '3': '3m',
      '5': '5m',
      '15': '15m',
      '30': '30m',
      '60': '1H',
      '240': '4H',
      D: '1D',
    };
    const bar = barMap[interval] || '5m';
    const { ok, data } = await fetchOkxPublicJson(
      `/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${bar}&limit=${limit}`,
      4500
    );
    if (ok && Array.isArray(data?.data) && data.data.length > 0) {
      const bars: (KlineBar & { confirm?: string })[] = data.data
        .slice()
        .reverse()
        .map((row: string[]) => ({
          timestamp: parseInt(row[0], 10),
          open: parseFloat(row[1]),
          high: parseFloat(row[2]),
          low: parseFloat(row[3]),
          close: parseFloat(row[4]),
          volume: parseFloat(row[5]),
          turnover: parseFloat(row[7] || row[6] || '0'),
          confirm: row[8] !== undefined ? String(row[8]) : undefined,
        }))
        .filter((b: KlineBar) => b.close > 0);
      if (bars.length >= 15) {
        latestOkxKlinesMetaBySymbol[`${sym}_${interval}`] = {
          fetchedAt: Date.now(),
          sourceExchange: 'OKX',
          sourceKind: 'OKX_REST_WS',
        };
        return bars;
      }
    }
  } catch {
    // ignore OKX klines error
  }
  return [];
}

export async function fetchRealBybitKlines(symbol: string, interval: string = '5', limit: number = 60): Promise<KlineBar[]> {
  const sym = symbol.toUpperCase();
  const cacheKey = `${systemState.activeExchange}_${sym}_${interval}_${limit}`;
  const now = Date.now();
  const klineCacheTtlMs =
    interval === 'D' ? 600_000 : interval === '240' ? 180_000 : interval === '60' ? 60_000 : 12_000;
  const cached = cachedKlines[cacheKey];
  if (cached && now - cached.fetchedAt < klineCacheTtlMs) {
    return cached.bars;
  }

  if (systemState.activeExchange === 'OKX') {
    const okxBars = await fetchRealOkxKlines(sym, interval, limit);
    if (okxBars.length >= 15) {
      cachedKlines[cacheKey] = { bars: okxBars, fetchedAt: now };
      return okxBars;
    }
    if (systemState.mode === 'LIVE') {
      // Strict Stage 1 invariant: NEVER fall back to Bybit or synthetic candles in OKX LIVE
      systemState.okxMarketDataHealthy = false;
      return [];
    }
  }

  try {
    const { ok, data } = await fetchBybitPublicJson(
      `/v5/market/kline?category=linear&symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
      4500
    );
    if (ok && data) {
      const rawList = data?.result?.list;
      if (Array.isArray(rawList) && rawList.length > 0) {
        const bars: KlineBar[] = rawList
          .slice()
          .reverse()
          .map((row: string[]) => ({
            timestamp: parseInt(row[0], 10),
            open: parseFloat(row[1]),
            high: parseFloat(row[2]),
            low: parseFloat(row[3]),
            close: parseFloat(row[4]),
            volume: parseFloat(row[5]),
            turnover: parseFloat(row[6]),
          }))
          .filter((b) => b.close > 0);

        if (bars.length >= 15) {
          cachedKlines[cacheKey] = { bars, fetchedAt: now };
          latestOkxKlinesMetaBySymbol[`${sym}_${interval}`] = {
            fetchedAt: now,
            sourceExchange: 'BYBIT',
            sourceKind: 'BYBIT_FALLBACK',
          };
          return bars;
        }
      }
    }
  } catch (err) {
    console.warn(`Failed to fetch real klines for ${sym}:`, err);
  }

  const backupOkxBars = await fetchRealOkxKlines(sym, interval, limit);
  if (backupOkxBars.length >= 15) {
    cachedKlines[cacheKey] = { bars: backupOkxBars, fetchedAt: now };
    return backupOkxBars;
  }

  if (cached) return cached.bars;

  const basePrice = resolveSafeSymbolFallbackPrice(sym);
  const fallbackBars: KlineBar[] = [];
  let p = basePrice * 0.992;
  for (let i = 0; i < limit; i++) {
    const wave = Math.sin(i * 0.45) * (basePrice * 0.0022) + (i % 2 === 0 ? 1 : -0.6) * (basePrice * 0.0009);
    const open = p;
    const close = Number((p + wave).toFixed(4));
    const high = Number((Math.max(open, close) + basePrice * 0.0016).toFixed(4));
    const low = Number((Math.min(open, close) - basePrice * 0.0014).toFixed(4));
    fallbackBars.push({
      timestamp: now - (limit - i) * 300000,
      open,
      high,
      low,
      close,
      volume: 150 + (i % 7) * 25,
      turnover: (150 + (i % 7) * 25) * close,
    });
    p = close;
  }
  return fallbackBars;
}
const mtfContextCache: Record<string, { snapshot: MtfContextSnapshot; fetchedAt: number }> = {};

export async function buildSymbolMtfContext(sym: string, preloadedBars15m?: KlineBar[]): Promise<MtfContextSnapshot> {
  const key = String(sym || 'BTCUSDT').toUpperCase();
  const nowTs = Date.now();
  const cached = mtfContextCache[key];
  if (cached && nowTs - cached.fetchedAt < 45_000) {
    return cached.snapshot;
  }

  const [bars1m, bars5m, bars15m, bars1h, bars4h, bars1d] = await Promise.all([
    fetchRealBybitKlines(key, '1', 45).catch(() => []),
    fetchRealBybitKlines(key, '5', 45).catch(() => []),
    preloadedBars15m && preloadedBars15m.length >= 15
      ? Promise.resolve(preloadedBars15m)
      : fetchRealBybitKlines(key, '15', 45).catch(() => []),
    fetchRealBybitKlines(key, '60', 32).catch(() => []),
    fetchRealBybitKlines(key, '240', 24).catch(() => []),
    fetchRealBybitKlines(key, 'D', 18).catch(() => []),
  ]);

  const effective5m = bars5m.length >= 14 ? bars5m : aggregateBarsToTimeframe(bars1m, 5);
  const effective15m = bars15m.length >= 12 ? bars15m : aggregateBarsToTimeframe(effective5m, 15);
  const effective1h = bars1h.length >= 10 ? bars1h : aggregateBarsToTimeframe(effective15m, 60);

  const snapshot = buildMtfContextSnapshot({
    symbol: key,
    barsByTf: {
      '1m': bars1m,
      '5m': effective5m,
      '15m': effective15m,
      '1H': effective1h,
      '4H': bars4h,
      '1D': bars1d,
    } as Partial<Record<MtfTimeframeKey, KlineBar[]>>,
    nowTs,
  });

  mtfContextCache[key] = { snapshot, fetchedAt: nowTs };
  return snapshot;
}
