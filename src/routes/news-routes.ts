// news API routes. Extracted verbatim from server.ts.
import type { Express, Request, Response } from 'express';
import path from 'path';
import { runBotEngineCycle } from '../lib/bot-engine-cycle.ts';
import { validateSignalFreshness } from '../lib/engine-math.ts';
import { fetchRealBybitOrderbook } from '../lib/market-data.ts';
import { savePersistedState, systemState } from '../lib/runtime-state.ts';
import { dispatchTelegramNotification, enforceTelegramBotProfileGuard, formatDndRemainingText, getTelegramReplyKeyboard, handleIncomingTelegramUpdate, parseDndDurationArg, pollTelegramUpdates, sendTelegramMessageToChat, setTelegramDnd, telegramOutboxQueue, verifyTelegramBot } from '../lib/telegram-bot.ts';
import { isKeyValid, isValidTelegramBotToken, isValidTelegramChatId } from '../lib/telegram-defaults.ts';
import { calculateMskPeriodBreakdown } from '../lib/wallet-math.ts';

import type * as ServerModule from '../../server.ts';

export interface NewsDeps {
  buildTelegramStatusPayload: typeof ServerModule.buildTelegramStatusPayload;
  computeWeightedSentimentScore: typeof ServerModule.computeWeightedSentimentScore;
  dispatchDailyTelegramDigestReport: typeof ServerModule.dispatchDailyTelegramDigestReport;
  normalizeChannelHandle: typeof ServerModule.normalizeChannelHandle;
  scanActiveNewsChannelOnce: typeof ServerModule.scanActiveNewsChannelOnce;
  writeEnvFile: typeof ServerModule.writeEnvFile;
}

