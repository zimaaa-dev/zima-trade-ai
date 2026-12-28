// config API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import path from 'path';
import { callGigaChatCompletion, callZhipuCompletion, gigaChatTokenCache, normalizeGigaChatAuthKey } from '../lib/direct-ru-llm.ts';
import { evaluateMacroNewsWindow, getMskSessionRiskProfile } from '../lib/engine-math.ts';
import { ollamaCloud, openRouterPool, setGroqGeoBlockedUntil } from '../lib/llm-clients.ts';
import { areOkxKeysConfigured, syncOkxAccountState } from '../lib/okx-live-execution.ts';
import { getCrowdRatioSnapshotList, getRecentMacroHeadlineFromFeed, okxInstrumentRegistry } from '../lib/okx-market.ts';
import { OLLAMA_CLOUD_MODELS } from '../lib/ollama-cloud-engine.ts';
import { buildAiProviderBases, normalizeAiProxyUrl, parseOpenRouterKeys } from '../lib/openrouter-key-pool.ts';
import { buildRuntimeSafetyConfig } from '../lib/runtime-config.ts';
import { savePersistedState, systemState } from '../lib/runtime-state.ts';
import { isKeyValid } from '../lib/telegram-defaults.ts';
import { addBotLog } from '../lib/trade-recording.ts';
import { computeWorkingCapitalUsdt } from '../lib/wallet-math.ts';

import type * as ServerModule from '../../server.ts';

export interface ConfigDeps {
  buildFullSystemHealthPayload: typeof ServerModule.buildFullSystemHealthPayload;
  writeEnvFile: typeof ServerModule.writeEnvFile;
}

