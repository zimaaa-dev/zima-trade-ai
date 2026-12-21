// market API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { normalizeOkxOpenPositions } from '../lib/bot-engine-resilience.ts';
import { calculateRiskFirewallOrderSize, checkMarketGuards, dynamicTPCollapse, executeMarketOrderL2 } from '../lib/engine-math.ts';
import { buildSymbolMtfContext, executeRealBybitV5Order, fetchRealBybitKlines, fetchRealBybitOrderbook, fetchRealBybitTickers, latestOkxOrderbookMetaBySymbol } from '../lib/market-data.ts';
import { toOkxSwapInstId } from '../lib/okx-exchange.ts';
import { resolveInstrumentForOrder } from '../lib/okx-instrument-registry.ts';
import { areOkxKeysConfigured, closeRealOkxLivePosition, executeOkxPrivateRequest, executeRealOkxLiveEntry, syncOkxAccountState } from '../lib/okx-live-execution.ts';
import { buildMarketSnapshotMeta, validateOkxOrderbookFreshness } from '../lib/okx-market-data.ts';
import { okxInstrumentRegistry, refreshOkxSwapInstrumentsCache, resolveInstrumentRules } from '../lib/okx-market.ts';
import { createPortfolioLedgerEntry } from '../lib/portfolio-ledger.ts';
import { acquirePositionOwnership, checkOwnershipForEntry } from '../lib/position-ownership.ts';
import { savePersistedState, syncVirtualPortfolioAndOwnershipState, systemState } from '../lib/runtime-state.ts';
import { dispatchTelegramNotification, emitAppNotification } from '../lib/telegram-bot.ts';
import { isKeyValid } from '../lib/telegram-defaults.ts';
import { addBotLog, recordClosedPosition } from '../lib/trade-recording.ts';
import { recordRiskEvent } from '../lib/wallet-risk.ts';
import type { ClosedTradeRecord } from '../lib/wallet-math.ts';
import type { ExchangeFillRecord } from '../lib/portfolio-ledger.ts';

