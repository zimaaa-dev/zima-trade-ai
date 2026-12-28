// system API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getMskDayWindow } from '../lib/engine-math.ts';
import { areOkxKeysConfigured, runStartupReconciliation, syncOkxAccountState } from '../lib/okx-live-execution.ts';
import { savePersistedState, systemState } from '../lib/runtime-state.ts';
import { PROD_NODE_URL, SERVICE_SECRET, emitAppNotification } from '../lib/telegram-bot.ts';
import { isLoopbackAddress, safeEqualStrings } from '../lib/auth-security.ts';
import { isKeyValid } from '../lib/telegram-defaults.ts';
import { calculatePortfolioSummary, computeWorkingCapitalUsdt } from '../lib/wallet-math.ts';
import { resetTradingStatistics } from '../lib/stats-reset.ts';
import { buildTradingMetrics } from '../lib/trading-metrics.ts';

import type * as ServerModule from '../../server.ts';

export interface SystemDeps {
  buildFullSystemHealthPayload: typeof ServerModule.buildFullSystemHealthPayload;
  executeSystemFactoryReset: typeof ServerModule.executeSystemFactoryReset;
  authState: typeof ServerModule.authState;
  extractAuthToken: typeof ServerModule.extractAuthToken;
  verifySessionToken: typeof ServerModule.verifySessionToken;
}

export function registerSystemRoutes(app: Express, deps: SystemDeps): void {
  const {
    buildFullSystemHealthPayload,
    executeSystemFactoryReset,
    authState,
    extractAuthToken,
    verifySessionToken,
  } = deps;

app.get(['/api/system/health', '/api/health'], (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const payload = buildFullSystemHealthPayload();
    // Unauthenticated callers only get liveness (status/uptime/timestamp); balances, PnL,
    // node topology and trading flags require a session or the local service secret.
    const serviceHeader = req.headers['x-zima-service'];
    const authorized =
      Boolean(verifySessionToken(extractAuthToken(req))) ||
      authState.requireAuth === false ||
      (Boolean(SERVICE_SECRET) &&
        isLoopbackAddress(req.socket?.remoteAddress) &&
        typeof serviceHeader === 'string' &&
        safeEqualStrings(serviceHeader, SERVICE_SECRET));
    if (authorized) {
      res.json(payload);
    } else {
      res.json({ status: payload.status, uptimeSec: payload.uptimeSec, timestamp: payload.timestamp });
    }
  } catch (err: any) {
    res.status(500).json({
      status: 'DEGRADED',
      error: err?.message || 'Error generating system health',
    });
  }
});

// Operator metrics from the append-only ledger (survives statistics resets) and
// the AI trade knowledge base: decisions by confidence band, trade summary with
// Wilson interval, profit factor, calibration model.
app.get('/api/system/metrics', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    res.json(buildTradingMetrics());
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error building trading metrics' });
  }
});

app.get('/api/system/cloudflare', (_req: Request, res: Response) => {
  let tunnelUrl: string | null = process.env.CLOUDFLARE_TUNNEL_URL || null;
  let isRunning = false;

  try {
    const homedir = os.homedir();
    const candidates = [
      path.join(homedir, '.pm2', 'logs', 'cf-tunnel-error.log'),
      path.join(homedir, '.pm2', 'logs', 'cf-tunnel-out.log'),
      path.join(process.cwd(), 'data', 'tunnel_url.txt'),
    ];

    for (const f of candidates) {
      if (fs.existsSync(f)) {
        const text = fs.readFileSync(f, 'utf-8');
        const matches = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/gi);
        if (matches && matches.length > 0) {
          tunnelUrl = matches[matches.length - 1];
          break;
        }
      }
    }

    try {
      const pm2Res = execSync('pm2 jlist', { encoding: 'utf-8', timeout: 3000 });
      const pm2Data = JSON.parse(pm2Res);
      const cfProc = Array.isArray(pm2Data) && pm2Data.find((p: any) => p.name === 'cf-tunnel');
      if (cfProc && cfProc.pm2_env?.status === 'online') {
        isRunning = true;
      }
    } catch {
      // ignore
    }
  } catch {
    // ignore
  }

  res.json({
    enabled: true,
    isRunning,
    tunnelUrl: tunnelUrl || null,
    watchdogConfig: {
      workerDir: '(cloudflare dashboard)',
      cronInterval: '60s',
      healthUrl: PROD_NODE_URL ? `${PROD_NODE_URL}/api/system/health` : null,
      bybitProxyPath: '/bybit/v5/',
      telegramProxyPath: '/telegram/bot',
    },
  });
});