export function registerConfigRoutes(app: Express, deps: ConfigDeps): void {
  const {
    buildFullSystemHealthPayload,
    writeEnvFile,
  } = deps;

app.get('/api/config/status', (_req: Request, res: Response) => {
  const ollamaCloudKeySet = isKeyValid(process.env.OLLAMA_API_KEY);
  const bybitKeySet = isKeyValid(process.env.BYBIT_API_KEY);
  const bybitSecretSet = isKeyValid(process.env.BYBIT_API_SECRET);
  const okxKeySet = isKeyValid(process.env.OKX_API_KEY);
  const okxSecretSet = isKeyValid(process.env.OKX_API_SECRET);
  const okxPassSet = isKeyValid(process.env.OKX_PASSPHRASE);
  const okxFullyConfigured = okxKeySet && okxSecretSet && okxPassSet;
  const mexcKeySet = isKeyValid(process.env.MEXC_API_KEY);
  const tgIdSet = isKeyValid(process.env.TG_API_ID);
  const tgHashSet = isKeyValid(process.env.TG_API_HASH);

  const runtimeCfg = buildRuntimeSafetyConfig({
    activeExchange: systemState.activeExchange,
    mode: systemState.mode,
    okxDemoTrading: systemState.okxDemoTrading,
  });
  const isOkxPrimary = (systemState.activeExchange || 'OKX') === 'OKX';

  res.json({
    activeExchange: systemState.activeExchange || 'OKX',
    runtimePhase: systemState.runtimePhase,
    dcaEnabled: false,
    okxMarketDataHealthy: systemState.okxMarketDataHealthy,
    okxInstrumentCatalogVerified: okxInstrumentRegistry.lastRefreshOk,
    orphanedSymbols: systemState.orphanedSymbols || [],
    unverifiedProtectionSymbols: systemState.unverifiedProtectionSymbols || [],
    runtimeSafetyConfig: runtimeCfg,
    okxDemoTrading: systemState.okxDemoTrading !== false,
    okxPosMode: systemState.okxPosMode || 'net_mode',
    okxAccountEquityUsdt: systemState.okxAccountEquityUsdt,
    okxAvailableBalanceUsdt: systemState.okxAvailableBalanceUsdt,
    workingCapitalUsdt: systemState.capitalUsdt,
    tradingCapitalCapUsdt: systemState.tradingCapitalCapUsdt,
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
    dataSources: {
      marketData: {
        provider: isOkxPrimary ? 'OKX V5 Strict Gateway (Single Owner)' : 'Bybit V5 Public Gateway',
        type: 'REAL_LIVE_STREAM',
        requiresKey: false,
        status: systemState.okxMarketDataHealthy ? 'CONNECTED' : 'DEGRADED',
        description: isOkxPrimary
          ? 'В LIVE на OKX используются строго свежие котировки, L2-50 стакан и спецификации OKX V5 (без fallback на Bybit или синтетические свечи).'
          : 'Реальные котировки, живой стакан L2-50, тикеры 24ч и ставки фандинга.',
      },
      backupMarketData: {
        provider: isOkxPrimary ? 'Shadow Only Fallback (Disabled in LIVE)' : 'Bybit V5 & MEXC Public Gateway',
        type: 'REAL_LIVE_STREAM',
        requiresKey: false,
        status: isOkxPrimary && systemState.mode === 'LIVE' ? 'ISOLATED_OFF' : 'CONNECTED',
      },
    },
    credentials: {
      ollamaCloudKey: {
        name: 'OLLAMA_API_KEYS',
        purpose: 'Шлюз обработки сигналов',
        configured: ollamaCloud.getPoolStatus().totalKeys > 0,
        source: ollamaCloud.getPoolStatus().totalKeys > 0
          ? `${ollamaCloud.getPoolStatus().activeKeys} активных ключей в пуле`
          : 'Не настроено',
        docsUrl: 'https://docs.ollama.com/cloud',
      },
      groqAiKey: {
        name: 'GROQ_API_KEY',
        purpose: 'Облачный LLM ИИ-Дирижёр и аналитик (Qwen 3.8 27B / GPT-OSS 20B)',
        configured: isKeyValid(process.env.GROQ_API_KEY),
        source: isKeyValid(process.env.GROQ_API_KEY)
          ? `Сохранено в .env (****${String(process.env.GROQ_API_KEY).slice(-4)})`
          : 'Не настроено',
      },
      gigachatKey: {
        name: 'GIGACHAT_AUTH_KEY',
        purpose: 'GigaChat Сбер (прямой доступ с РФ VPS · 1M бесплатных токенов · без прокси)',
        configured: Boolean(normalizeGigaChatAuthKey(process.env.GIGACHAT_AUTH_KEY)),
        source: normalizeGigaChatAuthKey(process.env.GIGACHAT_AUTH_KEY)
          ? `Сохранено в .env (****${normalizeGigaChatAuthKey(process.env.GIGACHAT_AUTH_KEY).slice(-4)})`
          : 'Не настроено',
      },
      zhipuKey: {
        name: 'ZHIPU_API_KEY',
        purpose: 'Zhipu AI / Z.AI GLM-4.5-Flash (бесплатно · работает напрямую из РФ без прокси)',
        configured: isKeyValid(process.env.ZHIPU_API_KEY),
        source: isKeyValid(process.env.ZHIPU_API_KEY)
          ? `Сохранено в .env (****${String(process.env.ZHIPU_API_KEY).slice(-4)})`
          : 'Не настроено',
      },
      openrouterAiKey: {
        name: 'OPENROUTER_API_KEYS',
        purpose: 'Бесплатный пул OpenRouter (:free · Nemotron / Gemma / Ling · 50 запр./сутки на каждый ключ)',
        configured: openRouterPool.hasKeys(),
        source: openRouterPool.hasKeys()
          ? `${openRouterPool.getSummary().activeKeys}/${openRouterPool.getSummary().totalKeys} ключ(ей) (${openRouterPool.getSummary().maskedKeys.join(', ')}) · ~${openRouterPool.getSummary().dailyFreeLimitEstimate} запр./сутки`
          : 'Не настроено',
      },
      aiProxy: {
        name: 'AI_PROXY_URL',
        purpose: 'Внешний AI-шлюз (Hugging Face Space / зарубежный прокси для обхода 403 на Groq и OpenRouter)',
        configured: Boolean(normalizeAiProxyUrl(process.env.AI_PROXY_URL)),
        source: normalizeAiProxyUrl(process.env.AI_PROXY_URL) || 'Не задан (прямые запросы)',
      },
      bybitTrading: {
        name: 'BYBIT_API_KEY & SECRET',
        purpose: 'Боевое исполнение ордеров Bybit V5 (Live Mode)',
        configured: bybitKeySet && bybitSecretSet,
        source: bybitKeySet && bybitSecretSet ? 'Сохранено в .env' : 'Не настроено',
      },
      okxTrading: {
        name: 'OKX_API_KEY, SECRET & PASSPHRASE',
        purpose: 'Реальное/Демо исполнение OKX V5 USDT SWAP (Net Isolated 4x + Algo SL/TP)',
        configured: okxFullyConfigured,
        source: okxFullyConfigured
          ? `Сохранено в .env (${systemState.okxDemoTrading !== false ? 'OKX Demo' : 'OKX Live'})`
          : okxKeySet
          ? 'Указана часть ключей (нужны Key, Secret и Passphrase)'
          : 'Не настроено',
      },
      mexcTrading: {
        name: 'MEXC_API_KEY & SECRET',
        purpose: 'Спотовый памп-сканер и торговля с комиссией 0%',
        configured: mexcKeySet,
        source: mexcKeySet ? 'Сохранено в .env' : 'Не настроено',
      },
      telegramUserbot: {
        name: 'TG_API_ID & TG_API_HASH',
        purpose: 'Автоматический парсинг сигналов из закрытых Telegram-каналов через Telethon UserBot',
        configured: tgIdSet && tgHashSet,
        source: tgIdSet && tgHashSet ? 'Сохранено в .env' : 'Не настроено',
      },
      ollamaEndpoint: {
        name: 'OLLAMA_HOST',
        purpose: 'Внешний шлюз',
        configured: true,
        source: ollamaCloud.getHost(),
      },
    },
    ollamaPool: ollamaCloud.getPoolStatus(),
    openrouterPool: openRouterPool.getSummary(),
    availableOllamaModels: OLLAMA_CLOUD_MODELS,
  });
});

app.post('/api/config/capital-cap', async (req: Request, res: Response) => {
  const raw = req.body?.capitalCapUsdt;
  let nextCap: number | null = null;
  if (raw === null || raw === undefined || raw === '' || Number(raw) <= 0) {
    nextCap = null;
  } else {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 10 || parsed > 1000000) {
      res.status(400).json({
        error: 'Укажите лимит капитала от $10 до $1,000,000 USDT (или 0 / null для использования всего баланса биржи).',
      });
      return;
    }
    nextCap = Number(parsed.toFixed(2));
  }

  systemState.tradingCapitalCapUsdt = nextCap;

  if (systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX' && areOkxKeysConfigured()) {
    if (!systemState.okxAccountEquityUsdt) {
      await syncOkxAccountState().catch(() => null);
    }
    systemState.capitalUsdt = computeWorkingCapitalUsdt({
      mode: systemState.mode,
      activeExchange: systemState.activeExchange,
      exchangeEquityUsdt: systemState.okxAccountEquityUsdt,
      fallbackCapitalUsdt: systemState.capitalUsdt,
      capitalCapUsdt: systemState.tradingCapitalCapUsdt,
    });
  }

  addBotLog({
    botId: 'system',
    botName: 'Риск-Контроль',
    action: 'SCAN_PASS',
    symbol: 'CAPITAL',
    message: nextCap
      ? `Установлен лимит рабочего капитала: $${nextCap.toFixed(2)} USDT (расчетный депозит: $${systemState.capitalUsdt.toFixed(2)} USDT${systemState.okxAccountEquityUsdt ? `, на счете биржи: $${systemState.okxAccountEquityUsdt.toFixed(2)}` : ''}).`
      : `Лимит рабочего капитала отключен — используется полный баланс биржи ($${systemState.capitalUsdt.toFixed(2)} USDT).`,
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState(true);
  res.json({
    success: true,
    tradingCapitalCapUsdt: systemState.tradingCapitalCapUsdt,
    capitalUsdt: systemState.capitalUsdt,
    okxAccountEquityUsdt: systemState.okxAccountEquityUsdt,
    health: buildFullSystemHealthPayload(),
  });
});

app.post('/api/config/night-mode', (req: Request, res: Response) => {
  const enabled = Boolean(req.body?.enabled);
  systemState.nightModeEnabled = enabled;
  const sessionProfile = getMskSessionRiskProfile({
    nowTs: Date.now(),
    nightModeEnabled: enabled,
    baseMaxSpreadBps: 8.0,
  });

  addBotLog({
    botId: 'system',
    botName: 'Риск-Контроль',
    action: 'SCAN_PASS',
    symbol: 'SESSION',
    message: enabled
      ? `Ночной режим (00:00–09:00 МСК) ВКЛЮЧЕН: ночью макс. спред 6.0 bps (4.5 bps в 02:50–03:15 МСК), риск ×0.75 (×0.50 в ролловер), до 2 позиций.`
      : 'Ночной режим отключен — круглые сутки действуют стандартные дневные лимиты риска и спреда.',
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState(true);
  res.json({
    success: true,
    nightModeEnabled: systemState.nightModeEnabled,
    sessionProfile,
    health: buildFullSystemHealthPayload(),
  });
});

app.post('/api/config/macro-guard', (req: Request, res: Response) => {
  const enabled = Boolean(req.body?.enabled);
  systemState.macroGuardEnabled = enabled;
  const headline = getRecentMacroHeadlineFromFeed();
  const macroWindowStatus = evaluateMacroNewsWindow({
    nowTs: Date.now(),
    macroGuardEnabled: enabled,
    recentMacroHeadlineTs: headline.ts,
    recentMacroHeadlineTitle: headline.title,
  });

  addBotLog({
    botId: 'system',
    botName: 'Риск-Контроль',
    action: 'SCAN_PASS',
    symbol: 'MACRO',
    message: enabled
      ? 'Макро-фильтр (ФРС / CPI / NFP) ВКЛЮЧЕН: новые входы ставятся на паузу за 30 мин до и 15 мин после публикаций США.'
      : 'Макро-фильтр новостей США отключен.',
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState(true);
  res.json({
    success: true,
    macroGuardEnabled: systemState.macroGuardEnabled,
    macroWindowStatus,
    health: buildFullSystemHealthPayload(),
  });
});

app.post('/api/config/crowd-guard', (req: Request, res: Response) => {
  if (typeof req.body?.enabled === 'boolean') {
    systemState.crowdGuardEnabled = req.body.enabled;
  }
  if (typeof req.body?.maxCrowdSharePct === 'number') {
    const num = Number(req.body.maxCrowdSharePct);
    if (Number.isFinite(num) && num >= 65 && num <= 90) {
      systemState.maxCrowdSharePct = Number(num.toFixed(0));
    }
  }

  addBotLog({
    botId: 'system',
    botName: 'Риск-Контроль',
    action: 'SCAN_PASS',
    symbol: 'CROWD',
    message: systemState.crowdGuardEnabled
      ? `Фильтр перекоса толпы OKX (Long/Short Ratio) ВКЛЮЧЕН: порог перегрева стороны >= ${systemState.maxCrowdSharePct}%.`
      : 'Фильтр перекоса толпы OKX (Long/Short Ratio) отключен.',
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState(true);
  res.json({
    success: true,
    crowdGuardEnabled: systemState.crowdGuardEnabled,
    maxCrowdSharePct: systemState.maxCrowdSharePct,
    crowdRatioSnapshot: getCrowdRatioSnapshotList(),
    health: buildFullSystemHealthPayload(),
  });
});

app.post('/api/config/gold-mode', (req: Request, res: Response) => {
  const enabled = Boolean(req.body?.enabled);
  systemState.goldTradingEnabled = enabled;

  addBotLog({
    botId: 'system',
    botName: 'Риск-Контроль',
    action: 'SCAN_PASS',
    symbol: 'XAUUSDT',
    message: enabled
      ? 'Золото XAUUSDT (OKX XAU-USDT-SWAP) добавлено в рабочий пул стратегий.'
      : 'Торговля золотом XAUUSDT временно исключена из пула стратегий.',
    rttMs: systemState.activeExchange === 'OKX' ? systemState.pings.okx : systemState.pings.bybit,
  });

  savePersistedState(true);
  res.json({
    success: true,
    goldTradingEnabled: systemState.goldTradingEnabled,
    health: buildFullSystemHealthPayload(),
  });
});

app.get('/api/config/test-connection', async (req: Request, res: Response) => {
  const target = req.query.target as string;

  if (target === 'bybit') {
    try {
      const t0 = Date.now();
      const resp = await fetch('https://api.bybit.com/v5/market/time');
      const latency = Date.now() - t0;
      const data = await resp.json();
      systemState.pings.bybit = Math.max(8, Math.min(250, latency));
      res.json({
        success: true,
        endpoint: 'https://api.bybit.com/v5/market/time',
        latencyMs: latency,
        serverTime: data?.result?.timeSecond || Date.now(),
        statusText: `Bybit API v5 доступен (${latency} мс) и отвечает в штатном режиме`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  } else if (target === 'okx') {
    try {
      const t0 = Date.now();
      const resp = await fetch('https://www.okx.com/api/v5/public/time');
      const latency = Date.now() - t0;
      const data = await resp.json();
      systemState.pings.okx = Math.max(8, Math.min(250, latency));
      res.json({
        success: true,
        endpoint: 'https://www.okx.com/api/v5/public/time',
        latencyMs: latency,
        serverTime: data?.data?.[0]?.ts || Date.now(),
        statusText: `OKX API v5 доступен (${latency} мс) и отвечает в штатном режиме`,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  } else if (target === 'okx_private') {
    if (!areOkxKeysConfigured()) {
      res.json({
        success: false,
        error: 'Укажите OKX_API_KEY, OKX_API_SECRET и OKX_PASSPHRASE в форме ниже и нажмите «Сохранить ключи».',
        statusText: 'Ключи OKX не заполнены (нужны API Key, Secret Key и Passphrase).',
      });
      return;
    }
    const sync = await syncOkxAccountState();
    const envName = systemState.okxDemoTrading !== false ? 'OKX Demo Trading (x-simulated-trading: 1)' : 'OKX Live Real Account';
    if (sync.ok && sync.acctLv === '1') {
      savePersistedState(true);
      res.json({
        success: false,
        latencyMs: sync.rttMs || systemState.pings.okx,
        equityUsdt: sync.equityUsdt,
        availUsdt: sync.availUsdt,
        posMode: sync.posMode,
        acctLv: sync.acctLv,
        positionsCount: sync.positionsCount,
        error: 'Режим аккаунта OKX — «Простой (Spot-only, acctLv=1)». Переключите на «Единая валюта (Single-currency margin)» в настройках фьючерсов OKX.',
        statusText: `⚠️ ${envName} подключен ($${(sync.equityUsdt || 0).toFixed(2)} USDT), НО включён «Простой режим (Spot-only)»! В настройках фьючерсов OKX переключите режим аккаунта на «Единая валюта (Single-currency margin)» для торговли USDT-SWAP.`,
      });
    } else if (sync.ok) {
      savePersistedState(true);
      res.json({
        success: true,
        latencyMs: sync.rttMs || systemState.pings.okx,
        equityUsdt: sync.equityUsdt,
        availUsdt: sync.availUsdt,
        posMode: sync.posMode,
        acctLv: sync.acctLv,
        positionsCount: sync.positionsCount,
        statusText: `${envName} подключен (${sync.rttMs || 35}мс)! Эквити: $${(sync.equityUsdt || 0).toFixed(2)} USDT (свободно $${(sync.availUsdt || 0).toFixed(2)}), режим: ${sync.posMode} (acctLv=${sync.acctLv || '?'}), открытых SWAP: ${sync.positionsCount || 0}.`,
      });
    } else {
      res.json({
        success: false,
        error: sync.retMsg,
        statusText: `Ошибка авторизации ${envName}: ${sync.retMsg}`,
      });
    }
  } else if (target === 'ollama_cloud') {
    let host = ollamaCloud.getHost();
    if (host.includes('localhost') || host.includes('127.0.0.1') || !host.startsWith('http')) {
      host = 'https://ollama.com';
      ollamaCloud.setHost(host);
    }

    const reqModel = (req.query.model as string | undefined)?.trim();
    if (reqModel && isKeyValid(reqModel)) {
      ollamaCloud.setSelectedModel(reqModel as any);
    }

    let rawQueryKey = (req.query.key as string | undefined)?.trim();
    if (rawQueryKey) {
      if ((rawQueryKey.startsWith('"') && rawQueryKey.endsWith('"')) || (rawQueryKey.startsWith("'") && rawQueryKey.endsWith("'"))) {
        rawQueryKey = rawQueryKey.slice(1, -1).trim();
      }
      rawQueryKey = rawQueryKey.split(/[,\n;\r]+/)[0]?.trim();
    }

    if (rawQueryKey && isKeyValid(rawQueryKey)) {
      try {
        const t0 = Date.now();
        let isOk = false;
        let statusCode = 200;
        let errDetails = '';
        let workingModel = ollamaCloud.getSelectedModel();

        // Try candidate models in case selected model name is slightly mismatched
        const candidateModels = Array.from(new Set([
          workingModel,
          'nemotron-3-nano:30b',
          'gpt-oss:20b',
          'gemma4:31b',
          'nemotron-3-super',
          'gpt-oss:120b',
          'beam',
        ]));

        for (const candModel of candidateModels) {
          try {
            const resGen = await fetch(`${host}/api/generate`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${rawQueryKey}`,
              },
              body: JSON.stringify({
                model: candModel,
                prompt: 'Ответь словом "OK"',
                stream: false,
              }),
              signal: AbortSignal.timeout(6000),
            });
            statusCode = resGen.status;
            if (resGen.ok) {
              isOk = true;
              workingModel = candModel as any;
              ollamaCloud.setSelectedModel(workingModel);
              break;
            } else if (resGen.status === 404) {
              // Try OpenAI compatible /v1/chat/completions
              const resV1 = await fetch(`${host}/v1/chat/completions`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rawQueryKey}`,
                },
                body: JSON.stringify({
                  model: candModel,
                  messages: [{ role: 'user', content: 'OK' }],
                }),
                signal: AbortSignal.timeout(6000),
              });
              statusCode = resV1.status;
              if (resV1.ok) {
                isOk = true;
                workingModel = candModel as any;
                ollamaCloud.setSelectedModel(workingModel);
                break;
              } else {
                errDetails = await resV1.text().catch(() => `HTTP ${resV1.status}`);
              }
            } else {
              errDetails = await resGen.text().catch(() => `HTTP ${resGen.status}`);
              break; // Auth error or 429, don't retry models
            }
          } catch (fetchErr: any) {
            errDetails = fetchErr.message;
          }
        }

        const latencyMs = Date.now() - t0;
        if (isOk) {
          ollamaCloud.addKey(rawQueryKey);
          process.env.OLLAMA_API_KEY = rawQueryKey;
          res.json({
            success: true,
            latencyMs,
            statusText: `Ключ проверен успешно (HTTP 200, задержка: ${latencyMs}мс)! Модель: ${workingModel}. Ключ активирован в пуле.`,
            pool: ollamaCloud.getPoolStatus(),
          });
        } else {
          res.json({
            success: false,
            error: `HTTP ${statusCode}: ${errDetails}`,
            statusText: `Ollama Cloud отклонил запрос (HTTP ${statusCode}). Детали: ${errDetails || 'проверьте токен'}`,
          });
        }
      } catch (err: any) {
        res.json({
          success: false,
          error: err.message,
          statusText: `Таймаут проверки ключа Ollama Cloud: ${err.message}`,
        });
      }
      return;
    }

    const pool = ollamaCloud.getPoolStatus();
    if (pool.totalKeys === 0) {
      res.json({
        success: false,
        error: 'В пуле Ollama Cloud пока нет активных ключей.',
        statusText: 'Ключи Ollama Cloud пока не введены. Вставьте ключ в поле "Ollama Cloud Multi-Key Pool" ниже и нажмите "Тест" или "Сохранить и активировать".',
        pool,
      });
      return;
    }

    const testRes = await ollamaCloud.generate('Ответь кратко "ZimaTrade Quant OK"', {
      timeoutMs: 7500,
    });

    if (testRes.ok) {
      res.json({
        success: true,
        latencyMs: testRes.latencyMs,
        statusText: `Ollama Cloud отвечает (${testRes.latencyMs}мс). Модель: ${testRes.model}, ключ: ${testRes.keyMasked}, ротаций: ${pool.totalRotations}.`,
        pool: ollamaCloud.getPoolStatus(),
      });
    } else {
      res.json({
        success: false,
        error: testRes.error || 'Ошибка вызова Ollama Cloud',
        statusText: `Сбой Ollama Cloud: ${testRes.error}. Проверьте баланс на https://ollama.com/settings/keys`,
        pool: ollamaCloud.getPoolStatus(),
      });
    }
  } else if (target === 'groq') {
    const groqKey = (process.env.GROQ_API_KEY || '').trim();
    if (!isKeyValid(groqKey)) {
      res.json({
        success: false,
        error: 'GROQ_API_KEY не задан. Вставьте ключ в форме ниже и нажмите «Сохранить ключи».',
        statusText: 'Ключ Groq Cloud (GROQ_API_KEY) не настроен.',
      });
      return;
    }
    const t0 = Date.now();
    const probeModels = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
    const groqBases = buildAiProviderBases('groq', {
      explicitBase: process.env.GROQ_API_BASE,
      aiProxyUrl: process.env.AI_PROXY_URL,
    });

    let lastErr = '';
    let directGeoBlocked = false;
    for (const base of groqBases) {
      let baseBlocked = false;
      for (const m of probeModels) {
        try {
          const resp = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${groqKey}`,
            },
            body: JSON.stringify({
              model: m,
              messages: [{ role: 'user', content: 'Reply with OK' }],
              temperature: 0.1,
              max_tokens: 16,
            }),
            signal: AbortSignal.timeout(10000),
          });
          if (resp.ok) {
            const payload = (await resp.json().catch(() => null)) as any;
            if (payload?.choices?.[0]?.message) {
              const latencyMs = Date.now() - t0;
              setGroqGeoBlockedUntil(0);
              const viaProxy = base.includes('api.groq.com')
                ? ''
                : base.includes('workers.dev')
                ? ' (через Cloudflare Edge)'
                : ' (через AI Proxy)';
              res.json({
                success: true,
                latencyMs,
                modelUsed: m,
                statusText: `Groq Cloud API подключен${viaProxy} (${latencyMs} мс)! Модель: ${m}.`,
              });
              return;
            }
          }
          lastErr = `HTTP ${resp.status}`;
          if (resp.status === 403 || resp.status === 451) {
            if (!base.includes('workers.dev')) {
              directGeoBlocked = true;
            }
            baseBlocked = true;
            break; // try next base (Cloudflare proxy)
          }
          if (base.includes('workers.dev') && resp.status === 404) {
            lastErr = directGeoBlocked ? 'HTTP 403 (прямой IP) / Worker не обновлён (404)' : 'HTTP 404 (Worker /groq не настроен)';
            break;
          }
        } catch (err: any) {
          lastErr = err?.message || 'Timeout';
        }
      }
      if (!baseBlocked && !directGeoBlocked) {
        break;
      }
    }
    res.json({
      success: false,
      error: lastErr || 'Groq Cloud API error',
      statusText:
        directGeoBlocked || lastErr.includes('403')
          ? 'Groq заблокировал IP сервера (HTTP 403 — региональный блок). Обновите ваш Cloudflare Worker (добавьте маршрут /groq/* из the Cloudflare worker in the dashboard) — после этого всё заработает автоматически.'
          : `Ошибка подключения Groq Cloud: ${lastErr || 'проверьте ключ'}.`,
    });
  } else if (target === 'openrouter') {
    const keys = openRouterPool.getAllKeys();
    if (keys.length === 0) {
      res.json({
        success: false,
        error: 'OPENROUTER_API_KEYS не заданы. Вставьте 1 или несколько ключей OpenRouter в форме ниже и нажмите «Сохранить ключи».',
        statusText: 'Ключи OpenRouter (OPENROUTER_API_KEYS) не настроены.',
        pool: openRouterPool.getSummary(),
      });
      return;
    }

    const t0 = Date.now();
    const orBases = buildAiProviderBases('openrouter', {
      explicitBase: process.env.OPENROUTER_API_BASE,
      aiProxyUrl: process.env.AI_PROXY_URL,
    });

    // 1. Check auth & remaining daily free quota across all configured OpenRouter keys
    let totalRemaining = 0;
    let totalLimit = 0;
    let validKeysCount = 0;
    let workingBase = orBases[0];
    let authErr = '';

    for (const key of keys) {
      let keyChecked = false;
      for (const base of orBases) {
        try {
          const authResp = await fetch(`${base}/auth/key`, {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(9000),
          });
          if (authResp.ok) {
            const authJson = (await authResp.json().catch(() => null)) as any;
            const freeQuota = authJson?.data?.free_model_daily_requests;
            if (freeQuota) {
              totalRemaining += Number(freeQuota.remaining || 0);
              totalLimit += Number(freeQuota.limit || 50);
            } else {
              totalLimit += 50;
            }
            validKeysCount += 1;
            workingBase = base;
            keyChecked = true;
            break;
          }
          authErr = `HTTP ${authResp.status}`;
          if (authResp.status !== 403 && authResp.status !== 451 && authResp.status !== 502 && authResp.status !== 503) {
            break;
          }
        } catch (err: any) {
          authErr = err?.message || 'Timeout';
        }
      }
      if (!keyChecked) {
        openRouterPool.markFailure(key, authErr);
      }
    }

    if (validKeysCount === 0) {
      res.json({
        success: false,
        error: authErr || 'OpenRouter auth failed',
        statusText: `Ошибка авторизации OpenRouter: ${authErr || 'проверьте ключи'}.`,
        pool: openRouterPool.getSummary(),
      });
      return;
    }

    // 2. Run 1 live free-model completion probe
    const probeKey = keys[0];
    const probeModels = ['openrouter/free', 'nvidia/nemotron-3.5-lightning:free', 'inclusionai/ling-3.2-flash:free'];
    let lastProbeErr = '';
    for (const m of probeModels) {
      try {
        const resp = await fetch(`${workingBase}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${probeKey}`,
            'HTTP-Referer': 'https://zima-trade-watchdog.zimaaa-lab.workers.dev',
            'X-Title': 'ZimaTrade AI',
          },
          body: JSON.stringify({
            model: m,
            messages: [{ role: 'user', content: 'Reply with OK' }],
            temperature: 0.1,
            max_tokens: 256,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (resp.ok) {
          const data = (await resp.json().catch(() => null)) as any;
          const resolvedModel = String(data?.model || m);
          const latencyMs = Date.now() - t0;
          openRouterPool.markSuccess(probeKey);
          const viaProxy = workingBase.includes('openrouter.ai')
            ? ' (напрямую с VPS)'
            : workingBase.includes('workers.dev')
            ? ' (через Cloudflare Edge)'
            : ' (через AI Proxy)';
          res.json({
            success: true,
            latencyMs,
            modelUsed: resolvedModel,
            validKeysCount,
            totalKeysCount: keys.length,
            remainingFreeRequests: totalRemaining,
            dailyFreeLimit: totalLimit,
            pool: openRouterPool.getSummary(),
            statusText: `OpenRouter подключен${viaProxy} (${latencyMs} мс)! Ключей активно: ${validKeysCount}/${keys.length}, остаток бесплатных запросов: ${totalRemaining}/${totalLimit}. Модель: ${resolvedModel}.`,
          });
          return;
        }
        lastProbeErr = `HTTP ${resp.status}`;
      } catch (err: any) {
        lastProbeErr = err?.message || 'Timeout';
      }
    }

    res.json({
      success: false,
      error: lastProbeErr || 'OpenRouter probe failed',
      validKeysCount,
      remainingFreeRequests: totalRemaining,
      dailyFreeLimit: totalLimit,
      pool: openRouterPool.getSummary(),
      statusText: `Ключи OpenRouter валидны (${validKeysCount}/${keys.length}, остаток ${totalRemaining}/${totalLimit}), но пробный запрос вернул ${lastProbeErr || 'ошибку'}.`,
    });
  } else if (target === 'gigachat') {
    const authKey = normalizeGigaChatAuthKey(process.env.GIGACHAT_AUTH_KEY);
    if (!authKey) {
      res.json({
        success: false,
        error: 'GIGACHAT_AUTH_KEY не задан.',
        statusText: 'Укажите Authorization Key из developers.sber.ru/studio в поле GIGACHAT_AUTH_KEY и нажмите «Сохранить ключи».',
      });
      return;
    }
    const probe = await callGigaChatCompletion(authKey, 'Ответь одним словом: OK', {
      model: process.env.GIGACHAT_MODEL,
      scope: process.env.GIGACHAT_SCOPE,
      timeoutMs: 12000,
      maxTokens: 32,
    });
    if (probe.ok) {
      res.json({
        success: true,
        latencyMs: probe.latencyMs,
        modelUsed: probe.modelUsed,
        scope: probe.scope,
        statusText: `GigaChat Сбер подключен напрямую (${probe.latencyMs} мс)! Модель: ${probe.modelUsed} (${probe.scope}).`,
      });
    } else {
      res.json({
        success: false,
        error: probe.error || 'GigaChat error',
        statusText: `Ошибка подключения GigaChat Сбер: ${probe.error || 'проверьте Authorization Key'}.`,
      });
    }
  } else if (target === 'zhipu') {
    const key = (process.env.ZHIPU_API_KEY || '').trim();
    if (!isKeyValid(key)) {
      res.json({
        success: false,
        error: 'ZHIPU_API_KEY не задан.',
        statusText: 'Укажите API ключ Zhipu AI (open.bigmodel.cn или z.ai) в поле ZHIPU_API_KEY и нажмите «Сохранить ключи».',
      });
      return;
    }
    const probe = await callZhipuCompletion(key, 'Reply with OK', {
      model: process.env.ZHIPU_MODEL,
      explicitBase: process.env.ZHIPU_API_BASE,
      // Free glm-4.5-flash is queue-bound: 2–23 s observed, so give the probe a single attempt's worth of room.
      timeoutMs: 30000,
      maxTokens: 32,
    });
    if (probe.ok) {
      res.json({
        success: true,
        latencyMs: probe.latencyMs,
        modelUsed: probe.modelUsed,
        baseUsed: probe.baseUsed,
        statusText: `Zhipu GLM подключен напрямую (${probe.latencyMs} мс)! Модель: ${probe.modelUsed} (${probe.baseUsed}).`,
      });
    } else {
      res.json({
        success: false,
        error: probe.error || 'Zhipu error',
        statusText: `Ошибка подключения Zhipu AI: ${probe.error || 'проверьте ключ'}.`,
      });
    }
  } else if (target === 'ai_proxy') {
    const proxy = normalizeAiProxyUrl(process.env.AI_PROXY_URL);
    if (!proxy) {
      res.json({
        success: false,
        error: 'AI_PROXY_URL не задан.',
        statusText: 'Укажите URL вашего Hugging Face Space (https://....hf.space) в поле AI_PROXY_URL и нажмите «Сохранить ключи».',
      });
      return;
    }
    try {
      const t0 = Date.now();
      const resp = await fetch(`${proxy}/health`, { signal: AbortSignal.timeout(8000) });
      const latencyMs = Date.now() - t0;
      if (resp.ok) {
        const body = await resp.text().catch(() => 'OK');
        res.json({
          success: true,
          latencyMs,
          statusText: `AI Proxy (${proxy}) доступен (${latencyMs} мс)! Ответ: ${body.slice(0, 120)}`,
        });
      } else {
        res.json({
          success: false,
          error: `HTTP ${resp.status}`,
          statusText: `AI Proxy (${proxy}) вернул HTTP ${resp.status}. Проверьте, что Space в статусе Running.`,
        });
      }
    } catch (err: any) {
      res.json({
        success: false,
        error: err?.message || 'Timeout',
        statusText: `Не удалось подключиться к AI Proxy (${proxy}): ${err?.message || 'Timeout'}`,
      });
    }
  } else {
    res.status(400).json({ error: 'Unknown target' });
  }
});

app.get('/api/code/files', (_req: Request, res: Response) => {
  res.status(410).json({ error: 'Python contour removed' });
});

app.get('/api/code/content', (_req: Request, res: Response) => {
  res.status(410).json({ error: 'Python contour removed' });
});

app.post('/api/config/save-keys', (req: Request, res: Response) => {
  const {
    ollamaApiKeys,
    ollamaApiKey,
    ollamaKey,
    ollamaCloudKey,
    ollamaModel,
    ollamaHost,
    bybitApiKey,
    bybitKey,
    bybitApiSecret,
    bybitSecret,
    okxApiKey,
    okxKey,
    okxApiSecret,
    okxSecret,
    okxPassphrase,
    mexcApiKey,
    mexcKey,
    tgApiId,
    tgId,
    tgApiHash,
    tgHash,
    groqApiKey,
    groqKey,
    openrouterApiKeys,
    openrouterKeys,
    openrouterApiKey,
    openrouterKey,
    aiProxyUrl,
    gigachatAuthKey,
    gigachatKey,
    zhipuApiKey,
    zhipuKey,
  } = req.body;

  const rawOllama = ollamaApiKeys ?? ollamaApiKey ?? ollamaKey ?? ollamaCloudKey;
  const rawBybitKey = bybitApiKey ?? bybitKey;
  const rawBybitSecret = bybitApiSecret ?? bybitSecret;
  const rawOkxKey = okxApiKey ?? okxKey;
  const rawOkxSecret = okxApiSecret ?? okxSecret;
  const rawOkxPassphrase = okxPassphrase;
  const rawMexcKey = mexcApiKey ?? mexcKey;
  const rawTgId = tgApiId ?? tgId;
  const rawTgHash = tgApiHash ?? tgHash;
  const rawGroqKey = groqApiKey ?? groqKey;
  const rawOpenrouterKeys = openrouterApiKeys ?? openrouterKeys ?? openrouterApiKey ?? openrouterKey;
  const rawGigaChatKey = gigachatAuthKey ?? gigachatKey;
  const rawZhipuKey = zhipuApiKey ?? zhipuKey;

  const updates: Record<string, string | undefined> = {};

  if (rawGigaChatKey !== undefined) {
    const normalized = normalizeGigaChatAuthKey(typeof rawGigaChatKey === 'string' ? rawGigaChatKey : '');
    if (normalized) {
      process.env.GIGACHAT_AUTH_KEY = normalized;
      updates.GIGACHAT_AUTH_KEY = normalized;
      gigaChatTokenCache.clear();
    } else if (rawGigaChatKey === '') {
      delete process.env.GIGACHAT_AUTH_KEY;
      updates.GIGACHAT_AUTH_KEY = '';
      gigaChatTokenCache.clear();
    }
  }

  if (rawZhipuKey !== undefined) {
    const val = typeof rawZhipuKey === 'string' ? rawZhipuKey.trim() : '';
    if (val && isKeyValid(val)) {
      process.env.ZHIPU_API_KEY = val;
      updates.ZHIPU_API_KEY = val;
    } else if (val === '') {
      delete process.env.ZHIPU_API_KEY;
      updates.ZHIPU_API_KEY = '';
    }
  }

  if (aiProxyUrl !== undefined) {
    const normalizedProxy = normalizeAiProxyUrl(typeof aiProxyUrl === 'string' ? aiProxyUrl : '');
    if (normalizedProxy) {
      process.env.AI_PROXY_URL = normalizedProxy;
      updates.AI_PROXY_URL = normalizedProxy;
      setGroqGeoBlockedUntil(0);
    } else if (aiProxyUrl === '') {
      delete process.env.AI_PROXY_URL;
      updates.AI_PROXY_URL = '';
      setGroqGeoBlockedUntil(0);
    }
  }

  if (rawGroqKey !== undefined) {
    const val = typeof rawGroqKey === 'string' ? rawGroqKey.trim() : '';
    if (val && isKeyValid(val)) {
      process.env.GROQ_API_KEY = val;
      updates.GROQ_API_KEY = val;
      setGroqGeoBlockedUntil(0);
    } else if (val === '') {
      delete process.env.GROQ_API_KEY;
      updates.GROQ_API_KEY = '';
    }
  }

  if (rawOpenrouterKeys !== undefined) {
    const parsed = parseOpenRouterKeys(rawOpenrouterKeys);
    if (parsed.length > 0) {
      const joined = parsed.join(',');
      openRouterPool.setKeys(parsed);
      process.env.OPENROUTER_API_KEYS = joined;
      process.env.OPENROUTER_API_KEY = parsed[0];
      updates.OPENROUTER_API_KEYS = joined;
      updates.OPENROUTER_API_KEY = parsed[0];
    } else if (rawOpenrouterKeys === '') {
      openRouterPool.setKeys([]);
      delete process.env.OPENROUTER_API_KEYS;
      delete process.env.OPENROUTER_API_KEY;
      updates.OPENROUTER_API_KEYS = '';
      updates.OPENROUTER_API_KEY = '';
    }
  }

  if (rawOllama !== undefined) {
    const val = typeof rawOllama === 'string'
      ? rawOllama.trim()
      : Array.isArray(rawOllama)
      ? rawOllama.join(',')
      : '';
    ollamaCloud.setKeys(val);
    process.env.OLLAMA_API_KEYS = val;
    const firstKey = val.split(/[,\n;]+/)[0]?.trim() || '';
    process.env.OLLAMA_API_KEY = firstKey;
    updates.OLLAMA_API_KEYS = val;
    updates.OLLAMA_API_KEY = firstKey;
  }

  if (ollamaModel && typeof ollamaModel === 'string') {
    ollamaCloud.setSelectedModel(ollamaModel);
    process.env.OLLAMA_MODEL = ollamaModel;
    updates.OLLAMA_MODEL = ollamaModel;
  }

  if (ollamaHost && typeof ollamaHost === 'string') {
    ollamaCloud.setHost(ollamaHost);
    process.env.OLLAMA_HOST = ollamaHost;
    updates.OLLAMA_HOST = ollamaHost;
  }

  if (rawBybitKey !== undefined) {
    const val = typeof rawBybitKey === 'string' ? rawBybitKey.trim() : '';
    if (val && isKeyValid(val)) {
      process.env.BYBIT_API_KEY = val;
      updates.BYBIT_API_KEY = val;
    } else if (val === '') {
      delete process.env.BYBIT_API_KEY;
      updates.BYBIT_API_KEY = '';
    }
  }

  if (rawBybitSecret !== undefined) {
    const val = typeof rawBybitSecret === 'string' ? rawBybitSecret.trim() : '';
    if (val && isKeyValid(val)) {
      process.env.BYBIT_API_SECRET = val;
      updates.BYBIT_API_SECRET = val;
    } else if (val === '') {
      delete process.env.BYBIT_API_SECRET;
      updates.BYBIT_API_SECRET = '';
    }
  }

  if (rawOkxKey !== undefined) {
    const val = typeof rawOkxKey === 'string' ? rawOkxKey.trim() : '';
    if (val && isKeyValid(val)) { process.env.OKX_API_KEY = val; updates.OKX_API_KEY = val; }
    else if (val === '') { delete process.env.OKX_API_KEY; updates.OKX_API_KEY = ''; }
  }

  if (rawOkxSecret !== undefined) {
    const val = typeof rawOkxSecret === 'string' ? rawOkxSecret.trim() : '';
    if (val && isKeyValid(val)) { process.env.OKX_API_SECRET = val; updates.OKX_API_SECRET = val; }
    else if (val === '') { delete process.env.OKX_API_SECRET; updates.OKX_API_SECRET = ''; }
  }

  if (rawOkxPassphrase !== undefined) {
    const val = typeof rawOkxPassphrase === 'string' ? rawOkxPassphrase.trim() : '';
    if (val && isKeyValid(val)) { process.env.OKX_PASSPHRASE = val; updates.OKX_PASSPHRASE = val; }
    else if (val === '') { delete process.env.OKX_PASSPHRASE; updates.OKX_PASSPHRASE = ''; }
  }

  if (rawMexcKey !== undefined) {
    const val = typeof rawMexcKey === 'string' ? rawMexcKey.trim() : '';
    if (val && isKeyValid(val)) { process.env.MEXC_API_KEY = val; updates.MEXC_API_KEY = val; }
    else if (val === '') { delete process.env.MEXC_API_KEY; updates.MEXC_API_KEY = ''; }
  }

  if (rawTgId !== undefined) {
    const val = typeof rawTgId === 'string' ? rawTgId.trim() : '';
    if (val && isKeyValid(val)) { process.env.TG_API_ID = val; updates.TG_API_ID = val; }
    else if (val === '') { delete process.env.TG_API_ID; updates.TG_API_ID = ''; }
  }

  if (rawTgHash !== undefined) {
    const val = typeof rawTgHash === 'string' ? rawTgHash.trim() : '';
    if (val && isKeyValid(val)) { process.env.TG_API_HASH = val; updates.TG_API_HASH = val; }
    else if (val === '') { delete process.env.TG_API_HASH; updates.TG_API_HASH = ''; }
  }

  if (typeof req.body?.okxDemoTrading === 'boolean') {
    systemState.okxDemoTrading = req.body.okxDemoTrading;
    process.env.OKX_DEMO_TRADING = req.body.okxDemoTrading ? 'true' : 'false';
    updates.OKX_DEMO_TRADING = process.env.OKX_DEMO_TRADING;
  }

  // Persist to root .env only (Python contour removed)
  writeEnvFile(path.resolve(process.cwd(), '.env'), updates);

  savePersistedState();

  const poolStatus = ollamaCloud.getPoolStatus();
  const bybitConfigured = isKeyValid(process.env.BYBIT_API_KEY) && isKeyValid(process.env.BYBIT_API_SECRET);
  const okxConfigured = areOkxKeysConfigured();

  res.json({
    success: true,
    message: 'Ключи бирж и ИИ-провайдеров успешно обновлены и сохранены в конфигурации!',
    ollamaConfigured: poolStatus.totalKeys > 0,
    ollamaPool: poolStatus,
    groqConfigured: isKeyValid(process.env.GROQ_API_KEY),
    openrouterConfigured: openRouterPool.hasKeys(),
    openrouterPool: openRouterPool.getSummary(),
    bybitConfigured,
    okxConfigured,
    okxDemoTrading: systemState.okxDemoTrading,
  });
});
}