export function registerNewsRoutes(app: Express, deps: NewsDeps): void {
  const {
    buildTelegramStatusPayload,
    computeWeightedSentimentScore,
    dispatchDailyTelegramDigestReport,
    normalizeChannelHandle,
    scanActiveNewsChannelOnce,
    writeEnvFile,
  } = deps;

app.post('/api/signals/parse', async (req: Request, res: Response) => {
  const { rawText, channelId } = req.body;

  // Step 1: Regex Gate
  const symbolMatch = rawText.match(/(?:#|\$)?([A-Z0-9]{2,10})(?:\/USDT|USDT)?\b/i);
  const sideMatch = rawText.match(/\b(LONG|BUY|SHORT|SELL|ЛОНГ|ШОРТ)\b/i);
  const entryMatch = rawText.match(/(?:ENTRY|ВХОД|PRICE|ЦЕНА)?\s*[:=\s]?\s*([0-9]+(?:\.[0-9]+)?)/i);
  const slMatch = rawText.match(/(?:SL|STOP|СТОП)\s*[:=\s]?\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tpMatches = [...rawText.matchAll(/(?:TP\d?|TARGET|ТЕЙК)\s*[:=\s]?\s*([0-9]+(?:\.[0-9]+)?)/gi)];

  if (!symbolMatch || !sideMatch) {
    res.status(400).json({
      success: false,
      reason: 'Этап 1 (Regex-фильтр): Не обнаружен тикер монеты или направление сделки (LONG/SHORT). Пост отсеян как шум/реклама.',
    });
    return;
  }

  let symbol = symbolMatch[1].toUpperCase();
  if (!symbol.endsWith('USDT')) symbol += 'USDT';

  const rawSide = sideMatch[1].toUpperCase();
  const side: 'LONG' | 'SHORT' = ['LONG', 'BUY', 'ЛОНГ'].includes(rawSide) ? 'LONG' : 'SHORT';

  const book = await fetchRealBybitOrderbook(symbol);
  const bestBid = book.bids[0]?.price || 68000;
  const bestAsk = book.asks[0]?.price || 68010;

  let entryPrice = entryMatch ? parseFloat(entryMatch[1]) : (side === 'LONG' ? bestAsk : bestBid);
  let stopLoss = slMatch ? parseFloat(slMatch[1]) : (side === 'LONG' ? entryPrice * 0.98 : entryPrice * 1.02);

  const tpGrid = tpMatches.map((m, idx) => ({
    price: parseFloat(m[1]),
    share: idx === 0 ? 0.5 : idx === 1 ? 0.3 : 0.2,
  }));

  if (tpGrid.length === 0) {
    tpGrid.push({ price: side === 'LONG' ? entryPrice * 1.03 : entryPrice * 0.97, share: 0.6 });
    tpGrid.push({ price: side === 'LONG' ? entryPrice * 1.06 : entryPrice * 0.94, share: 0.4 });
  }

  // Normalize shares
  const totalShare = tpGrid.reduce((s, t) => s + t.share, 0);
  tpGrid.forEach((t) => (t.share = Number((t.share / totalShare).toFixed(2))));

  // Validate Freshness & Risk-Reward first so AI explanation can reference exact metrics
  const freshness = validateSignalFreshness({
    side,
    entryLow: entryPrice,
    entryHigh: entryPrice,
    stopLoss,
    tp1: tpGrid[0].price,
    liveBestAsk: bestAsk,
    liveBestBid: bestBid,
  });

  // Compute live L2 Orderbook imbalance (OBI) & spread for quantitative AI conclusion
  const bidVol = book.bids.slice(0, 15).reduce((acc, b) => acc + b.qty, 0);
  const askVol = book.asks.slice(0, 15).reduce((acc, a) => acc + a.qty, 0);
  const obi = (bidVol - askVol) / Math.max(0.001, bidVol + askVol);
  const spreadBps = bestBid > 0 ? ((bestAsk - bestBid) / bestBid) * 10000 : 1.0;

  const obiAligned = (side === 'LONG' && obi >= -0.05) || (side === 'SHORT' && obi <= 0.05);
  const verdictText = freshness.valid
    ? `Сетап ${symbol} [${side}] прошел двухступенчатую верификацию: соотношение Risk/Reward составляет 1:${freshness.riskRewardRatio.toFixed(2)}, текущая цена Bybit ($${(side === 'LONG' ? bestAsk : bestBid).toFixed(2)}), пройдено ${(freshness.pathProgressionPct * 100).toFixed(1)}% пути к TP1.`
    : `Внимание: сетап ${symbol} [${side}] отклонен фильтром безопасности (${freshness.reason || 'недостаточный R:R или цена ушла от ТВХ'}).`;
  const bookText = `В живом стакане Bybit L2 дисбаланс заявок OBI равен ${obi >= 0 ? '+' : ''}${(obi * 100).toFixed(1)}% (${obiAligned ? 'подтверждает направление сигнала' : 'требует осторожности против потока ордеров'}), спред ${spreadBps.toFixed(1)} б.п. — риск на сделку ограничен 1.5% депозита.`;
  const aiExplanation = `${verdictText} ${bookText}`;

  res.json({
    success: true,
    parsed: {
      symbol,
      side,
      entryPrice,
      stopLoss,
      tpGrid,
      aiExplanation,
      channelId: channelId || 1001,
      liveAsk: bestAsk,
      liveBid: bestBid,
    },
    freshness,
  });
});

app.get('/api/news-sources', (_req: Request, res: Response) => {
  const activeSources = systemState.channels.filter((c) => c.status !== 'BANNED' && c.isEnabled !== false);
  const avgSentiment = computeWeightedSentimentScore();
  const feedSlice = systemState.parsedNewsFeed.slice(0, 30);

  res.json({
    channels: systemState.channels,
    newsFeed: feedSlice,
    parsedNewsFeed: feedSlice,
    weightedSentimentScore: avgSentiment,
    stats: {
      totalSources: systemState.channels.length,
      activeSourcesCount: activeSources.length,
      avgSentimentScore: avgSentiment,
    },
  });
});

app.post('/api/news-sources', async (req: Request, res: Response) => {
  const { title, username, sourceType = 'TELEGRAM', category = 'Телеграм-канал / Сигналы', influenceWeight = 0.8, approveImmediately = true } = req.body;

  if (!username || typeof username !== 'string' || !username.trim()) {
    res.status(400).json({ error: 'Укажите юзернейм Telegram-канала (например, @WatcherGuru или ссылку t.me/...) или адрес источника.' });
    return;
  }

  const normalizedHandle = normalizeChannelHandle(username, sourceType);
  const existing = systemState.channels.find(
    (c) => c.username.toLowerCase() === normalizedHandle.toLowerCase()
  );
  if (existing) {
    res.status(400).json({ error: `Источник ${normalizedHandle} уже добавлен в матрицу мониторинга.` });
    return;
  }

  const cleanTitle =
    title && typeof title === 'string' && title.trim()
      ? title.trim()
      : normalizedHandle.replace(/^@/, '').replace(/_/g, ' ');

  const newChannelId = Math.max(1000, ...systemState.channels.map((c) => c.channelId || 1000)) + 1;
  const weightVal = Math.max(0.1, Math.min(1.0, Number(influenceWeight) || 0.8));

  const newChannel = {
    channelId: newChannelId,
    title: cleanTitle,
    username: normalizedHandle,
    sourceType,
    category,
    influenceWeight: weightVal,
    isEnabled: true,
    lastSignalText: 'Загрузка последней публикации из источника...',
    lastParsedAt: Date.now(),
    status: approveImmediately ? 'APPROVED' : 'QUARANTINE',
    trustScore: approveImmediately ? 82.0 : 65.0,
    scamEditCount: 0,
    totalSignals: 0,
    winRateShadow: 0.67,
    profitFactor: 1.68,
    maxDrawdownPct: 3.4,
    daysInQuarantine: approveImmediately ? 14 : 1,
  };

  systemState.channels.unshift(newChannel);

  // Immediately scrape the real latest post from the newly added channel
  const feedItem = await scanActiveNewsChannelOnce(false, newChannel);

  savePersistedState();
  const feedSlice = systemState.parsedNewsFeed.slice(0, 30);

  res.json({
    success: true,
    channel: newChannel,
    added: newChannel,
    feedItem,
    channels: systemState.channels,
    newsFeed: feedSlice,
    parsedNewsFeed: feedSlice,
    weightedSentimentScore: computeWeightedSentimentScore(),
  });
});

app.patch('/api/news-sources/:channelId', (req: Request, res: Response) => {
  const channelId = parseInt(req.params.channelId, 10);
  const channel = systemState.channels.find((c) => c.channelId === channelId);
  if (!channel) {
    res.status(404).json({ error: 'Источник не найден' });
    return;
  }

  const { status, isEnabled, influenceWeight, trustScore, title, category } = req.body;
  if (status && ['APPROVED', 'QUARANTINE', 'BANNED'].includes(status)) {
    channel.status = status;
    if (status === 'BANNED') channel.isEnabled = false;
  }
  if (typeof isEnabled === 'boolean') {
    channel.isEnabled = isEnabled;
  }
  if (influenceWeight !== undefined) {
    channel.influenceWeight = Math.max(0, Math.min(1, Number(influenceWeight)));
  }
  if (trustScore !== undefined) {
    channel.trustScore = Math.max(0, Math.min(100, Number(trustScore)));
  }
  if (typeof title === 'string' && title.trim()) {
    channel.title = title.trim();
  }
  if (typeof category === 'string' && category.trim()) {
    channel.category = category.trim();
  }

  savePersistedState();
  const feedSlice = systemState.parsedNewsFeed.slice(0, 30);
  res.json({
    success: true,
    channel,
    channels: systemState.channels,
    newsFeed: feedSlice,
    parsedNewsFeed: feedSlice,
    weightedSentimentScore: computeWeightedSentimentScore(),
  });
});

app.delete('/api/news-sources/:channelId', (req: Request, res: Response) => {
  const channelId = parseInt(req.params.channelId, 10);
  const idx = systemState.channels.findIndex((c) => c.channelId === channelId);
  if (idx === -1) {
    res.status(404).json({ error: 'Источник не найден' });
    return;
  }

  const removed = systemState.channels.splice(idx, 1)[0];
  systemState.parsedNewsFeed = systemState.parsedNewsFeed.filter((f) => f.channelId !== channelId);
  savePersistedState();
  const feedSlice = systemState.parsedNewsFeed.slice(0, 30);

  res.json({
    success: true,
    removed,
    channels: systemState.channels,
    newsFeed: feedSlice,
    parsedNewsFeed: feedSlice,
    weightedSentimentScore: computeWeightedSentimentScore(),
  });
});

app.post('/api/news-sources/scan', async (req: Request, res: Response) => {
  const activeChannels = systemState.channels.filter(
    (c) => c.status !== 'BANNED' && c.isEnabled !== false
  );

  if (activeChannels.length === 0) {
    res.status(400).json({ error: 'Нет активных источников для сканирования. Включите хотя бы один канал.' });
    return;
  }

  const targetChannelId = req.body?.channelId ? Number(req.body.channelId) : undefined;
  const preferred = targetChannelId
    ? activeChannels.find((c) => c.channelId === targetChannelId)
    : undefined;

  let latestItem: any = null;
  if (preferred) {
    latestItem = await scanActiveNewsChannelOnce(true, preferred);
  } else {
    for (let i = 0; i < activeChannels.length; i++) {
      const item = await scanActiveNewsChannelOnce(i === 0, activeChannels[i]);
      if (i === 0 || !latestItem) latestItem = item;
    }
  }

  // Trigger an immediate bot engine evaluation so fresh Telegram signals are acted upon right away
  if (systemState.botTradingEnabled && !systemState.isKillSwitchActive) {
    await runBotEngineCycle().catch(() => {});
  }

  const feedSlice = systemState.parsedNewsFeed.slice(0, 30);

  res.json({
    success: true,
    scannedCount: preferred ? 1 : activeChannels.length,
    latestSignal: latestItem,
    scannedItem: latestItem,
    channels: systemState.channels,
    newsFeed: feedSlice,
    parsedNewsFeed: feedSlice,
    weightedSentimentScore: computeWeightedSentimentScore(),
  });
});

app.get('/api/telegram/status', (_req: Request, res: Response) => {
  res.json(buildTelegramStatusPayload());
});

app.post('/api/telegram/dnd', async (req: Request, res: Response) => {
  const { durationMinutes, customInput, chatId, sendConfirmation = true } = req.body || {};
  let mins = 0;
  if (typeof customInput === 'string' && customInput.trim()) {
    const parsed = parseDndDurationArg(customInput);
    mins = parsed !== null ? parsed : 60;
  } else if (typeof durationMinutes === 'number') {
    mins = durationMinutes;
  }

  const dndRes = setTelegramDnd(mins, typeof chatId === 'string' ? chatId.trim() : undefined);
  const tg = systemState.telegramBot;

  if (sendConfirmation && tg.subscribers.length > 0) {
    const msgHtml = dndRes.active
      ? `🌙 <b>Режим «Не беспокоить» включен на ${mins} мин.</b>\n\nСтатус: ${formatDndRemainingText(dndRes.dndUntil)}\n\n<i>Уведомления о сделках и сигналах приостановлены. Критические оповещения безопасности (Стоп-Кран) остаются активными.</i>`
      : `🔔 <b>Режим «Не беспокоить» отключен!</b>\n\nВсе торговые уведомления терминала ZimaTrade снова доставляются в обычном режиме.`;
    for (const sub of tg.subscribers) {
      sendTelegramMessageToChat(sub.chatId, msgHtml, getTelegramReplyKeyboard()).catch(() => {});
    }
  }

  res.json({
    success: true,
    dndUntil: dndRes.dndUntil,
    dndActive: dndRes.active,
    dndRemainingSeconds: dndRes.remainingSeconds,
    message: dndRes.active
      ? `Режим «Не беспокоить» активирован на ${mins} мин.`
      : 'Режим «Не беспокоить» выключен. Уведомления активны.',
    status: buildTelegramStatusPayload(),
  });
});

app.post('/api/telegram/sanitize-profile', async (_req: Request, res: Response) => {
  const guardRes = await enforceTelegramBotProfileGuard(true);
  res.json({
    success: true,
    sanitized: guardRes.sanitized,
    message: 'Профиль бота (имя, описание на всех языках и меню команд) очищен и защищен.',
    status: buildTelegramStatusPayload(),
  });
});

app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret || req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret) {
    return res.status(401).json({ ok: false, error: 'webhook secret required (TELEGRAM_WEBHOOK_SECRET)' });
  }
  try {
    const upd = req.body;
    const processed = await handleIncomingTelegramUpdate(upd, false);
    savePersistedState();

    if (processed.chatId && processed.replyHtml) {
      res.status(200).json({
        method: 'sendMessage',
        chat_id: processed.chatId,
        text: processed.replyHtml,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: processed.replyMarkup || getTelegramReplyKeyboard(),
      });
      return;
    }
    res.status(200).json({ ok: true });
  } catch {
    res.status(200).json({ ok: true });
  }
});

app.get('/api/telegram/outbox', (_req: Request, res: Response) => {
  res.json({
    outbox: telegramOutboxQueue,
    subscribers: systemState.telegramBot.subscribers,
    botUsername: systemState.telegramBot.botUsername,
  });
});

app.post('/api/telegram/outbox/ack', (req: Request, res: Response) => {
  const { ids } = req.body || {};
  if (Array.isArray(ids) && ids.length > 0) {
    const idSet = new Set(ids);
    for (let i = telegramOutboxQueue.length - 1; i >= 0; i--) {
      if (idSet.has(telegramOutboxQueue[i].id)) {
        telegramOutboxQueue.splice(i, 1);
      }
    }
  }
  systemState.telegramBot.verified = true;
  systemState.telegramBot.lastError = null;
  res.json({ ok: true, remaining: telegramOutboxQueue.length });
});

app.post('/api/telegram/config', async (req: Request, res: Response) => {
  const { enabled, botToken, botUsername, chatId, removeChatId, toggles } = req.body;
  const tg = systemState.telegramBot;
  let tokenRejected = false;

  if (typeof enabled === 'boolean') {
    tg.enabled = enabled;
  }
  if (typeof botUsername === 'string' && isKeyValid(botUsername)) {
    const cleanU = botUsername.trim();
    tg.botUsername = cleanU.startsWith('@') ? cleanU : `@${cleanU}`;
  }
  if (typeof botToken === 'string' && botToken.trim() && !botToken.includes('...')) {
    const cleanTok = botToken.trim();
    if (isValidTelegramBotToken(cleanTok)) {
      tg.botToken = cleanTok;
      process.env.TELEGRAM_BOT_TOKEN = tg.botToken;
      writeEnvFile(path.resolve(process.cwd(), '.env'), { TELEGRAM_BOT_TOKEN: tg.botToken });
      await verifyTelegramBot();
      await enforceTelegramBotProfileGuard(true).catch(() => {});
    } else {
      tokenRejected = true;
    }
  }
  if (toggles && typeof toggles === 'object') {
    tg.toggles = {
      ...tg.toggles,
      ...toggles,
    };
  }
  if (typeof removeChatId === 'string' && removeChatId.trim()) {
    tg.subscribers = tg.subscribers.filter((s) => s.chatId !== removeChatId.trim());
  }
  if (typeof chatId === 'string' && isValidTelegramChatId(chatId)) {
    const cleanId = chatId.trim();
    const exists = tg.subscribers.find((s) => s.chatId === cleanId);
    if (!exists) {
      tg.subscribers.unshift({
        chatId: cleanId,
        username: 'operator',
        firstName: 'Оператор (Боевой терминал)',
        type: 'manual',
        connectedAt: Date.now(),
        lastInteractionAt: Date.now(),
        dndUntil: tg.dndUntil || null,
      });
    }
    process.env.TELEGRAM_CHAT_ID = cleanId;
    writeEnvFile(path.resolve(process.cwd(), '.env'), { TELEGRAM_CHAT_ID: cleanId });
  }

  tg.subscribers = tg.subscribers.filter((s) => s && isValidTelegramChatId(s.chatId));
  savePersistedState();

  if (tokenRejected) {
    res.status(400).json({
      success: false,
      error: 'Некорректный формат токена Telegram-бота. Ожидается формат 123456789:AA... от @BotFather.',
      status: buildTelegramStatusPayload(),
    });
    return;
  }

  res.json({
    success: true,
    status: buildTelegramStatusPayload(),
  });
});

app.post('/api/telegram/sync-updates', async (_req: Request, res: Response) => {
  const verifyRes = await verifyTelegramBot();
  const pollRes = await pollTelegramUpdates();
  await enforceTelegramBotProfileGuard(false).catch(() => {});
  const tg = systemState.telegramBot;

  res.json({
    success: true,
    verified: verifyRes.ok,
    newSubscribers: pollRes.newSubscribers,
    processedUpdates: pollRes.processedUpdates,
    subscribersCount: tg.subscribers.length,
    message:
      tg.subscribers.length > 0
        ? `Бот ${tg.botUsername} активен! Подключено получателей: ${tg.subscribers.length} (Chat ID: ${tg.subscribers.map((s) => s.chatId).join(', ')}).`
        : `Бот ${tg.botUsername} проверен и ждет вашего сообщения. Откройте ${tg.botUsername} в Telegram и нажмите /start (или введите ваш Chat ID вручную).`,
    status: buildTelegramStatusPayload(),
  });
});

app.post('/api/telegram/test', async (req: Request, res: Response) => {
  const { chatId } = req.body || {};
  const tg = systemState.telegramBot;

  if (typeof chatId === 'string' && isValidTelegramChatId(chatId)) {
    const cleanId = chatId.trim();
    if (!tg.subscribers.some((s) => s.chatId === cleanId)) {
      tg.subscribers.unshift({
        chatId: cleanId,
        username: 'operator',
        firstName: 'Оператор (Ручной ввод)',
        type: 'manual',
        connectedAt: Date.now(),
        lastInteractionAt: Date.now(),
        dndUntil: tg.dndUntil || null,
      });
    }
  }

  // Poll updates first in case the user just pressed /start in @zimatradeai_bot
  await pollTelegramUpdates().catch(() => {});

  const equity = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2);
  const dndStatus = formatDndRemainingText(tg.dndUntil);
  const result = await dispatchTelegramNotification({
    category: 'TEST',
    title: `🔔 ТЕСТОВОЕ УВЕДОМЛЕНИЕ · ZimaTrade`,
    htmlBody: `Связь с ботом <b>${tg.botUsername}</b> и кнопочное меню активны!\n\n💰 <b>Текущий баланс:</b> $${equity} USDT\n📊 <b>Открытых сделок:</b> ${systemState.activePositions.length}\n🛡 <b>Риск-Файрвол:</b> 1.5% на сделку / 5.0% дневной лимит\n🔔 <b>Режим тишины (DND):</b> ${dndStatus}`,
    plainPreview: `Тест соединения ${tg.botUsername}: Баланс $${equity} USDT, открыто ${systemState.activePositions.length} поз.`,
    isManualOrUrgent: true,
  });

  savePersistedState();

  res.json({
    success: true,
    deliveredCount: result.deliveredCount,
    deliveryStatus: result.status,
    errorText: result.errorText,
    message:
      result.status === 'DELIVERED'
        ? `Тестовое сообщение и кнопочное меню успешно отправлены в Telegram (${result.deliveredCount} получ.) через ${tg.botUsername}!`
        : tg.subscribers.length === 0
        ? `Уведомление сформировано в журнале! Чтобы получать push в самом Telegram, откройте ${tg.botUsername} и нажмите /start (или укажите ваш Chat ID).`
        : `Уведомление записано в журнал (Ответ API: ${result.errorText || 'ожидание диалога с ботом'}).`,
    status: buildTelegramStatusPayload(),
  });
});

app.post('/api/telegram/send-report', async (_req: Request, res: Response) => {
  await pollTelegramUpdates().catch(() => {});
  const breakdown = calculateMskPeriodBreakdown({
    closedTrades: systemState.closedTrades,
    baseCapitalUsdt: systemState.capitalUsdt,
  });
  const result = await dispatchDailyTelegramDigestReport(true);
  res.json({
    success: true,
    ...result,
    breakdown,
    message:
      result.deliveredCount > 0
        ? `Отчет PnL (сегодня/неделя/месяц) отправлен в Telegram (${result.deliveredCount} получ.)!`
        : 'Отчет сформирован (нет активных подписчиков Telegram или включен dev-режим без ENABLE_DEV_TELEGRAM).',
  });
});
}