app.post('/api/system/mode', async (req: Request, res: Response) => {
  const { mode } = req.body;
  if (mode !== 'LIVE') {
    res.status(400).json({ error: 'Single LIVE mode: SHADOW was removed' });
    return;
  }
  if (mode === 'LIVE' && systemState.isKillSwitchActive) {
    res.status(403).json({ error: 'Невозможно включить LIVE-режим пока активен Risk Kill-Switch.' });
    return;
  }

  const bybitKeysConfigured = isKeyValid(process.env.BYBIT_API_KEY) && isKeyValid(process.env.BYBIT_API_SECRET);
  const okxKeysConfigured = areOkxKeysConfigured();
  const activeEx = systemState.activeExchange || 'OKX';

  if (mode === 'LIVE') {
    if (activeEx === 'OKX') {
      if (!okxKeysConfigured) {
        res.status(400).json({
          error: 'Для LIVE-торговли на OKX сначала укажите OKX_API_KEY, OKX_API_SECRET и OKX_PASSPHRASE во вкладке «ТГ-Бот & API».',
        });
        return;
      }
      const okxSync = await syncOkxAccountState();
      if (!okxSync.ok) {
        res.status(400).json({
          error: `Проверка ключей OKX (${systemState.okxDemoTrading ? 'Demo' : 'Live'}) не пройдена: ${okxSync.retMsg}`,
        });
        return;
      }
      if (okxSync.acctLv === '1') {
        res.status(400).json({
          error: 'Аккаунт OKX сейчас в «Простом режиме (Spot-only, acctLv=1)»! Чтобы торговать фьючерсами USDT-SWAP, в OKX Demo откройте фьючерсы (⚙️) → Режим аккаунта → «Единая валюта (Single-currency margin)».',
        });
        return;
      }
    } else if (activeEx === 'BYBIT' && !bybitKeysConfigured) {
      res.status(400).json({
        error: 'Для LIVE-торговли на Bybit сначала укажите BYBIT_API_KEY и BYBIT_API_SECRET во вкладке «ТГ-Бот & API».',
      });
      return;
    }
  }

  systemState.mode = mode;
  if (mode === 'LIVE' && activeEx === 'OKX') {
    await runStartupReconciliation().catch(() => {});
    systemState.capitalUsdt = computeWorkingCapitalUsdt({
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      exchangeEquityUsdt: systemState.okxAccountEquityUsdt,
      fallbackCapitalUsdt: systemState.capitalUsdt,
      capitalCapUsdt: systemState.tradingCapitalCapUsdt,
    });
  } else {
    systemState.runtimePhase = 'READY';
    systemState.orphanedSymbols = [];
  }
  savePersistedState(true);
  res.json({
    success: true,
    mode: systemState.mode,
    activeExchange: activeEx,
    runtimePhase: systemState.runtimePhase,
    dcaEnabled: false,
    orphanedSymbols: systemState.orphanedSymbols,
    bybitKeysConfigured,
    okxKeysConfigured,
    okxDemoTrading: systemState.okxDemoTrading,
    executionBackend:
      mode === 'LIVE' && activeEx === 'OKX' && okxKeysConfigured
        ? systemState.okxDemoTrading
          ? 'OKX_V5_DEMO_HMAC'
          : 'OKX_V5_LIVE_HMAC'
        : mode === 'LIVE' && activeEx === 'BYBIT' && bybitKeysConfigured
        ? 'BYBIT_V5_LIVE_HMAC'
        : `${activeEx}_L2_SHADOW_SIMULATION`,
  });
});

app.post('/api/kill-switch/trigger', (req: Request, res: Response) => {
  const { reason } = req.body;
  systemState.isKillSwitchActive = true;
  systemState.killSwitchAutoTriggered = false;
  systemState.killSwitchTriggeredAt = Date.now();
  systemState.killSwitchTriggerReason = reason || 'Manual Emergency Trigger from Terminal';
  emitAppNotification({
    category: 'KILL_SWITCH',
    severity: 'CRITICAL',
    title: '🚨 Стоп-Кран (Kill-Switch) активирован',
    message: systemState.killSwitchTriggerReason || 'Аварийная остановка торговли через интерфейс.',
    isUrgent: true,
  });
  savePersistedState();
  res.json({ success: true, isKillSwitchActive: true, reason: systemState.killSwitchTriggerReason });
});

