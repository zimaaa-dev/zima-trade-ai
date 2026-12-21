// exchange API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import path from 'path';
import { buildOkxPositionDiff } from '../lib/bot-engine-resilience.ts';
import { fetchRealBybitTickers, resetMarketDataCaches } from '../lib/market-data.ts';
import { convertOkxContractsToBaseQty, toOkxSwapInstId } from '../lib/okx-exchange.ts';
import { areOkxKeysConfigured, cancelAllOkxPendingAlgos, closeRealOkxLivePosition, executeOkxPrivateRequest, okxMissingStreaks, syncOkxAccountState } from '../lib/okx-live-execution.ts';
import { getOkxSwapInstrument, refreshOkxSwapInstrumentsCache } from '../lib/okx-market.ts';
import { savePersistedState, systemState } from '../lib/runtime-state.ts';
import { addBotLog, recordClosedPosition } from '../lib/trade-recording.ts';
import type { OkxPositionMode } from '../lib/okx-exchange.ts';

import type * as ServerModule from '../../server.ts';

export interface ExchangeDeps {
  buildFullSystemHealthPayload: typeof ServerModule.buildFullSystemHealthPayload;
  writeEnvFile: typeof ServerModule.writeEnvFile;
}

export function registerExchangeRoutes(app: Express, deps: ExchangeDeps): void {
  const {
    buildFullSystemHealthPayload,
    writeEnvFile,
  } = deps;

app.post('/api/exchange/select', async (req: Request, res: Response) => {
  const rawEx = String(req.body?.exchange || '').trim().toUpperCase();
  if (rawEx !== 'BYBIT' && rawEx !== 'OKX') {
    res.status(400).json({ error: 'Поддерживаемые биржи: BYBIT, OKX' });
    return;
  }
  systemState.activeExchange = rawEx;
  resetMarketDataCaches();
  if (rawEx === 'OKX') {
    await refreshOkxSwapInstrumentsCache(false).catch(() => {});
    if (areOkxKeysConfigured()) {
      await syncOkxAccountState().catch(() => {});
    }
  }
  await fetchRealBybitTickers().catch(() => {});
  savePersistedState();
  res.json({
    success: true,
    activeExchange: systemState.activeExchange,
    health: buildFullSystemHealthPayload(),
  });
});

app.post('/api/exchange/okx-mode', async (req: Request, res: Response) => {
  const demo = Boolean(req.body?.demo);
  systemState.okxDemoTrading = demo;
  process.env.OKX_DEMO_TRADING = demo ? 'true' : 'false';
  writeEnvFile(path.resolve(process.cwd(), '.env'), {
    OKX_DEMO_TRADING: demo ? 'true' : 'false',
  });
  let syncRes: Awaited<ReturnType<typeof syncOkxAccountState>> | null = null;
  if (areOkxKeysConfigured()) {
    syncRes = await syncOkxAccountState().catch(() => null);
  }
  savePersistedState();
  res.json({
    success: true,
    okxDemoTrading: systemState.okxDemoTrading,
    sync: syncRes,
    health: buildFullSystemHealthPayload(),
  });
});

app.get('/api/exchange/okx-positions', async (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (!areOkxKeysConfigured()) {
    res.status(400).json({ ok: false, error: 'OKX ключи не настроены' });
    return;
  }

  try {
    const [balRes, cfgRes, posRes, ordHistRes, posHistRes, ocoRes, condRes] = await Promise.all([
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/balance?ccy=USDT' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/config' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/positions?instType=SWAP' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/trade/orders-history?instType=SWAP&limit=20' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/positions-history?instType=SWAP&limit=20' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/trade/orders-algo-pending?instType=SWAP&ordType=oco' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/trade/orders-algo-pending?instType=SWAP&ordType=conditional' }),
    ]);

    const balRoot = Array.isArray(balRes.data) ? balRes.data[0] : null;
    const usdtDetail = Array.isArray(balRoot?.details)
      ? balRoot.details.find((d: any) => d.ccy === 'USDT')
      : null;
    const equityUsdt = parseFloat(usdtDetail?.eq || balRoot?.totalEq || '0');
    const availUsdt = parseFloat(usdtDetail?.availEq || usdtDetail?.cashBal || '0');
    const posMode: OkxPositionMode =
      cfgRes.ok && Array.isArray(cfgRes.data) && cfgRes.data[0]?.posMode === 'long_short_mode'
        ? 'long_short_mode'
        : systemState.okxPosMode || 'net_mode';
    const acctLv = cfgRes.ok && Array.isArray(cfgRes.data) && cfgRes.data[0]?.acctLv
      ? String(cfgRes.data[0].acctLv)
      : systemState.okxAccountLevel;

    const rawOpen = Array.isArray(posRes.data)
      ? posRes.data.filter((p: any) => Math.abs(parseFloat(p?.pos || '0')) > 0)
      : [];

    const diff = buildOkxPositionDiff({
      activePositions: systemState.activePositions,
      okxOpenPositions: rawOpen,
      okxPosMode: posMode,
      missingStreaks: okxMissingStreaks,
    });

    const recentOrdersHistory = (ordHistRes.ok && Array.isArray(ordHistRes.data) ? ordHistRes.data : []).map((o: any) => ({
      ordId: String(o?.ordId || ''),
      clOrdId: String(o?.clOrdId || ''),
      instId: String(o?.instId || ''),
      side: String(o?.side || ''),
      posSide: String(o?.posSide || ''),
      tdMode: String(o?.tdMode || ''),
      ordType: String(o?.ordType || ''),
      sz: String(o?.sz || ''),
      fillSz: String(o?.fillSz || ''),
      avgPx: String(o?.avgPx || ''),
      state: String(o?.state || ''),
      reduceOnly: String(o?.reduceOnly || ''),
      cancelSource: o?.cancelSource ? String(o.cancelSource) : undefined,
      cancelSourceReason: o?.cancelSourceReason ? String(o.cancelSourceReason) : undefined,
      cTime: Number(o?.cTime || 0) || 0,
      uTime: Number(o?.uTime || 0) || 0,
    }));

    const recentPositionsHistory = (posHistRes.ok && Array.isArray(posHistRes.data) ? posHistRes.data : []).map((h: any) => ({
      posId: String(h?.posId || ''),
      instId: String(h?.instId || ''),
      direction: String(h?.direction || ''),
      openAvgPx: parseFloat(String(h?.openAvgPx || '0')) || 0,
      closeAvgPx: parseFloat(String(h?.closeAvgPx || '0')) || 0,
      realizedPnl: parseFloat(String(h?.realizedPnl || h?.pnl || '0')) || 0,
      cTime: Number(h?.cTime || 0) || 0,
      uTime: Number(h?.uTime || 0) || 0,
    }));

    const pendingAlgos = [
      ...(ocoRes.ok && Array.isArray(ocoRes.data) ? ocoRes.data : []),
      ...(condRes.ok && Array.isArray(condRes.data) ? condRes.data : []),
    ].map((a: any) => ({
      algoId: String(a?.algoId || ''),
      instId: String(a?.instId || ''),
      ordType: String(a?.ordType || ''),
      side: String(a?.side || ''),
      posSide: String(a?.posSide || ''),
      sz: String(a?.sz || ''),
      tpTriggerPx: a?.tpTriggerPx ? String(a.tpTriggerPx) : undefined,
      slTriggerPx: a?.slTriggerPx ? String(a.slTriggerPx) : undefined,
      state: String(a?.state || ''),
    }));

    res.json({
      ok: posRes.ok,
      demoTrading: systemState.okxDemoTrading !== false,
      posMode,
      acctLv,
      equityUsdt: Number((equityUsdt || 0).toFixed(2)),
      availUsdt: Number((availUsdt || 0).toFixed(2)),
      positionsCount: diff.okxPositions.length,
      terminalLiveOkxCount: diff.terminalLiveOkxPositions.length,
      strayCount: diff.strayExchangePositions.length,
      ...diff,
      recentOrdersHistory,
      recentPositionsHistory,
      pendingAlgos,
      rawPositionsError: posRes.ok ? undefined : posRes.retMsg,
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'OKX diagnostic error' });
  }
});

app.post('/api/exchange/okx-close-stray', async (req: Request, res: Response) => {
  try {
    if (!areOkxKeysConfigured()) {
      res.status(400).json({ ok: false, error: 'OKX ключи не настроены' });
      return;
    }

    const rawInstIds = req.body?.instIds;
    const rawSingleInstId = req.body?.instId;
    if (rawInstIds !== undefined && !Array.isArray(rawInstIds)) {
      res.status(400).json({ ok: false, error: 'instIds must be an array of strings' });
      return;
    }
    if (rawSingleInstId !== undefined && typeof rawSingleInstId !== 'string') {
      res.status(400).json({ ok: false, error: 'instId must be a string' });
      return;
    }

    const requestedList: string[] = [];
    if (Array.isArray(rawInstIds)) {
      for (const item of rawInstIds) {
        if (typeof item !== 'string' || !item.trim()) {
          res.status(400).json({ ok: false, error: 'All instIds entries must be non-empty strings' });
          return;
        }
        requestedList.push(toOkxSwapInstId(item.trim()));
      }
    }
    if (typeof rawSingleInstId === 'string' && rawSingleInstId.trim()) {
      requestedList.push(toOkxSwapInstId(rawSingleInstId.trim()));
    }
    const requestedSet = new Set(requestedList);

    const [cfgRes, posRes] = await Promise.all([
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/config' }),
      executeOkxPrivateRequest({ method: 'GET', requestPath: '/api/v5/account/positions?instType=SWAP' }),
    ]);

    if (!posRes.ok) {
      res.status(502).json({ ok: false, error: posRes.retMsg || 'Не удалось получить позиции OKX' });
      return;
    }

    const posMode: OkxPositionMode =
      cfgRes.ok && Array.isArray(cfgRes.data) && cfgRes.data[0]?.posMode === 'long_short_mode'
        ? 'long_short_mode'
        : systemState.okxPosMode || 'net_mode';

    const rawPositions = Array.isArray(posRes.data) ? posRes.data : [];
    const diff = buildOkxPositionDiff({
      activePositions: systemState.activePositions,
      okxOpenPositions: rawPositions,
      okxPosMode: posMode,
      missingStreaks: okxMissingStreaks,
    });

    const targets =
      requestedSet.size > 0
        ? diff.okxPositions.filter((p) => requestedSet.has(p.instId))
        : diff.strayExchangePositions;

    const closed: Array<{ instId: string; symbol: string; side: 'LONG' | 'SHORT'; pnlUsdt: number; syncedTerminal: boolean }> = [];
    const failed: Array<{ instId: string; error: string }> = [];
    let cancelledOrphanAlgos = 0;

    for (const target of targets) {
      const inst = getOkxSwapInstrument(target.symbol);
      if (!inst) {
        failed.push({ instId: target.instId, error: `OKX instrument spec unverified for ${target.symbol}` });
        continue;
      }
      const baseQty = convertOkxContractsToBaseQty(Math.abs(target.posContracts), inst) || Math.abs(target.posContracts);
      const closeRes = await closeRealOkxLivePosition({
        symbol: target.symbol,
        side: target.side,
        baseQty,
      });

      if (!closeRes.ok) {
        failed.push({ instId: target.instId, error: closeRes.retMsg });
        continue;
      }

      let syncedTerminal = false;
      const idx = systemState.activePositions.findIndex(
        (p) => p.mode === 'LIVE' && p.exchange === 'OKX' && p.symbol === target.symbol && p.side === target.side
      );
      if (idx !== -1) {
        const removed = systemState.activePositions.splice(idx, 1)[0];
        const exitPx = target.markPx > 0 ? target.markPx : Number(removed.currentPrice) || removed.entryVwap;
        const dirSign = removed.side === 'LONG' ? 1 : -1;
        const estGross = (exitPx - removed.entryVwap) * dirSign * Number(removed.qty || 0);
        const estFees = (Number(removed.entryVwap || 0) + exitPx) * Number(removed.qty || 0) * 0.0005;
        const exitReason: 'TP_HIT' | 'SL_HIT' = estGross - estFees > 0 ? 'TP_HIT' : 'SL_HIT';
        const tradeRecord = recordClosedPosition(removed, exitPx, exitReason);
        addBotLog({
          botId: removed.botId || 'manual',
          botName: removed.botName || 'OKX Close',
          action: 'MANUAL_CLOSE',
          symbol: removed.symbol,
          side: removed.side,
          price: exitPx,
          pnl: tradeRecord.netPnlUsdt,
          message: `Закрыта позиция ${removed.side} ${removed.symbol} на OKX по $${exitPx} (итог: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT).`,
          rttMs: systemState.pings.okx,
        });
        syncedTerminal = true;
      } else {
        const strayExitPx = target.markPx > 0 ? target.markPx : target.avgPx;
        const strayEntryPx = target.avgPx > 0 ? target.avgPx : strayExitPx;
        const strayPosRecord = {
          id: `okx-stray-${target.symbol.toLowerCase()}-${Date.now()}`,
          symbol: target.symbol,
          side: target.side,
          qty: baseQty,
          entryVwap: strayEntryPx,
          currentPrice: strayExitPx,
          leverage: target.lever || 4,
          mode: 'LIVE',
          exchange: 'OKX',
          botId: 'system',
          botName: 'Синхронизация OKX (Вне терминала)',
          openedAt: target.createdAt || Date.now() - 3600_000,
        };
        const tradeRecord = recordClosedPosition(strayPosRecord, strayExitPx, 'MANUAL_CLOSE');
        addBotLog({
          botId: 'system',
          botName: 'Синхронизация OKX',
          action: 'MANUAL_CLOSE',
          symbol: target.symbol,
          side: target.side,
          price: strayExitPx,
          pnl: tradeRecord.netPnlUsdt,
          message: `Закрыта несинхронизированная позиция ${target.side} ${target.instId} на OKX по $${strayExitPx} (итог: ${tradeRecord.netPnlUsdt >= 0 ? '+' : ''}$${tradeRecord.netPnlUsdt.toFixed(2)} USDT).`,
          rttMs: systemState.pings.okx,
        });
      }

      closed.push({
        instId: target.instId,
        symbol: target.symbol,
        side: target.side,
        pnlUsdt: Number(target.uplUsdt.toFixed(2)),
        syncedTerminal,
      });
    }

    // Cancel any orphan pending algos on explicitly requested instIds that had 0 open position
    if (requestedSet.size > 0) {
      const targetInstIds = new Set(targets.map((t) => t.instId));
      for (const reqInst of requestedSet) {
        if (!targetInstIds.has(reqInst)) {
          cancelledOrphanAlgos += await cancelAllOkxPendingAlgos(reqInst);
        }
      }
    }

    savePersistedState();
    const syncAfter = await syncOkxAccountState({ forceReconcile: false }).catch(() => ({
      ok: false,
      equityUsdt: systemState.okxAccountEquityUsdt,
      availUsdt: systemState.okxAvailableBalanceUsdt,
      positionsCount: undefined,
    }));

    res.json({
      ok: failed.length === 0,
      closed,
      failed,
      cancelledOrphanAlgos,
      remainingPositionsCount: syncAfter.positionsCount ?? null,
      equityUsdt: syncAfter.equityUsdt ?? systemState.okxAccountEquityUsdt,
      availUsdt: syncAfter.availUsdt ?? systemState.okxAvailableBalanceUsdt,
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'OKX close-stray error' });
  }
});
}