export function registerMarketRoutes(app: Express, deps: Record<string, never>): void {

app.get('/api/market/orderbook', async (req: Request, res: Response) => {
  const symbol = (req.query.symbol as string) || 'BTCUSDT';
  const book = await fetchRealBybitOrderbook(symbol);
  res.json(book);
});

app.get('/api/market/screener', async (_req: Request, res: Response) => {
  const tickers = await fetchRealBybitTickers();
  res.json(tickers);
});

app.get('/api/market/verify-bybit-sync', async (req: Request, res: Response) => {
  const symbol = ((req.query.symbol as string) || 'BTCUSDT').toUpperCase();
  const t0 = Date.now();

  try {
    const [bybitTimeRes, bybitBookRes, bybitTickersRes] = await Promise.all([
      fetch('https://api.bybit.com/v5/market/time').catch(() => null),
      fetch(`https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${symbol}&limit=50`).catch(() => null),
      fetch(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`).catch(() => null),
    ]);

    const bybitRttMs = Date.now() - t0;
    const timeData = bybitTimeRes?.ok ? await bybitTimeRes.json().catch(() => null) : null;
    const bookData = bybitBookRes?.ok ? await bybitBookRes.json().catch(() => null) : null;
    const tickerData = bybitTickersRes?.ok ? await bybitTickersRes.json().catch(() => null) : null;

    const rawBybitTimeMs = timeData?.result?.timeNano
      ? Math.round(Number(timeData.result.timeNano) / 1e6)
      : timeData?.result?.timeSecond
      ? Number(timeData.result.timeSecond) * 1000
      : Date.now();
    const localTimeMs = Date.now();
    const clockDriftMs = localTimeMs - rawBybitTimeMs;

    const rawBids: string[][] = bookData?.result?.b || [];
    const rawAsks: string[][] = bookData?.result?.a || [];
    const bestBid = rawBids[0] ? parseFloat(rawBids[0][0]) : 0;
    const bestAsk = rawAsks[0] ? parseFloat(rawAsks[0][0]) : 0;
    const spreadUsdt = bestAsk > 0 && bestBid > 0 ? Number((bestAsk - bestBid).toFixed(4)) : 0;
    const spreadBps = bestBid > 0 ? Number(((spreadUsdt / bestBid) * 10000).toFixed(2)) : 0;

    let bidVol = 0;
    let askVol = 0;
    for (const b of rawBids) bidVol += parseFloat(b[1]);
    for (const a of rawAsks) askVol += parseFloat(a[1]);
    const realObi = bidVol + askVol > 0 ? Number(((bidVol - askVol) / (bidVol + askVol)).toFixed(4)) : 0;

    const tickerItem = tickerData?.result?.list?.[0];
    const matchingPositions = systemState.activePositions.filter((p) => p.symbol === symbol);

    res.json({
      verified: true,
      timestamp: localTimeMs,
      symbol,
      bybitAudit: {
        apiEndpoint: 'https://api.bybit.com/v5',
        bybitServerTimeMs: rawBybitTimeMs,
        localServerTimeMs: localTimeMs,
        clockDriftMs,
        roundTripLatencyMs: bybitRttMs,
        seqId: bookData?.result?.u ? parseInt(bookData.result.u, 10) : null,
        orderbookTs: parseInt(bookData?.result?.ts || '0', 10),
        rawBybitLastPrice: tickerItem?.lastPrice ? parseFloat(tickerItem.lastPrice) : bestBid,
        rawBybit24hVolume: tickerItem?.volume24h ? parseFloat(tickerItem.volume24h) : 0,
        rawBybitTurnover24h: tickerItem?.turnover24h ? parseFloat(tickerItem.turnover24h) : 0,
        fundingRate: tickerItem?.fundingRate ? parseFloat(tickerItem.fundingRate) : 0.0001,
        nextFundingTime: tickerItem?.nextFundingTime ? parseInt(tickerItem.nextFundingTime, 10) : 0,
        bestBid,
        bestAsk,
        spreadUsdt,
        spreadBps,
        depth50BidsCount: rawBids.length,
        depth50AsksCount: rawAsks.length,
        top5Bids: rawBids.slice(0, 5).map((b) => ({ price: parseFloat(b[0]), qty: parseFloat(b[1]) })),
        top5Asks: rawAsks.slice(0, 5).map((a) => ({ price: parseFloat(a[0]), qty: parseFloat(a[1]) })),
        calculatedObi: realObi,
      },
      internalState: {
        screenerPrice: systemState.screenerSymbols.find((s) => s.symbol === symbol)?.price || bestBid,
        cachedPingBybit: systemState.pings.bybit,
        activePositionsCount: matchingPositions.length,
        activePositions: matchingPositions,
        isKillSwitchActive: systemState.isKillSwitchActive,
        botTradingEnabled: systemState.botTradingEnabled,
        capitalUsdt: systemState.capitalUsdt,
        rolling24hPnlUsdt: systemState.rolling24hPnlUsdt,
      },
    });
  } catch (err: any) {
    res.status(500).json({ verified: false, error: err.message });
  }
});

app.get(['/verify-bybit-live.py', '/scripts/verify_bybit_live.py'], (_req: Request, res: Response) => {
  const filePath = path.resolve(process.cwd(), 'scripts', 'verify_bybit_live.py');
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.send(fs.readFileSync(filePath, 'utf-8'));
  } else {
    res.status(404).send('# Verification script not found');
  }
});

app.get(['/verify.sh', '/scripts/verify_bybit.sh'], (_req: Request, res: Response) => {
  const filePath = path.resolve(process.cwd(), 'scripts', 'verify_bybit.sh');
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
    res.send(fs.readFileSync(filePath, 'utf-8'));
  } else {
    res.status(404).send('# Runner script not found');
  }
});

app.get('/api/positions', (_req: Request, res: Response) => {
  res.json({
    mode: systemState.mode,
    activeExchange: systemState.activeExchange,
    okxDemoTrading: systemState.okxDemoTrading !== false,
    okxExchangePositions: systemState.okxCachedOpenPositions || [],
    positions: systemState.activePositions,
    limitOrders: systemState.limitOrdersQueue,
  });
});

app.post('/api/risk/calculate-size', (req: Request, res: Response) => {
  const { symbol, side, entryPrice, stopLossPrice, requestedLeverage } = req.body;
  const inst = resolveInstrumentRules(symbol, parseFloat(entryPrice));

  const result = calculateRiskFirewallOrderSize({
    capital: systemState.capitalUsdt + systemState.totalRealizedPnlUsdt,
    entryPrice: parseFloat(entryPrice),
    stopLossPrice: parseFloat(stopLossPrice),
    side,
    requestedLeverage: parseInt(requestedLeverage) || 10,
    instrument: inst,
    riskPctLimit: 0.015,
  });

  res.json(result);
});

app.post('/api/orders/execute', async (req: Request, res: Response) => {
  const { symbol, side, orderType, qty, limitPrice, stopLossPrice, tpGrid } = req.body;
  const activeEx = systemState.activeExchange || 'OKX';
  if (systemState.isKillSwitchActive) {
    res.status(403).json({ success: false, reason: 'Order blocked by active Risk Firewall Kill-Switch' });
    return;
  }
  if (systemState.mode === 'LIVE' && activeEx === 'OKX') {
    if (systemState.runtimePhase !== 'READY') {
      res.status(403).json({
        success: false,
        reason: `OKX LIVE заблокирован в фазе ${systemState.runtimePhase}. Дождитесь завершения Startup Reconciliation.`,
      });
      return;
    }
    if ((systemState.unverifiedProtectionSymbols || []).length > 0) {
      res.status(403).json({
        success: false,
        reason: `Открытие новых позиций остановлено: неподтверждённый SL у ${systemState.unverifiedProtectionSymbols.join(', ')}`,
      });
      return;
    }
    if ((systemState.orphanedSymbols || []).includes(String(symbol || '').toUpperCase())) {
      res.status(403).json({
        success: false,
        reason: `Пара ${String(symbol || '').toUpperCase()} помечена как ORPHANED после сверки OKX. Сначала проведите ручную сверку.`,
      });
      return;
    }
  }

  syncVirtualPortfolioAndOwnershipState();
  const manualVpId = 'vp-trend-momentum';
  const ownershipCheck = checkOwnershipForEntry({
    ownershipRecords: systemState.positionOwnership || [],
    symbol: String(symbol || ''),
    side: side === 'SHORT' ? 'SHORT' : 'LONG',
    strategyId: 'manual-terminal',
    portfolioId: manualVpId,
    okxPosMode: systemState.okxPosMode || 'net_mode',
  });
  if (!ownershipCheck.allowed) {
    recordRiskEvent({
      severity: 'WARNING',
      code: 'OWNERSHIP_CONFLICT',
      symbol: String(symbol || '').toUpperCase(),
      strategyId: 'manual-terminal',
      virtualPortfolioId: manualVpId,
      reason: ownershipCheck.reason || 'Конфликт владения символом',
      actionTaken: 'MANUAL_ORDER_BLOCKED',
    });
    res.status(409).json({
      success: false,
      reason: `Позиция по ${String(symbol || '').toUpperCase()} уже занята (${ownershipCheck.reason})`,
    });
    return;
  }

  const book = await fetchRealBybitOrderbook(symbol);
  if (!book || book.bids.length === 0 || book.asks.length === 0) {
    res.status(400).json({ success: false, reason: `Свежий стакан ${activeEx} для ${symbol} недоступен` });
    return;
  }

  if (systemState.mode === 'LIVE' && activeEx === 'OKX') {
    const symKey = String(symbol || '').toUpperCase();
    const rawMeta = latestOkxOrderbookMetaBySymbol[symKey];
    const meta = rawMeta
      ? { ...rawMeta, ageMs: rawMeta.localTs > 0 ? Math.max(0, Date.now() - rawMeta.localTs) : Number.POSITIVE_INFINITY }
      : buildMarketSnapshotMeta({
          exchange: 'OKX',
          instId: toOkxSwapInstId(symKey),
          symbol: symKey,
          sourceKind: 'STALE_CACHE',
          exchangeTs: 0,
          localTs: 0,
          connectionOk: false,
          complete: false,
        });
    const obVerdict = validateOkxOrderbookFreshness({
      book,
      meta,
      mode: systemState.mode,
      activeExchange: activeEx,
    });
    if (!obVerdict.allowed) {
      res.status(400).json({ success: false, reason: `OKX Market Data Gate: ${obVerdict.reason}` });
      return;
    }
    await refreshOkxSwapInstrumentsCache(false).catch(() => {});
    const specCheck = resolveInstrumentForOrder({
      state: okxInstrumentRegistry,
      symbol: symKey,
      mode: systemState.mode,
      activeExchange: activeEx,
      referencePrice: book.bids[0].price,
    });
    if (!specCheck.ok) {
      res.status(400).json({ success: false, reason: specCheck.reason || `Спецификация OKX для ${symKey} не подтверждена` });
      return;
    }
  }

  const inst = resolveInstrumentRules(symbol, book.bids[0]?.price);

  // Check Spread Guard
  const bestBid = book.bids[0].price;
  const bestAsk = book.asks[0].price;
  const guards = checkMarketGuards({
    bestBid,
    bestAsk,
    minutesToNextFunding: 45,
    projectedFundingRate: 0.0001,
    side,
    maxSpreadPct: 0.0025,
  });

  if (!guards.passed) {
    res.status(400).json({ success: false, reason: guards.reason });
    return;
  }

  // Calculate dynamic TP collapse
  const collapsedTPs = dynamicTPCollapse(parseFloat(qty), tpGrid || [], inst);

  if (orderType === 'MARKET') {
    const t0 = Date.now();
    const takerFeeRate = activeEx === 'OKX' ? 0.0005 : 0.00055;
    const exec = executeMarketOrderL2(book, side === 'LONG' ? 'BUY' : 'SELL', parseFloat(qty), takerFeeRate);
    let liveExchangeOrder: {
      attempted: boolean;
      ok: boolean;
      orderId?: string;
      algoId?: string;
      executedBaseQty?: number;
      retMsg?: string;
    } | undefined;

    if (systemState.mode === 'LIVE') {
      if (activeEx === 'OKX') {
        const priceDecimals = inst.tickSize < 0.01 ? 4 : inst.tickSize < 0.1 ? 2 : 1;
        liveExchangeOrder = await executeRealOkxLiveEntry({
          symbol,
          side,
          baseQty: exec.executedQty,
          leverage: 4,
          slPrice: parseFloat(stopLossPrice) || undefined,
          tpPrice: collapsedTPs[0]?.price || undefined,
          priceDecimals,
          strategyId: 'manual-terminal',
          virtualPortfolioId: 'manual-terminal',
        });
        if (!liveExchangeOrder.ok) {
          res.status(400).json({
            success: false,
            reason: `OKX Live ордер отклонён: ${liveExchangeOrder.retMsg}`,
            liveExchangeOrder,
          });
          return;
        }
      } else if (isKeyValid(process.env.BYBIT_API_KEY) && isKeyValid(process.env.BYBIT_API_SECRET)) {
        liveExchangeOrder = await executeRealBybitV5Order({
          symbol,
          side: side === 'LONG' ? 'Buy' : 'Sell',
          orderType: 'Market',
          qty: String(exec.executedQty),
          stopLoss: stopLossPrice ? String(stopLossPrice) : undefined,
          takeProfit: collapsedTPs[0]?.price ? String(collapsedTPs[0].price) : undefined,
        });
        if (!liveExchangeOrder.ok) {
          res.status(400).json({
            success: false,
            reason: `Bybit Live ордер отклонён: ${liveExchangeOrder.retMsg}`,
            liveExchangeOrder,
          });
          return;
        }
      }
    }

    const executedQty =
      liveExchangeOrder?.ok && liveExchangeOrder.executedBaseQty && liveExchangeOrder.executedBaseQty > 0
        ? liveExchangeOrder.executedBaseQty
        : exec.executedQty;

    const posLeverage = activeEx === 'OKX' ? 4 : 10;
    const newPos = {
      id: liveExchangeOrder?.orderId || `pos-${symbol.toLowerCase()}-${Date.now().toString().slice(-4)}`,
      symbol,
      side,
      qty: executedQty,
      entryVwap: exec.vwapPrice,
      currentPrice: side === 'LONG' ? bestBid : bestAsk,
      unrealizedPnl: 0.0,
      leverage: posLeverage,
      marginType: 'ISOLATED',
      mode: systemState.mode,
      exchange: activeEx,
      okxDemo: activeEx === 'OKX' ? systemState.okxDemoTrading !== false : undefined,
      exchangeOrderId: liveExchangeOrder?.orderId,
      exchangeAlgoId: liveExchangeOrder?.algoId,
      slPrice: parseFloat(stopLossPrice),
      initialSlPrice: parseFloat(stopLossPrice),
      tpGrid: collapsedTPs,
      fundingPaid: 0.0,
      openedAt: Date.now(),
      botId: 'manual-terminal',
      botName: 'Ручной терминал',
      virtualPortfolioId: manualVpId,
    };

    systemState.activePositions.unshift(newPos);
    systemState.positionOwnership = acquirePositionOwnership(systemState.positionOwnership || [], {
      symbol,
      side,
      ownerStrategyId: 'manual-terminal',
      ownerPortfolioId: manualVpId,
      clientOrderId: newPos.id,
      exchangeOrderId: liveExchangeOrder?.orderId ?? null,
    });
    const manualFill: ExchangeFillRecord = {
      id: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      clientOrderId: newPos.id,
      exchangeOrderId: liveExchangeOrder?.orderId ?? null,
      strategyId: 'manual-terminal',
      virtualPortfolioId: manualVpId,
      symbol,
      side,
      filledQty: executedQty,
      fillPrice: exec.vwapPrice,
      feeUsdt: Number((exec.vwapPrice * executedQty * takerFeeRate).toFixed(4)),
      mode: systemState.mode,
    };
    systemState.exchangeFills = [manualFill, ...(systemState.exchangeFills || [])].slice(0, 200);
    const manualMargin = Number(((exec.vwapPrice * executedQty) / posLeverage).toFixed(4));
    const syncedManualPortfolios = syncVirtualPortfolioAndOwnershipState();
    const manualVp = syncedManualPortfolios.find((v) => v.id === manualVpId);
    systemState.portfolioLedger = [
      createPortfolioLedgerEntry({
        virtualPortfolioId: manualVpId,
        strategyId: 'manual-terminal',
        symbol,
        eventType: 'RESERVE_MARGIN',
        amountUsdt: -manualMargin,
        balanceAfterUsdt: manualVp?.freeCapitalUsdt ?? systemState.capitalUsdt,
        clientOrderId: newPos.id,
        exchangeOrderId: liveExchangeOrder?.orderId,
        description: `Резерв маржи ${side} ${symbol} (${executedQty}) в ручном терминале`,
      }),
      ...(systemState.portfolioLedger || []),
    ].slice(0, 300);
    savePersistedState();

    const exSourceLabel =
      liveExchangeOrder?.ok && activeEx === 'OKX'
        ? systemState.okxDemoTrading
          ? 'OKX V5 Demo API'
          : 'OKX V5 Live API'
        : liveExchangeOrder?.ok
        ? 'Bybit V5 Live API'
        : `${activeEx} L2 VWAP`;

    emitAppNotification({
      category: 'TRADE_OPEN',
      severity: 'INFO',
      title: `🟢 Ордер исполнен (${activeEx}): ${symbol} ${side} ${posLeverage}x`,
      message: `Вход VWAP $${newPos.entryVwap.toFixed(2)}, объем ${newPos.qty}, SL $${newPos.slPrice.toFixed(2)}`,
      symbol,
      isUrgent: false,
    });

    dispatchTelegramNotification({
      category: 'OPEN',
      title: `🟢 ОТКРЫТ ОРДЕР · ${symbol} ${side} ${posLeverage}x`,
      htmlBody: `• <b>Источник:</b> Ручной терминал L2 (${exSourceLabel})\n• <b>Инструмент:</b> #${symbol} (${side})\n• <b>Цена входа VWAP:</b> $${newPos.entryVwap.toFixed(2)}\n• <b>Объем:</b> ${newPos.qty}\n• <b>Stop-Loss:</b> $${newPos.slPrice.toFixed(2)}`,
      plainPreview: `Ручной вход ${side} ${symbol} (${newPos.qty}) по $${newPos.entryVwap.toFixed(2)}, SL $${newPos.slPrice.toFixed(2)}`,
      symbol,
      isManualOrUrgent: true,
    }).catch(() => {});

    res.json({
      success: true,
      execution: exec,
      collapsedTPs,
      simulatedDelayMs: Math.max(12, (activeEx === 'OKX' ? systemState.pings.okx : systemState.pings.bybit) + (Date.now() - t0)),
      position: newPos,
      liveExchangeOrder,
    });
  } else {
    // Limit order placement: calculate real queueAheadQty from actual Bybit L2 orderbook levels
    const parsedLimit = parseFloat(limitPrice);
    const relevantLevels =
      side === 'LONG'
        ? book.bids.filter((b) => b.price >= parsedLimit)
        : book.asks.filter((a) => a.price <= parsedLimit);
    const realQueueDepth = relevantLevels.reduce((acc, lvl) => acc + lvl.qty, 0);
    const queueAheadQty = Number(Math.max(inst.minQty, realQueueDepth > 0 ? realQueueDepth : (book.bids[0]?.qty || 1.0)).toFixed(3));

    const newLimit = {
      id: `ord-${symbol.toLowerCase()}-${Date.now().toString().slice(-4)}`,
      symbol,
      side: side === 'LONG' ? 'BUY' : 'SELL',
      limitPrice: parsedLimit,
      qty: parseFloat(qty),
      queueAheadQty,
      volumeSincePlacement: 0.0,
      status: 'PENDING_LIMIT',
      createdTs: Date.now(),
    };

    systemState.limitOrdersQueue.unshift(newLimit);
    savePersistedState();

    res.json({
      success: true,
      limitOrder: newLimit,
      collapsedTPs,
    });
  }
});

app.post('/api/positions/close', async (req: Request, res: Response) => {
  const { id } = req.body;
  const idx = systemState.activePositions.findIndex((p) => p.id === id);
  if (idx !== -1) {
    const target = systemState.activePositions[idx];
    let liveExitPx = Number(target.currentPrice) || target.entryVwap;
    const tickers = await fetchRealBybitTickers().catch(() => []);
    const liveTicker = tickers.find((t) => t.symbol === target.symbol);
    if (liveTicker && liveTicker.price > 0) {
      liveExitPx = liveTicker.price;
    }

    if (target.mode === 'LIVE' && target.exchange === 'OKX') {
      const okxSnap = await executeOkxPrivateRequest({
        method: 'GET',
        requestPath: '/api/v5/account/positions?instType=SWAP',
      }).catch(() => ({ ok: false, data: null }));
      if (okxSnap.ok && Array.isArray(okxSnap.data)) {
        const normalized = normalizeOkxOpenPositions(okxSnap.data, systemState.okxPosMode || 'net_mode');
        const match = normalized.find((o) => o.symbol === target.symbol && o.side === target.side);
        if (match) {
          if (match.markPx > 0) liveExitPx = match.markPx;
          if (match.avgPx > 0) target.entryVwap = match.avgPx;
        }
      }
      const closeRes = await closeRealOkxLivePosition({
        symbol: target.symbol,
        side: target.side,
        baseQty: target.qty,
        algoId: target.exchangeAlgoId,
      });
      if (!closeRes.ok) {
        res.status(502).json({ error: `Не удалось закрыть позицию на OKX: ${closeRes.retMsg}` });
        return;
      }
    }
    const closed = systemState.activePositions.splice(idx, 1)[0];
    closed.currentPrice = liveExitPx;
    const trade = recordClosedPosition(closed, liveExitPx, 'MANUAL_CLOSE');
    addBotLog({
      botId: closed.botId || 'manual',
      botName: closed.botName || 'Оператор',
      action: 'MANUAL_CLOSE',
      symbol: closed.symbol,
      side: closed.side,
      price: liveExitPx,
      pnl: trade.netPnlUsdt,
      message: `Позиция ${closed.symbol} закрыта вручную по $${liveExitPx}. Чистый PnL: ${trade.netPnlUsdt >= 0 ? '+' : ''}$${trade.netPnlUsdt.toFixed(2)} USDT.`,
      rttMs: closed.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
    });
    if (closed.mode === 'LIVE' && closed.exchange === 'OKX') {
      syncOkxAccountState().catch(() => {});
    }
    res.json({ success: true, closed, trade });
  } else {
    res.status(404).json({ error: 'Position not found' });
  }
});

app.post('/api/positions/close-all', async (_req: Request, res: Response) => {
  const closedTradesList: ClosedTradeRecord[] = [];
  const errors: string[] = [];
  const [tickers, okxSnap] = await Promise.all([
    fetchRealBybitTickers().catch(() => []),
    systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX' && areOkxKeysConfigured()
      ? executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/positions?instType=SWAP' }).catch(() => ({ ok: false, data: null }))
      : Promise.resolve({ ok: false, data: null }),
  ]);
  const liveTickerMap: Record<string, number> = {};
  for (const t of tickers) {
    liveTickerMap[t.symbol] = t.price;
  }
  const okxLiveNormalized =
    okxSnap.ok && Array.isArray(okxSnap.data)
      ? normalizeOkxOpenPositions(okxSnap.data, systemState.okxPosMode || 'net_mode')
      : [];

  for (let i = systemState.activePositions.length - 1; i >= 0; i--) {
    const pos = systemState.activePositions[i];
    let liveExitPx = liveTickerMap[pos.symbol] || Number(pos.currentPrice) || pos.entryVwap;
    if (pos.mode === 'LIVE' && pos.exchange === 'OKX') {
      const okxMatch = okxLiveNormalized.find((o) => o.symbol === pos.symbol && o.side === pos.side);
      if (okxMatch) {
        if (okxMatch.markPx > 0) liveExitPx = okxMatch.markPx;
        if (okxMatch.avgPx > 0) pos.entryVwap = okxMatch.avgPx;
      }
      const closeRes = await closeRealOkxLivePosition({
        symbol: pos.symbol,
        side: pos.side,
        baseQty: pos.qty,
        algoId: pos.exchangeAlgoId,
      });
      if (!closeRes.ok) {
        errors.push(`${pos.symbol}: ${closeRes.retMsg}`);
        continue;
      }
    }
    systemState.activePositions.splice(i, 1);
    pos.currentPrice = liveExitPx;
    const trade = recordClosedPosition(pos, liveExitPx, 'MANUAL_CLOSE');
    closedTradesList.push(trade);
    addBotLog({
      botId: pos.botId || 'manual',
      botName: pos.botName || 'Оператор',
      action: 'MANUAL_CLOSE',
      symbol: pos.symbol,
      side: pos.side,
      price: liveExitPx,
      pnl: trade.netPnlUsdt,
      message: `Позиция ${pos.symbol} закрыта оператором по $${liveExitPx}. Чистый PnL: ${trade.netPnlUsdt >= 0 ? '+' : ''}$${trade.netPnlUsdt.toFixed(2)} USDT.`,
      rttMs: pos.exchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
    });
  }
  savePersistedState();
  if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX') {
    syncOkxAccountState().catch(() => {});
  }
  res.json({
    success: errors.length === 0,
    closedCount: closedTradesList.length,
    closedTrades: closedTradesList,
    errors: errors.length > 0 ? errors : undefined,
  });
});

app.get(['/api/market/klines', '/api/bybit/klines'], async (req: Request, res: Response) => {
  try {
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
    const interval = String(req.query.interval || '5');
    const limit = Math.min(200, Math.max(10, parseInt(String(req.query.limit || '100'), 10)));
    const bars = await fetchRealBybitKlines(symbol, interval, limit);
    res.json({ success: true, symbol, interval, count: bars.length, list: bars });
  } catch (err: any) {
    res.status(500).json({ error: `Klines fetch error: ${err.message}` });
  }
});

app.get('/api/mtf/context', async (req: Request, res: Response) => {
  try {
    const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
    const snapshot = await buildSymbolMtfContext(symbol);
    res.json({ ok: true, symbol, snapshot });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'MTF context error' });
  }
});
}