app.post('/api/kill-switch/reset', (_req: Request, res: Response) => {
  systemState.isKillSwitchActive = false;
  systemState.killSwitchAutoTriggered = false;
  systemState.killSwitchTriggeredAt = null;
  systemState.killSwitchTriggerReason = null;
  systemState.lastUnblockedAt = Date.now();
  systemState.rolling24hPnlUsdt = 0.0;
  systemState.dailyPeakPnlUsdt = 0.0;
  systemState.dailyPeakMskDate = getMskDayWindow().mskDateKey;
  systemState.drawdownThrottleLevel = 'NORMAL';
  systemState.btcSqueezeShortPauseUntilTs = 0;
  systemState.btcDumpLongPauseUntilTs = 0;
  emitAppNotification({
    category: 'KILL_SWITCH',
    severity: 'SUCCESS',
    title: '🟢 Риск-Файрвол разблокирован',
    message: 'Аварийный Kill-Switch сброшен оператором. Автономная торговля возобновлена.',
    isUrgent: true,
  });
  savePersistedState();
  res.json({ success: true, isKillSwitchActive: false, rolling24hPnlUsdt: 0.0, lastUnblockedAt: systemState.lastUnblockedAt });
});

app.get('/api/notifications', (_req: Request, res: Response) => {
  const unreadCount = systemState.notifications.filter((n) => !n.readInApp).length;
  res.json({
    notifications: systemState.notifications,
    unreadCount,
    telegramSubscribersCount: systemState.telegramBot.subscribers.length,
    telegramBotUsername: systemState.telegramBot.botUsername,
    delayedFallbackSec: 25,
  });
});

app.post('/api/notifications/ack', (req: Request, res: Response) => {
  const { ids, all } = req.body || {};
  const now = Date.now();

  if (all) {
    for (const notif of systemState.notifications) {
      if (!notif.readInApp) {
        notif.readInApp = true;
        notif.readInAppAt = now;
        if (notif.telegramStatus === 'PENDING_DELAY') {
          notif.telegramStatus = 'DISMISSED'; // Dismissed in web UI, cancels Telegram push!
        }
      }
    }
  } else if (Array.isArray(ids)) {
    const idSet = new Set(ids);
    for (const notif of systemState.notifications) {
      if (idSet.has(notif.id) && !notif.readInApp) {
        notif.readInApp = true;
        notif.readInAppAt = now;
        if (notif.telegramStatus === 'PENDING_DELAY') {
          notif.telegramStatus = 'DISMISSED';
        }
      }
    }
  }

  savePersistedState();
  const unreadCount = systemState.notifications.filter((n) => !n.readInApp).length;
  res.json({ success: true, unreadCount, notifications: systemState.notifications });
});

app.post('/api/notifications/clear', (_req: Request, res: Response) => {
  systemState.notifications = [];
  savePersistedState();
  res.json({ success: true, unreadCount: 0, notifications: [] });
});

app.post('/api/notifications/test-telegram', async (_req: Request, res: Response) => {
  const notif = emitAppNotification({
    category: 'TEST',
    severity: 'INFO',
    title: '🔔 Тестовое уведомление ZimaTrade',
    message: 'Сквозная проверка уведомлений терминала и мгновенной доставки в Telegram (@zimatradeai_bot).',
    isUrgent: true,
  });
  res.json({ success: true, notification: notif, subscribersCount: systemState.telegramBot.subscribers.length });
});

// Zeroes all trading/decision statistics while keeping settings, capital,
// enabled strategies and brains. Auto-runs on every version change on boot.
app.post('/api/system/reset-stats', (req: Request, res: Response) => {
  const reason =
    typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 80)
      : 'manual';
  resetTradingStatistics(reason);
  const summary = calculatePortfolioSummary(
    systemState.capitalUsdt,
    systemState.activePositions,
    systemState.closedTrades
  );
  res.json({
    success: true,
    capitalUsdt: systemState.capitalUsdt,
    totalRealizedPnlUsdt: systemState.totalRealizedPnlUsdt,
    closedTradesCount: systemState.closedTrades.length,
    summary,
  });
});

app.post(['/api/system/factory-reset', '/api/system/reset-all', '/api/wallet/factory-reset'], (req: Request, res: Response) => {
  const requestedBalance = parseFloat(req.body?.initialBalanceUsdt);
  const result = executeSystemFactoryReset(
    !isNaN(requestedBalance) && requestedBalance >= 1 && requestedBalance <= 1000000 ? requestedBalance : 10.0
  );
  const summary = calculatePortfolioSummary(
    systemState.capitalUsdt,
    systemState.activePositions,
    systemState.closedTrades
  );
  res.json({
    ...result,
    summary,
    ledger: systemState.walletLedger,
    closedTrades: systemState.closedTrades,
    activePositions: systemState.activePositions,
  });
});
}
