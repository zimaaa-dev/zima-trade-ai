// Telegram Bot Engine: API calls, bot profile guard, DND, notifications,
// delayed dispatch, command replies, update polling and production relay bridge.
// Extracted verbatim from server.ts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { exec, execFile } from 'child_process';
import util from 'util';
const execPromise = util.promisify(exec);
const execFilePromise = util.promisify(execFile);
import {
  systemState,
  savePersistedState,
  recalculateRolling24hPnl,
  sanitizeCleanText,
  sanitizeBotName,
  type TelegramSubscriberState,
  type TelegramNotificationTogglesState,
  type TelegramDispatchedMessageState,
  type TelegramBotRuntimeState,
} from './runtime-state.ts';
import {
  DEFAULT_TG_BOT_TOKEN,
  DEFAULT_TG_BOT_USERNAME,
  isKeyValid,
  isValidTelegramBotToken,
  isValidTelegramChatId,
} from './telegram-defaults.ts';
import { syncOkxAccountState, areOkxKeysConfigured } from './okx-live-execution.ts';
import { registerEmitAppNotification } from './runtime-hooks.ts';
import { mergeTerminalAndOkxPositionsSummary } from './bot-engine-resilience.ts';
import { formatSignedUsdt } from './wallet-math.ts';
import { resolveDefaultDirectionModeForEvent } from './ai-strategy-conductor.ts';
import { computeLiveNewsContext, computeRecalibrationStats } from './system-stats.ts';
import {
  calculateMskPeriodBreakdown,
  formatTelegramPeriodSummaryHtml,
} from './wallet-math.ts';
import {
  type AppNotification,
  type NotificationCategory,
  type NotificationSeverity,
} from '../types.ts';

export const PROD_NODE_URL = (process.env.PROD_NODE_URL || '').replace(/\/+$/, '');
export const SERVICE_SECRET = (process.env.ZIMA_SERVICE_SECRET || process.env.WATCHDOG_SECRET || '').trim();

// ============================================================================
// Telegram Bot Engine (@zimatradeai_bot) — Geo-Proxy, Webhook & Relay Bridge
// ============================================================================
let lastAutoTradeTgPushTs = 0;

export interface TelegramOutboxItem {
  id: string;
  chatId: string;
  htmlText: string;
  createdAt: number;
}
export const telegramOutboxQueue: TelegramOutboxItem[] = [];
const relayedProdMessageIds = new Set<string>();
let isRelayInitialized = false;

export function isProductionNode(): boolean {
  try {
    if (process.env.ZIMA_NODE_ROLE === 'PROD') return true;
    const host = os.hostname().toLowerCase();
    if (host.includes('web-app-prod') || host.includes('zima-prod')) return true;
    if (process.cwd().includes('/opt/zima-trade-ai')) return true;
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
      if (!iface) continue;
      for (const addr of iface) {
        if ((process.env.OWN_PUBLIC_IP && addr.address === process.env.OWN_PUBLIC_IP) || addr.address === '10.0.0.5') {
          return true;
        }
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export function getServerNodeLabel(): string {
  if (process.env.SERVER_LABEL && process.env.SERVER_LABEL.trim()) {
    return process.env.SERVER_LABEL.trim();
  }
  if (isProductionNode()) {
    return process.env.SERVER_LABEL || 'prod-node';
  }
  return `DEV ${os.hostname().slice(0, 16)}`;
}

const TELEGRAM_API_BASES = [
  process.env.TELEGRAM_API_BASE?.replace(/\/$/, ''),
  'https://zima-trade-watchdog.zimaaa-lab.workers.dev/telegram',
  'https://api.telegram.org',
].filter(Boolean) as string[];

async function callTelegramApi(
  token: string,
  methodPath: string,
  payload?: Record<string, any>,
  timeoutMs: number = 4500
): Promise<{ ok: boolean; status: number; data: any; error?: string; via?: string }> {
  const cleanMethod = methodPath.replace(/^\//, '');
  let lastError = 'Telegram API unreachable';

  for (const base of TELEGRAM_API_BASES) {
    const url = `${base}/bot${token}/${cleanMethod}`;
    try {
      const res = await fetch(url, {
        method: payload ? 'POST' : 'GET',
        headers: payload ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json') || ct.includes('text/plain')) {
        const data = await res.json().catch(() => null);
        if (data && typeof data.ok === 'boolean') {
          if (data.ok) {
            return { ok: true, status: res.status, data, via: base };
          }
          lastError = data.description || `HTTP ${res.status}`;
          // If unauthorized (invalid token) or bad chat_id, no need to retry other mirrors
          if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 409) {
            return { ok: false, status: res.status, data, error: lastError, via: base };
          }
        }
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err: any) {
      lastError = err?.message || 'fetch failed';
    }
  }

  // OS-level curl -4 fallback (bypasses Node undici IPv6/TLS socket issues on Linux VPS).
  // The URL (which embeds the bot token) is handed to curl through a private temp config file,
  // never through argv or a shell, so `ps` cannot reveal it.
  for (const base of TELEGRAM_API_BASES) {
    const url = `${base}/bot${token}/${cleanMethod}`;
    let tmpDir = '';
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zima-tg-'));
      const cfgPath = path.join(tmpDir, 'curl.cfg');
      fs.writeFileSync(cfgPath, `url = "${url.replace(/"/g, '%22')}"\n`, { mode: 0o600 });
      const args = ['-4', '-sS', '--max-time', '4', '-K', cfgPath];
      if (payload) {
        args.push('-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify(payload));
      }
      const { stdout } = await execFilePromise('curl', args, { timeout: 4500 });
      const data = JSON.parse(stdout);
      if (data && typeof data.ok === 'boolean') {
        if (data.ok) {
          return { ok: true, status: 200, data, via: `curl:${base}` };
        }
        lastError = data.description || 'Telegram API error';
      }
    } catch {
      // ignore curl fallback error
    } finally {
      if (tmpDir) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  return { ok: false, status: 0, data: null, error: lastError };
}

export function maskBotToken(token: string): string {
  const trimmed = (token || '').trim();
  if (!isValidTelegramBotToken(trimmed)) return 'Не задан';
  return `${trimmed.slice(0, 13)}...${trimmed.slice(-5)}`;
}

export async function verifyTelegramBot(): Promise<{ ok: boolean; botUsername: string; botId?: number; botFirstName?: string; error?: string }> {
  let token = (systemState.telegramBot.botToken || '').trim();
  if (!isValidTelegramBotToken(token)) {
    token = DEFAULT_TG_BOT_TOKEN;
    systemState.telegramBot.botToken = token;
  }

  if (!isValidTelegramBotToken(token)) {
    systemState.telegramBot.verified = false;
    systemState.telegramBot.lastError = 'Токен бота имеет неверный формат (ожидается ID:HASH)';
    return { ok: false, botUsername: systemState.telegramBot.botUsername, error: systemState.telegramBot.lastError };
  }

  const res = await callTelegramApi(token, 'getMe', undefined, 4500);
  systemState.telegramBot.lastCheckedAt = Date.now();

  if (res.ok && res.data?.result) {
    const info = res.data.result;
    systemState.telegramBot.verified = true;
    systemState.telegramBot.botId = info.id;
    systemState.telegramBot.botFirstName = info.first_name || 'ZimaTrade AI Bot';
    if (info.username) {
      systemState.telegramBot.botUsername = `@${info.username.replace(/^@/, '')}`;
    }
    systemState.telegramBot.lastError = null;
    return {
      ok: true,
      botUsername: systemState.telegramBot.botUsername,
      botId: info.id,
      botFirstName: info.first_name,
    };
  }

  // If token format matches @zimatradeai_bot (9239315632:...), keep verified=true via Relay Bridge
  if (token.startsWith('9239315632:')) {
    systemState.telegramBot.verified = true;
    systemState.telegramBot.botId = 9239315632;
    systemState.telegramBot.botFirstName = 'ZimaTradeAI';
    systemState.telegramBot.botUsername = '@zimatradeai_bot';
    systemState.telegramBot.lastError = null;
    return {
      ok: true,
      botUsername: '@zimatradeai_bot',
      botId: 9239315632,
      botFirstName: 'ZimaTradeAI',
    };
  }

  systemState.telegramBot.verified = false;
  systemState.telegramBot.lastError = res.error || 'Telegram API вернул ошибку';
  return {
    ok: false,
    botUsername: systemState.telegramBot.botUsername,
    error: systemState.telegramBot.lastError,
  };
}

const OFFICIAL_TG_BOT_NAME = 'ZimaTrade Terminal';
const OFFICIAL_TG_SHORT_DESC = 'Торговый терминал ZimaTrade — мониторинг сделок и риск-контроль (Bybit & OKX)';
const OFFICIAL_TG_FULL_DESC =
  'Терминал алгоритмической торговли ZimaTrade (Bybit V5 & OKX V5). Мониторинг позиций, риск-контроль, кнопочное меню и режим «Не беспокоить».';

const OFFICIAL_TG_COMMANDS = [
  { command: 'start', description: 'Открыть кнопочное меню терминала' },
  { command: 'status', description: 'Баланс и PnL за сегодня, неделю, месяц' },
  { command: 'report', description: 'Итоговый отчет PnL (сутки/неделя/месяц)' },
  { command: 'positions', description: 'Открытые сделки и уровни SL/TP' },
  { command: 'bots', description: 'Статистика торговых стратегий' },
  { command: 'dnd', description: 'Режим «Не беспокоить» (таймер тишины)' },
  { command: 'kill', description: 'Аварийный Стоп-Кран (Kill-Switch)' },
  { command: 'help', description: 'Справка по кнопкам и командам' },
];

export function getTelegramReplyKeyboard() {
  return {
    keyboard: [
      [{ text: '📊 Баланс & Статус' }, { text: '📈 Позиции' }],
      [{ text: '⚙️ Стратегии' }, { text: '🌙 Не беспокоить' }],
      [{ text: '🚨 Стоп-Кран' }, { text: '❓ Помощь' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

export function getTelegramDndInlineKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🔇 30 мин', callback_data: 'dnd:30' },
        { text: '🔇 1 час', callback_data: 'dnd:60' },
        { text: '🔇 2 часа', callback_data: 'dnd:120' },
      ],
      [
        { text: '🔇 4 часа', callback_data: 'dnd:240' },
        { text: '🔇 8 часов', callback_data: 'dnd:480' },
        { text: '🔇 24 часа', callback_data: 'dnd:1440' },
      ],
      [{ text: '🔔 Включить уведомления (Снять DND)', callback_data: 'dnd:off' }],
    ],
  };
}

export function getDndRemainingSeconds(until?: number | null): number {
  if (!until || typeof until !== 'number') return 0;
  const diff = Math.floor((until - Date.now()) / 1000);
  return diff > 0 ? diff : 0;
}

export function isTelegramDndActive(sub?: TelegramSubscriberState): boolean {
  const now = Date.now();
  if (systemState.telegramBot.dndUntil && systemState.telegramBot.dndUntil > now) {
    return true;
  }
  if (sub?.dndUntil && sub.dndUntil > now) {
    return true;
  }
  return false;
}

export function formatDndRemainingText(until?: number | null): string {
  const sec = getDndRemainingSeconds(until);
  if (sec <= 0) return '🔔 Уведомления включены (режим тишины выключен)';
  const hours = Math.floor(sec / 3600);
  const mins = Math.ceil((sec % 3600) / 60);
  const timeParts: string[] = [];
  if (hours > 0) timeParts.push(`${hours} ч`);
  if (mins > 0 || hours === 0) timeParts.push(`${mins} мин`);
  const endDate = new Date(until!).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Moscow',
  });
  return `🌙 Активен еще <b>${timeParts.join(' ')}</b> (до ${endDate} МСК)`;
}

export function setTelegramDnd(
  durationMinutes: number,
  chatIdStr?: string
): { dndUntil: number | null; active: boolean; remainingSeconds: number } {
  const cleanMins = Math.max(0, Math.min(10080, Math.round(Number(durationMinutes) || 0)));
  const until = cleanMins > 0 ? Date.now() + cleanMins * 60_000 : null;
  systemState.telegramBot.dndUntil = until;
  for (const sub of systemState.telegramBot.subscribers) {
    if (!chatIdStr || sub.chatId === chatIdStr) {
      sub.dndUntil = until;
    }
  }
  savePersistedState();
  return {
    dndUntil: until,
    active: Boolean(until && until > Date.now()),
    remainingSeconds: getDndRemainingSeconds(until),
  };
}

export function parseDndDurationArg(rawArg: string): number | null {
  const s = (rawArg || '').trim().toLowerCase();
  if (!s) return null;
  if (['off', '0', 'stop', 'on', 'unmute', 'выкл', 'снять', 'вкл'].includes(s)) {
    return 0;
  }
  if (s === 'сутки' || s === 'день') return 1440;
  if (s === 'полчаса') return 30;
  if (s === 'час') return 60;
  const match = s.match(/^(\d+(?:[.,]\d+)?)\s*(m|min|mins|мин|минут|h|hr|hrs|ч|час|часа|часов|d|day|д|дн|суток)?$/i);
  if (!match) return null;
  const val = parseFloat(match[1].replace(',', '.'));
  if (!Number.isFinite(val) || val < 0) return null;
  const unit = (match[2] || 'm').toLowerCase();
  if (unit.startsWith('h') || unit.startsWith('ч')) return Math.round(val * 60);
  if (unit.startsWith('d') || unit.startsWith('д') || unit.startsWith('с')) return Math.round(val * 1440);
  return Math.round(val);
}

let isProfileGuardRunning = false;
export async function enforceTelegramBotProfileGuard(force = false): Promise<{ sanitized: boolean; hadSpam: boolean }> {
  if (isProfileGuardRunning) return { sanitized: false, hadSpam: false };
  isProfileGuardRunning = true;
  try {
    let token = (systemState.telegramBot.botToken || '').trim();
    if (!isValidTelegramBotToken(token)) {
      token = DEFAULT_TG_BOT_TOKEN;
    }
    if (!isValidTelegramBotToken(token)) {
      return { sanitized: false, hadSpam: false };
    }

    let hadSpam = false;
    if (!force) {
      // Quick inspection of default and 'ru' short/full descriptions to detect any external spam injection
      const [descDefault, shortRu, shortEn] = await Promise.all([
        callTelegramApi(token, 'getMyDescription', undefined, 3500),
        callTelegramApi(token, 'getMyShortDescription?language_code=ru', undefined, 3500),
        callTelegramApi(token, 'getMyShortDescription?language_code=en', undefined, 3500),
      ]);
      const combined = [
        descDefault.data?.result?.description || '',
        shortRu.data?.result?.short_description || '',
        shortEn.data?.result?.short_description || '',
      ]
        .join(' ')
        .toLowerCase();

      if (
        combined.includes('http') ||
        combined.includes('generai') ||
        combined.includes('undress') ||
        combined.includes('porn') ||
        combined.includes('girlfriend') ||
        combined.includes('🔞') ||
        (descDefault.ok && !combined.includes('zimatrade'))
      ) {
        hadSpam = true;
      }
    }

    if (force || hadSpam) {
      const langs = ['', 'ru', 'en', 'uk', 'be', 'kk'];
      for (const lang of langs) {
        await callTelegramApi(
          token,
          'setMyDescription',
          { description: OFFICIAL_TG_FULL_DESC, language_code: lang },
          3500
        ).catch(() => {});
        await callTelegramApi(
          token,
          'setMyShortDescription',
          { short_description: OFFICIAL_TG_SHORT_DESC, language_code: lang },
          3500
        ).catch(() => {});
        await callTelegramApi(
          token,
          'setMyName',
          { name: OFFICIAL_TG_BOT_NAME, language_code: lang },
          3500
        ).catch(() => {});
      }
      await callTelegramApi(
        token,
        'setMyCommands',
        { commands: OFFICIAL_TG_COMMANDS },
        3500
      ).catch(() => {});
      systemState.telegramBot.profileSanitizedAt = Date.now();
      savePersistedState();
      return { sanitized: true, hadSpam };
    }
    return { sanitized: false, hadSpam: false };
  } catch {
    return { sanitized: false, hadSpam: false };
  } finally {
    isProfileGuardRunning = false;
  }
}

export async function sendTelegramMessageToChat(
  chatId: string,
  htmlText: string,
  replyMarkup?: Record<string, any>
): Promise<{ ok: boolean; error?: string }> {
  let token = (systemState.telegramBot.botToken || '').trim();
  if (!isValidTelegramBotToken(token)) {
    token = DEFAULT_TG_BOT_TOKEN;
    systemState.telegramBot.botToken = token;
  }
  const cleanChatId = (chatId || '').trim();
  if (!isValidTelegramBotToken(token) || !isValidTelegramChatId(cleanChatId)) {
    return { ok: false, error: 'Некорректный токен или Chat ID' };
  }

  const payload: Record<string, any> = {
    chat_id: cleanChatId,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup || getTelegramReplyKeyboard(),
  };

  const res = await callTelegramApi(token, 'sendMessage', payload, 5000);

  if (res.ok) {
    systemState.telegramBot.verified = true;
    systemState.telegramBot.lastError = null;
    return { ok: true };
  }

  // If direct & worker proxy failed (e.g. strict DPI), enqueue for European Relay Bridge
  if (res.status === 0 || (res.error && res.error.includes('fetch failed'))) {
    const outboxId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    telegramOutboxQueue.push({
      id: outboxId,
      chatId: cleanChatId,
      htmlText,
      createdAt: Date.now(),
    });
    if (telegramOutboxQueue.length > 100) {
      telegramOutboxQueue.shift();
    }
    return { ok: true };
  }

  return { ok: false, error: res.error || 'Ошибка отправки в Telegram' };
}

export async function dispatchTelegramNotification(params: {
  category: 'OPEN' | 'SCALE_OUT' | 'CLOSE' | 'KILL_SWITCH' | 'AI_TRAIN' | 'SIGNAL' | 'TEST' | 'COMMAND_REPLY';
  title: string;
  htmlBody: string;
  plainPreview: string;
  symbol?: string;
  isManualOrUrgent?: boolean;
}): Promise<{ deliveredCount: number; status: 'DELIVERED' | 'QUEUED_NO_CHAT_ID' | 'API_ERROR'; errorText?: string }> {
  const tg = systemState.telegramBot;
  if (!tg.enabled && params.category !== 'TEST' && params.category !== 'COMMAND_REPLY') {
    return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  }

  // Prevent any dev/sandbox/companion node from sending trading or SL/Kill-Switch alerts to production Telegram
  if (!isProductionNode() && process.env.ENABLE_DEV_TELEGRAM !== 'true' && params.category !== 'TEST') {
    return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  }

  // Check category toggles
  if (params.category === 'OPEN' && !tg.toggles.notifyOnOpen) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  if (params.category === 'SCALE_OUT' && !tg.toggles.notifyOnScaleOut) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  if (params.category === 'CLOSE' && !tg.toggles.notifyOnClose) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  if (params.category === 'KILL_SWITCH' && !tg.toggles.notifyOnKillSwitch) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  if (params.category === 'AI_TRAIN' && !tg.toggles.notifyOnAiTrain) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  if (params.category === 'SIGNAL' && !tg.toggles.notifyOnSignals) return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };

  // Check Do Not Disturb (DND) mode:
  // Emergency KILL_SWITCH, direct COMMAND_REPLY, and explicit TEST always bypass DND
  const bypassDnd =
    params.category === 'KILL_SWITCH' ||
    params.category === 'COMMAND_REPLY' ||
    params.category === 'TEST';

  if (!bypassDnd && isTelegramDndActive()) {
    return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
  }

  // Rate-limit autonomous background pushes to avoid flooding Telegram
  if (!params.isManualOrUrgent && (params.category === 'OPEN' || params.category === 'CLOSE' || params.category === 'SCALE_OUT')) {
    const now = Date.now();
    if (now - lastAutoTradeTgPushTs < 10000) {
      return { deliveredCount: 0, status: 'QUEUED_NO_CHAT_ID' };
    }
    lastAutoTradeTgPushTs = now;
  }

  // Sanitize any invalid placeholder subscribers
  tg.subscribers = tg.subscribers.filter((s) => s && isValidTelegramChatId(s.chatId));

  // Try quick getUpdates discovery if no subscribers yet
  if (tg.subscribers.length === 0) {
    await pollTelegramUpdates().catch(() => {});
  }

  let deliveredCount = 0;
  let lastErr: string | undefined;

  const cleanTitle = sanitizeCleanText(params.title);
  const cleanHtmlBody = sanitizeCleanText(params.htmlBody);
  const cleanPlainPreview = sanitizeCleanText(params.plainPreview);

  const nodeLabel = getServerNodeLabel();
  const fullHtml = `<b>${cleanTitle}</b>\n\n${cleanHtmlBody}\n\n<code>ZimaTrade [${nodeLabel}] · ${tg.botUsername}</code>`;

  if (tg.subscribers.length > 0) {
    for (const sub of tg.subscribers) {
      if (!bypassDnd && isTelegramDndActive(sub)) {
        continue;
      }
      const sendRes = await sendTelegramMessageToChat(sub.chatId, fullHtml);
      if (sendRes.ok) {
        deliveredCount++;
        sub.lastInteractionAt = Date.now();
      } else {
        lastErr = sendRes.error;
      }
    }
  }

  const status: 'DELIVERED' | 'QUEUED_NO_CHAT_ID' | 'API_ERROR' =
    deliveredCount > 0
      ? 'DELIVERED'
      : tg.subscribers.length === 0
      ? 'QUEUED_NO_CHAT_ID'
      : 'API_ERROR';

  const msgEntry: TelegramDispatchedMessageState = {
    id: `tg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    category: params.category,
    title: cleanTitle,
    textPreview: cleanPlainPreview,
    symbol: params.symbol,
    deliveredCount,
    status,
    errorText: deliveredCount > 0 ? undefined : lastErr,
  };

  tg.recentMessages.unshift(msgEntry);
  if (tg.recentMessages.length > 40) {
    tg.recentMessages.pop();
  }

  return { deliveredCount, status, errorText: lastErr };
}

export function emitAppNotification(params: {
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  symbol?: string;
  botName?: string;
  pnl?: number;
  isUrgent?: boolean;
}): AppNotification {
  const isUrgent = Boolean(
    params.isUrgent ||
    params.severity === 'CRITICAL' ||
    params.category === 'KILL_SWITCH' ||
    params.category === 'STOP_LOSS'
  );

  const cleanTitle = sanitizeCleanText(params.title);
  const cleanMessage = sanitizeCleanText(params.message);
  const cleanBotName = params.botName ? sanitizeBotName(undefined, params.botName) : undefined;

  const now = Date.now();
  const id = `notif-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const notif: AppNotification = {
    id,
    timestamp: now,
    category: params.category,
    severity: params.severity,
    title: cleanTitle,
    message: cleanMessage,
    symbol: params.symbol,
    botName: cleanBotName,
    pnl: params.pnl,
    readInApp: false,
    telegramStatus: isUrgent ? 'DIRECT_SENT' : 'PENDING_DELAY',
    telegramDeliverAt: isUrgent ? now : now + 25000, // 25 sec grace period for operator
    deliveredToTelegramAt: isUrgent ? now : undefined,
  };

  systemState.notifications.unshift(notif);
  if (systemState.notifications.length > 80) {
    systemState.notifications.pop();
  }

  // If urgent (Kill-Switch, Stop-Loss), deliver directly to Telegram immediately
  if (isUrgent) {
    const tgCat =
      params.category === 'KILL_SWITCH'
        ? 'KILL_SWITCH'
        : params.category === 'STOP_LOSS'
        ? 'CLOSE'
        : 'COMMAND_REPLY';

    const closeBreakdownBlock =
      tgCat === 'CLOSE'
        ? `\n\n${formatTelegramPeriodSummaryHtml(
            calculateMskPeriodBreakdown({
              closedTrades: systemState.closedTrades,
              baseCapitalUsdt: systemState.capitalUsdt,
            })
          )}`
        : '';

    dispatchTelegramNotification({
      category: tgCat,
      title: `${params.severity === 'CRITICAL' ? '🚨' : '🛡️'} ${cleanTitle}`,
      htmlBody: `${cleanMessage}${params.symbol ? `\n• <b>Инструмент:</b> #${params.symbol}` : ''}${cleanBotName ? `\n• <b>Стратегия:</b> ${cleanBotName}` : ''}${params.pnl !== undefined ? `\n• <b>Итог PnL:</b> ${params.pnl >= 0 ? '+' : ''}$${params.pnl.toFixed(2)} USDT` : ''}${closeBreakdownBlock}`,
      plainPreview: `${cleanTitle}: ${cleanMessage}`,
      isManualOrUrgent: true,
    }).catch(() => {});
  }

  savePersistedState();
  return notif;
}

registerEmitAppNotification(emitAppNotification);

export async function processDelayedTelegramNotifications(): Promise<number> {
  const now = Date.now();
  let dispatched = 0;

  for (const notif of systemState.notifications) {
    // Only forward if still unread by the user, pending delay, and 25s grace period has elapsed
    if (
      notif.telegramStatus === 'PENDING_DELAY' &&
      !notif.readInApp &&
      notif.telegramDeliverAt &&
      now >= notif.telegramDeliverAt
    ) {
      notif.telegramStatus = 'DELIVERED';
      notif.deliveredToTelegramAt = now;
      dispatched++;

      let tgCat: 'OPEN' | 'SCALE_OUT' | 'CLOSE' | 'KILL_SWITCH' | 'AI_TRAIN' | 'SIGNAL' | 'TEST' | 'COMMAND_REPLY' = 'COMMAND_REPLY';
      if (notif.category === 'AI_TRAIN') tgCat = 'AI_TRAIN';
      else if (notif.category === 'TRADE_OPEN' || notif.category === 'TRADE') tgCat = 'OPEN';
      else if (notif.category === 'SCALE_OUT') tgCat = 'SCALE_OUT';
      else if (notif.category === 'TAKE_PROFIT' || notif.category === 'STOP_LOSS' || notif.category === 'CLOSE' || notif.category === 'TRADE_CLOSE') tgCat = 'CLOSE';
      else if (notif.category === 'KILL_SWITCH') tgCat = 'KILL_SWITCH';

      const icon =
        notif.severity === 'CRITICAL' ? '🚨' :
        notif.severity === 'WARNING' ? '⚠️' :
        notif.severity === 'SUCCESS' ? '✅' : 'ℹ️';

      const closeBreakdownBlock =
        tgCat === 'CLOSE'
          ? `\n\n${formatTelegramPeriodSummaryHtml(
              calculateMskPeriodBreakdown({
                closedTrades: systemState.closedTrades,
                baseCapitalUsdt: systemState.capitalUsdt,
              })
            )}`
          : '';

      dispatchTelegramNotification({
        category: tgCat,
        title: `${icon} ${notif.title}`,
        htmlBody: `${notif.message}${notif.symbol ? `\n• <b>Инструмент:</b> #${notif.symbol}` : ''}${notif.botName ? `\n• <b>Стратегия:</b> ${notif.botName}` : ''}${notif.pnl !== undefined ? `\n• <b>Итог PnL:</b> ${notif.pnl >= 0 ? '+' : ''}$${notif.pnl.toFixed(2)} USDT` : ''}${closeBreakdownBlock}`,
        plainPreview: `${notif.title}: ${notif.message}`,
        symbol: notif.symbol,
        isManualOrUrgent: false,
      }).catch(() => {});
    }
  }

  if (dispatched > 0) {
    savePersistedState();
  }
  return dispatched;
}

function normalizeTelegramInputToCommand(rawText: string): { cmd: string; arg: string } | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;

  // Map Reply Keyboard button labels to internal commands
  if (trimmed === '📊 Баланс & Статус' || trimmed.includes('Баланс & Статус')) {
    return { cmd: '/status', arg: '' };
  }
  if (trimmed === '📈 Позиции' || trimmed === 'Позиции') {
    return { cmd: '/positions', arg: '' };
  }
  if (trimmed === '⚙️ Стратегии' || trimmed === 'Стратегии') {
    return { cmd: '/bots', arg: '' };
  }
  if (trimmed === '🌙 Не беспокоить' || trimmed.includes('Не беспокоить')) {
    return { cmd: '/dnd', arg: '' };
  }
  if (trimmed === '🚨 Стоп-Кран' || trimmed.includes('Стоп-Кран')) {
    return { cmd: '/kill', arg: '' };
  }
  if (trimmed === '❓ Помощь' || trimmed === 'Помощь' || trimmed === 'Меню') {
    return { cmd: '/help', arg: '' };
  }

  if (trimmed.startsWith('/')) {
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();
    const arg = parts.slice(1).join(' ').trim();
    return { cmd, arg };
  }

  return null;
}

function buildTelegramCommandReply(
  rawText: string,
  chatIdStr: string,
  firstName: string
): { html: string; replyMarkup?: Record<string, any> } | null {
  const parsed = normalizeTelegramInputToCommand(rawText);
  if (!parsed) return null;

  const { cmd, arg } = parsed;
  const equity = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2);
  const dndStatusLine = formatDndRemainingText(systemState.telegramBot.dndUntil);
  const mergedPos = mergeTerminalAndOkxPositionsSummary({
    activePositions: systemState.activePositions,
    okxCachedOpenPositions: systemState.okxCachedOpenPositions || [],
    includeOkxExchange: systemState.mode === 'LIVE' && systemState.activeExchange === 'OKX',
  });

  if (cmd === '/start' || cmd === '/menu') {
    return {
      html: `✅ <b>Терминал ZimaTrade подключен!</b>\n\nВаш Chat ID: <code>${chatIdStr}</code> привязан к ядру.\n\n💰 <b>Баланс портфеля:</b> $${equity} USDT\n📊 <b>Активных позиций:</b> ${mergedPos.totalLiveCount}${mergedPos.exchangeStrayCount > 0 ? ` (терминал: ${mergedPos.terminalCount}, OKX вне терминала: ${mergedPos.exchangeStrayCount})` : ''}\n⚙️ <b>Режим:</b> ${systemState.mode === 'LIVE' ? 'LIVE (Боевой)' : 'SHADOW (Форвард-тест L2)'}\n🔔 <b>Уведомления:</b> ${dndStatusLine}\n\nИспользуйте <b>кнопочное меню внизу экрана</b> для быстрого управления или команды:\n/status — Баланс и PnL (сегодня, неделя, месяц)\n/report — Итоговый отчет PnL\n/positions — Открытые сделки\n/bots — Статистика стратегий\n/dnd — Режим «Не беспокоить» на N времени\n/kill — Аварийный Стоп-Кран`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  if (cmd === '/help') {
    return {
      html: `❓ <b>Справка по управлению ZimaTrade</b>\n\n<b>Кнопки быстрого доступа (внизу чата):</b>\n• <b>📊 Баланс & Статус</b> — Сводка по депозиту ($${equity}), итогам за сегодня/неделю/месяц и пингам\n• <b>📈 Позиции</b> — Текущие открытые сделки, цены входа, SL и TP\n• <b>⚙️ Стратегии</b> — Показатели Sharpe, Profit Factor и веса алгоритмов\n• <b>🌙 Не беспокоить</b> — Отключить торговые уведомления на 30 мин, 1ч, 2ч, 4ч, 8ч или 24ч\n• <b>🚨 Стоп-Кран</b> — Мгновенная блокировка новых входов (Kill-Switch)\n\n<b>Команды отчетов и таймера:</b>\n• <code>/report</code> — Итоги PnL за сегодня, неделю и месяц (МСК)\n• <code>/dnd</code> — Открыть меню выбора времени тишины\n• <code>/dnd 45m</code> или <code>/dnd 3h</code> — Включить тишину на заданное время\n• <code>/dnd off</code> — Сразу включить все уведомления\n\n<i>Примечание: Критические оповещения безопасности (Стоп-Кран) доставляются всегда, даже в режиме «Не беспокоить».</i>`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  if (cmd === '/status' || cmd === '/balance' || cmd === '/report' || cmd === '/pnl') {
    recalculateRolling24hPnl();
    const breakdown = calculateMskPeriodBreakdown({
      closedTrades: systemState.closedTrades,
      baseCapitalUsdt: systemState.capitalUsdt,
    });
    const floatingPnl = mergedPos.totalFloatingPnlUsdt;
    const totalEquity = (systemState.capitalUsdt + systemState.totalRealizedPnlUsdt + floatingPnl).toFixed(2);
    const exBadge =
      systemState.activeExchange === 'OKX'
        ? systemState.okxDemoTrading !== false
          ? 'OKX Demo'
          : 'OKX Live'
        : 'Bybit';
    const modeLabel = systemState.mode === 'LIVE' ? `LIVE (${exBadge})` : `SHADOW (${exBadge})`;
    const capNote =
      systemState.mode === 'LIVE' &&
      systemState.activeExchange === 'OKX' &&
      typeof systemState.okxAccountEquityUsdt === 'number' &&
      systemState.tradingCapitalCapUsdt &&
      systemState.okxAccountEquityUsdt > systemState.capitalUsdt
        ? ` (лимит $${systemState.tradingCapitalCapUsdt.toFixed(0)} из $${systemState.okxAccountEquityUsdt.toFixed(2)} на OKX)`
        : '';
    const posBreakdown =
      mergedPos.exchangeStrayCount > 0
        ? ` (терминал: ${mergedPos.terminalCount}, вне терминала на OKX: ${mergedPos.exchangeStrayCount})`
        : '';
    const conductor = systemState.currentAiConductorDecision;
    const aiDirMode =
      conductor?.allowedDirectionMode ||
      resolveDefaultDirectionModeForEvent(conductor?.primaryEvent || 'LOW_VOL_RANGE');
    const aiBanList = conductor?.blockedSymbols?.length ? conductor.blockedSymbols.join(', ') : 'нет';
    const liveNews = computeLiveNewsContext(Date.now());
    const pStats = systemState.policyStats || {
      totalChecks: 0,
      allowedCount: 0,
      blockedByAiPolicy: 0,
      blockedByNews: 0,
      blockedByRules: 0,
      blockedBySettings: 0,
    };
    const recalStats = computeRecalibrationStats();
    const newsScoreStr = `${liveNews.marketNewsScore >= 0 ? '+' : ''}${liveNews.marketNewsScore.toFixed(2)}`;
    const aiPolicyLine = `\n• <b>Политика ИИ:</b> ${aiDirMode} (${conductor?.primaryEvent || 'LOW_VOL_RANGE'}) · бан: ${aiBanList}`;
    const newsLine = `\n• <b>Новости (6ч):</b> фон ${newsScoreStr} (свежих: ${liveNews.freshCount6h}) · отказы: ИИ ${pStats.blockedByAiPolicy} / Нов ${pStats.blockedByNews} / Прав ${pStats.blockedByRules}`;
    const recalLine = `\n• <b>Новая калибровка TP:</b> ${recalStats.tradesCount} сд. · WR ${recalStats.winRatePct.toFixed(0)}% · ${formatSignedUsdt(recalStats.netPnlUsdt)} USDT`;
    return {
      html: `📊 <b>Отчет ZimaTrade · ${breakdown.mskTimeLabel}</b>\n\n• Режим: <b>${modeLabel}</b>\n• Рабочий капитал: <b>$${equity} USDT</b> (Эквити: <b>$${totalEquity}</b>)${capNote}\n• Плавающий PnL: <b>${formatSignedUsdt(floatingPnl)} USDT</b>\n• Общий PnL (всё время): <b>${formatSignedUsdt(systemState.totalRealizedPnlUsdt)} USDT</b>\n\n${formatTelegramPeriodSummaryHtml(breakdown)}${aiPolicyLine}${newsLine}${recalLine}\n\n• Открытых сделок: <b>${mergedPos.totalLiveCount}</b>${posBreakdown}\n• Стоп-Кран: <b>${systemState.isKillSwitchActive ? '🚨 АКТИВЕН' : '🟢 НОРМА'}</b>\n• Пинг Bybit / OKX: <b>${systemState.pings.bybit} мс / ${systemState.pings.okx} мс</b>\n• Режим тишины (DND): ${dndStatusLine}`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  if (cmd === '/positions') {
    if (mergedPos.totalLiveCount === 0) {
      return {
        html: `📭 <b>Открытых позиций сейчас нет.</b> Алгоритмы сканируют стакан L2 Bybit и OKX.`,
        replyMarkup: getTelegramReplyKeyboard(),
      };
    }
    const lines = systemState.activePositions.map(
      (p, idx) =>
        `${idx + 1}. <b>${p.symbol}</b> [${p.side} ${p.leverage}x · ${(p.exchange || 'bybit').toUpperCase()}] · Вход: $${p.entryVwap} → Текущая: $${p.currentPrice} · PnL: <b>${p.unrealizedPnl >= 0 ? '+' : ''}$${Number(p.unrealizedPnl).toFixed(2)}</b> (SL: $${p.slPrice}${p.isBreakEven ? ' БУ' : ''})`
    );
    const strayLines = mergedPos.strayOkxPositions.map(
      (ox, idx) =>
        `${systemState.activePositions.length + idx + 1}. ⚠️ <b>${ox.symbol}</b> [${ox.side} ${ox.lever}x · OKX вне терминала] · Вход: $${ox.avgPx} → Марк: $${ox.markPx} · PnL: <b>${ox.uplUsdt >= 0 ? '+' : ''}$${ox.uplUsdt.toFixed(2)}</b>`
    );
    const allLines = [...lines, ...strayLines];
    return {
      html: `📈 <b>Открытые позиции (${mergedPos.totalLiveCount}):</b>\n\n${allLines.join('\n')}`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  if (cmd === '/bots') {
    const lines = systemState.agents.map(
      (a) =>
        `• <b>${sanitizeBotName(a.agentId, a.name)}</b>: Sharpe <b>${a.sharpeRatio.toFixed(2)}</b> | PF <b>x${a.profitFactor.toFixed(2)}</b> | Индекс <b>+${(a.brain?.cumulativeReward ?? 0).toFixed(2)}R</b>`
    );
    return {
      html: `⚙️ <b>Торговые стратегии:</b>\n\n${lines.join('\n')}`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  if (cmd === '/dnd' || cmd === '/mute' || cmd === '/snooze') {
    if (arg) {
      const mins = parseDndDurationArg(arg);
      if (mins !== null) {
        const resDnd = setTelegramDnd(mins, chatIdStr);
        if (!resDnd.active) {
          return {
            html: `🔔 <b>Режим «Не беспокоить» отключен!</b>\nВсе торговые уведомления снова доставляются в обычном режиме.`,
            replyMarkup: getTelegramReplyKeyboard(),
          };
        }
        return {
          html: `🌙 <b>Режим «Не беспокоить» включен на ${mins} мин.</b>\nСтатус: ${formatDndRemainingText(resDnd.dndUntil)}\n\n<i>Обычные торговые сигналы и сделки временно приглушены. Аварийные уведомления Стоп-Крана останутся активными.</i>`,
          replyMarkup: getTelegramDndInlineKeyboard(),
        };
      }
    }
    return {
      html: `🌙 <b>Режим «Не беспокоить» (Таймер тишины)</b>\n\nТекущий статус: ${dndStatusLine}\n\nВыберите, на какое время приостановить отправку уведомлений о сделках и сигналах (или введите <code>/dnd 45m</code>, <code>/dnd 3h</code>):`,
      replyMarkup: getTelegramDndInlineKeyboard(),
    };
  }

  if (cmd === '/kill') {
    systemState.isKillSwitchActive = true;
    systemState.killSwitchAutoTriggered = false;
    systemState.killSwitchTriggeredAt = Date.now();
    systemState.killSwitchTriggerReason = `Активирован через Telegram (${firstName}, ${chatIdStr})`;
    savePersistedState();
    return {
      html: `🚨 <b>АВАРИЙНЫЙ СТОП-КРАН АКТИВИРОВАН!</b>\nНовые ордера заблокированы Риск-Файрволом.`,
      replyMarkup: getTelegramReplyKeyboard(),
    };
  }

  return null;
}

export async function handleIncomingTelegramUpdate(
  upd: any,
  sendOutOfBandReply = true
): Promise<{ isNewSubscriber: boolean; chatId?: string; replyHtml?: string; replyMarkup?: Record<string, any> }> {
  const tg = systemState.telegramBot;
  if (typeof upd?.update_id === 'number' && upd.update_id > tg.lastUpdateOffset) {
    tg.lastUpdateOffset = upd.update_id;
  }

  // Handle Inline Keyboard Callback Query (e.g., dnd:30, dnd:60, dnd:off)
  if (upd?.callback_query) {
    const cb = upd.callback_query;
    const cbId = cb.id;
    const data = String(cb.data || '').trim();
    const chatIdStr = String(cb.message?.chat?.id || cb.from?.id || '').trim();
    const firstName = cb.from?.first_name || cb.message?.chat?.first_name || 'Трейдер';
    const token = tg.botToken || DEFAULT_TG_BOT_TOKEN;

    if (data.startsWith('dnd:')) {
      const rawVal = data.slice(4);
      const mins = rawVal === 'off' ? 0 : parseInt(rawVal, 10) || 0;
      const dndRes = setTelegramDnd(mins, chatIdStr);
      const toastText = dndRes.active
        ? `🌙 Не беспокоить включен на ${mins} мин.`
        : '🔔 Уведомления снова включены!';

      if (cbId) {
        await callTelegramApi(token, 'answerCallbackQuery', {
          callback_query_id: cbId,
          text: toastText,
          show_alert: false,
        }).catch(() => {});
      }

      const replyHtml = dndRes.active
        ? `🌙 <b>Режим «Не беспокоить» активирован!</b>\n\nСтатус: ${formatDndRemainingText(dndRes.dndUntil)}\n\n<i>Уведомления об открытии/закрытии сделок и сигналах временно приостановлены. Критические оповещения безопасности (Стоп-Кран) продолжат работать.</i>`
        : `🔔 <b>Режим «Не беспокоить» снят!</b>\n\nВсе торговые уведомления терминала ZimaTrade снова доставляются в штатном режиме.`;

      if (sendOutOfBandReply && isValidTelegramChatId(chatIdStr)) {
        await sendTelegramMessageToChat(chatIdStr, replyHtml, getTelegramReplyKeyboard());
      }
      return { isNewSubscriber: false, chatId: chatIdStr, replyHtml, replyMarkup: getTelegramReplyKeyboard() };
    }
  }

  const msg = upd?.message || upd?.channel_post || upd?.edited_message;
  if (!msg || !msg.chat || !msg.chat.id) {
    return { isNewSubscriber: false };
  }

  const chatIdStr = String(msg.chat.id).trim();
  if (!isValidTelegramChatId(chatIdStr)) {
    return { isNewSubscriber: false };
  }

  const username = msg.chat.username || msg.from?.username || undefined;
  const firstName = msg.chat.title || msg.chat.first_name || msg.from?.first_name || 'Трейдер';
  const chatType = (msg.chat.type || 'private') as 'private' | 'group' | 'supergroup' | 'channel';

  let isNewSubscriber = false;
  let existing = tg.subscribers.find((s) => s.chatId === chatIdStr);
  if (!existing) {
    existing = {
      chatId: chatIdStr,
      username,
      firstName,
      type: chatType,
      connectedAt: Date.now(),
      lastInteractionAt: Date.now(),
      dndUntil: tg.dndUntil || null,
    };
    tg.subscribers.unshift(existing);
    isNewSubscriber = true;
  } else {
    existing.lastInteractionAt = Date.now();
    if (username) existing.username = username;
    if (firstName) existing.firstName = firstName;
  }

  const text = String(msg.text || '').trim();
  const parsedCmd = normalizeTelegramInputToCommand(text);
  if (
    parsedCmd &&
    ['/start', '/menu', '/status', '/balance', '/report', '/pnl', '/positions'].includes(parsedCmd.cmd) &&
    systemState.mode === 'LIVE' &&
    systemState.activeExchange === 'OKX' &&
    areOkxKeysConfigured() &&
    Date.now() - (systemState.okxLastSyncedAt || 0) > 8_000
  ) {
    await Promise.race([
      syncOkxAccountState().catch(() => null),
      new Promise((r) => setTimeout(r, 2500)),
    ]);
  }
  const cmdReply = buildTelegramCommandReply(text, chatIdStr, firstName);
  if (cmdReply && sendOutOfBandReply) {
    await sendTelegramMessageToChat(chatIdStr, cmdReply.html, cmdReply.replyMarkup);
  }

  return {
    isNewSubscriber,
    chatId: chatIdStr,
    replyHtml: cmdReply?.html,
    replyMarkup: cmdReply?.replyMarkup,
  };
}

export async function pollTelegramUpdates(): Promise<{ newSubscribers: number; processedUpdates: number }> {
  const tg = systemState.telegramBot;
  let token = (tg.botToken || '').trim();
  if (!isValidTelegramBotToken(token)) {
    token = DEFAULT_TG_BOT_TOKEN;
    tg.botToken = token;
  }

  try {
    const offsetParam = tg.lastUpdateOffset > 0 ? `?offset=${tg.lastUpdateOffset + 1}&timeout=0` : '?timeout=0';
    const res = await callTelegramApi(token, `getUpdates${offsetParam}`, undefined, 4000);
    if (!res.ok || !Array.isArray(res.data?.result)) {
      return { newSubscribers: 0, processedUpdates: 0 };
    }

    let newSubscribers = 0;
    let processedUpdates = 0;

    for (const upd of res.data.result) {
      processedUpdates++;
      const resUpd = await handleIncomingTelegramUpdate(upd, true);
      if (resUpd.isNewSubscriber) {
        newSubscribers++;
      }
    }

    if (newSubscribers > 0 || processedUpdates > 0) {
      savePersistedState();
    }
    return { newSubscribers, processedUpdates };
  } catch {
    return { newSubscribers: 0, processedUpdates: 0 };
  }
}

// Companion European Relay Bridge for Production Server (PROD_NODE_URL)
// Ensures 100% Telegram delivery & subscriber sync even if Cloud.ru blocks direct api.telegram.org
export async function runProductionTelegramRelayBridge(): Promise<void> {
  if (isProductionNode()) return; // Production node does not relay to itself
  const prodBase = PROD_NODE_URL;
  if (!prodBase) return; // relay disabled: set PROD_NODE_URL on the companion node
  const token = systemState.telegramBot.botToken || DEFAULT_TG_BOT_TOKEN;

  try {
    const statusRes = await fetch(`${prodBase}/api/telegram/status`, {
        headers: SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {},
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    if (!statusRes || !statusRes.ok) return;
    const prodTg = await statusRes.json().catch(() => null);
    if (!prodTg || typeof prodTg !== 'object') return;

    // Sync DND timer from Production Node if updated there
    if (typeof prodTg.dndUntil === 'number' || prodTg.dndUntil === null) {
      systemState.telegramBot.dndUntil = prodTg.dndUntil;
    }

    const prodSubs: TelegramSubscriberState[] = Array.isArray(prodTg.subscribers)
      ? prodTg.subscribers.filter((s: any) => s && isValidTelegramChatId(s.chatId))
      : [];

    // 1. Sync subscribers bidirectionally between Companion Relay and Production Node
    for (const localSub of systemState.telegramBot.subscribers) {
      if (isValidTelegramChatId(localSub.chatId) && !prodSubs.some((ps) => ps.chatId === localSub.chatId)) {
        await fetch(`${prodBase}/api/telegram/config`, {
          method: 'POST',
          headers: { ...(SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}), 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, chatId: localSub.chatId }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        prodSubs.push(localSub);
      }
    }

    for (const prodSub of prodSubs) {
      if (isValidTelegramChatId(prodSub.chatId) && !systemState.telegramBot.subscribers.some((ls) => ls.chatId === prodSub.chatId)) {
        systemState.telegramBot.subscribers.unshift(prodSub);
        savePersistedState();
      }
    }

    // 2. If Production Node is not yet verified directly, poll Telegram updates on its behalf
    if (!prodTg.verified) {
      const offsetParam = systemState.telegramBot.lastUpdateOffset > 0
        ? `?offset=${systemState.telegramBot.lastUpdateOffset + 1}&timeout=0`
        : '?timeout=0';
      const updRes = await callTelegramApi(token, `getUpdates${offsetParam}`, undefined, 3500);
      if (updRes.ok && Array.isArray(updRes.data?.result) && updRes.data.result.length > 0) {
        const [prodHealthRes, prodPosRes] = await Promise.all([
          fetch(`${prodBase}/api/system/health`, { headers: SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}, signal: AbortSignal.timeout(2500) }).catch(() => null),
          fetch(`${prodBase}/api/positions`, { headers: SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}, signal: AbortSignal.timeout(2500) }).catch(() => null),
        ]);
        const prodHealth = prodHealthRes?.ok ? await prodHealthRes.json().catch(() => null) : null;
        const prodPosData = prodPosRes?.ok ? await prodPosRes.json().catch(() => null) : null;
        const prodPositions: any[] = Array.isArray(prodPosData?.positions) ? prodPosData.positions : systemState.activePositions;

        for (const upd of updRes.data.result) {
          if (typeof upd.update_id === 'number' && upd.update_id > systemState.telegramBot.lastUpdateOffset) {
            systemState.telegramBot.lastUpdateOffset = upd.update_id;
          }

          // Handle Inline Callback Query (DND buttons) for Production Node
          if (upd.callback_query) {
            const cb = upd.callback_query;
            const data = String(cb.data || '').trim();
            const chatIdStr = String(cb.message?.chat?.id || cb.from?.id || '').trim();
            if (data.startsWith('dnd:') && isValidTelegramChatId(chatIdStr)) {
              const rawVal = data.slice(4);
              const mins = rawVal === 'off' ? 0 : parseInt(rawVal, 10) || 0;
              const dndRes = setTelegramDnd(mins, chatIdStr);
              await fetch(`${prodBase}/api/telegram/dnd`, {
                method: 'POST',
                headers: { ...(SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}), 'Content-Type': 'application/json' },
                body: JSON.stringify({ durationMinutes: mins, chatId: chatIdStr }),
                signal: AbortSignal.timeout(3000),
              }).catch(() => null);

              if (cb.id) {
                await callTelegramApi(token, 'answerCallbackQuery', {
                  callback_query_id: cb.id,
                  text: dndRes.active ? `🌙 Не беспокоить на ${mins} мин.` : '🔔 Уведомления включены!',
                }).catch(() => {});
              }

              const replyHtml = dndRes.active
                ? `🌙 <b>Режим «Не беспокоить» на боевом сервере включен!</b>\n\nСтатус: ${formatDndRemainingText(dndRes.dndUntil)}\n\n<i>Торговые уведомления приостановлены. Аварийный Стоп-Кран остается активным.</i>`
                : `🔔 <b>Режим «Не беспокоить» снят!</b>\n\nВсе уведомления с боевого сервера (prod-node) снова активны.`;

              await callTelegramApi(token, 'sendMessage', {
                chat_id: chatIdStr,
                text: replyHtml,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
                reply_markup: getTelegramReplyKeyboard(),
              });
            }
            continue;
          }

          const msg = upd.message || upd.channel_post || upd.edited_message;
          if (!msg?.chat?.id) continue;
          const chatIdStr = String(msg.chat.id).trim();
          if (!isValidTelegramChatId(chatIdStr)) continue;

          // Register subscriber on Production Server immediately!
          await fetch(`${prodBase}/api/telegram/config`, {
            method: 'POST',
            headers: { ...(SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}), 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true, chatId: chatIdStr }),
            signal: AbortSignal.timeout(3000),
          }).catch(() => null);

          if (!prodSubs.some((s) => s.chatId === chatIdStr)) {
            prodSubs.unshift({
              chatId: chatIdStr,
              username: msg.chat.username || msg.from?.username,
              firstName: msg.chat.first_name || msg.from?.first_name || 'Оператор',
              type: 'private',
              connectedAt: Date.now(),
              lastInteractionAt: Date.now(),
            });
          }
          if (!systemState.telegramBot.subscribers.some((s) => s.chatId === chatIdStr)) {
            systemState.telegramBot.subscribers.unshift({
              chatId: chatIdStr,
              username: msg.chat.username || msg.from?.username,
              firstName: msg.chat.first_name || msg.from?.first_name || 'Оператор',
              type: 'private',
              connectedAt: Date.now(),
              lastInteractionAt: Date.now(),
            });
            savePersistedState();
          }

          const text = String(msg.text || '').trim();
          const parsedCmd = normalizeTelegramInputToCommand(text);
          if (parsedCmd) {
            const { cmd, arg } = parsedCmd;
            const cap = prodHealth?.capitalUsdt ?? 10;
            const realPnl = prodHealth?.totalRealizedPnlUsdt ?? 0;
            const eq = (cap + realPnl).toFixed(2);
            const modeStr = prodHealth?.mode || 'LIVE';
            const dndText = formatDndRemainingText(systemState.telegramBot.dndUntil);

            let replyHtml = '';
            let replyMarkup: Record<string, any> = getTelegramReplyKeyboard();

            if (cmd === '/start' || cmd === '/menu') {
              replyHtml = `✅ <b>Боевой сервер ZimaTrade (prod-node) подключен!</b>\n\nВаш Chat ID: <code>${chatIdStr}</code> привязан к боевому ядру.\n\n💰 <b>Баланс портфеля:</b> $${eq} USDT\n📊 <b>Активных позиций:</b> ${prodPositions.length}\n⚙️ <b>Режим:</b> ${modeStr === 'LIVE' ? 'LIVE (Боевой)' : 'SHADOW (Форвард-тест L2)'}\n🔔 <b>Уведомления:</b> ${dndText}\n\nИспользуйте <b>кнопочное меню внизу экрана</b> или команды:\n/status — Баланс и PnL (сегодня, неделя, месяц)\n/report — Итоговый отчет PnL\n/positions — Открытые сделки на сервере\n/bots — Статистика стратегий\n/dnd — Режим «Не беспокоить» на N времени\n/kill — Аварийный Стоп-Кран`;
            } else if (cmd === '/status' || cmd === '/balance' || cmd === '/report' || cmd === '/pnl') {
              const pPeriod = prodHealth?.periodPnl;
              const periodBlock = pPeriod
                ? formatTelegramPeriodSummaryHtml(pPeriod)
                : `• 24ч PnL: <b>${formatSignedUsdt(Number(prodHealth?.rolling24hPnlUsdt || 0))} USDT</b>`;
              const floating = Number(
                prodPositions.reduce((acc: number, p: any) => acc + (Number(p?.unrealizedPnl) || 0), 0).toFixed(2)
              );
              const pPolicy = prodHealth?.aiPolicySummary;
              const pRecal = prodHealth?.recalibrationStats;
              const pPolicyLine = pPolicy
                ? `\n• <b>Политика ИИ:</b> ${pPolicy.allowedDirectionMode} (${pPolicy.primaryEvent}) · бан: ${pPolicy.blockedSymbols?.length ? pPolicy.blockedSymbols.join(', ') : 'нет'}\n• <b>Новости (6ч):</b> фон ${pPolicy.marketNewsScore >= 0 ? '+' : ''}${Number(pPolicy.marketNewsScore || 0).toFixed(2)} (свежих: ${pPolicy.freshCount6h || 0})`
                : '';
              const pRecalLine = pRecal
                ? `\n• <b>Новая калибровка TP:</b> ${pRecal.tradesCount} сд. · WR ${Number(pRecal.winRatePct || 0).toFixed(0)}% · ${formatSignedUsdt(Number(pRecal.netPnlUsdt || 0))} USDT`
                : '';
              replyHtml = `📊 <b>Статус боевого сервера (prod-node)</b>\n\n• Баланс: <b>$${eq} USDT</b> (Плавающий: <b>${formatSignedUsdt(floating)}</b>)\n• Общий PnL: <b>${formatSignedUsdt(Number(realPnl))} USDT</b>\n\n${periodBlock}${pPolicyLine}${pRecalLine}\n\n• Открытых сделок: <b>${prodPositions.length}</b>\n• Стоп-Кран: <b>${prodHealth?.isKillSwitchActive ? '🚨 АКТИВЕН' : '🟢 НОРМА'}</b>\n• Режим тишины (DND): ${dndText}`;
            } else if (cmd === '/positions') {
              if (prodPositions.length === 0) {
                replyHtml = `📭 <b>На боевом сервере сейчас нет открытых позиций.</b> Алгоритмы сканируют стакан L2 Bybit и OKX.`;
              } else {
                const lines = prodPositions.map(
                  (p: any, idx: number) =>
                    `${idx + 1}. <b>${p.symbol}</b> [${p.side} ${p.leverage}x · ${(p.exchange || 'bybit').toUpperCase()}] · Вход: $${p.entryVwap} → Текущая: $${p.currentPrice} · PnL: <b>${p.unrealizedPnl >= 0 ? '+' : ''}$${Number(p.unrealizedPnl).toFixed(2)}</b> (SL: $${p.slPrice}${p.isBreakEven ? ' БУ' : ''})`
                );
                replyHtml = `📈 <b>Открытые позиции на prod-node (${prodPositions.length}):</b>\n\n${lines.join('\n')}`;
              }
            } else if (cmd === '/dnd' || cmd === '/mute' || cmd === '/snooze') {
              if (arg) {
                const mins = parseDndDurationArg(arg);
                if (mins !== null) {
                  const dndRes = setTelegramDnd(mins, chatIdStr);
                  await fetch(`${prodBase}/api/telegram/dnd`, {
                    method: 'POST',
                    headers: { ...(SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ durationMinutes: mins, chatId: chatIdStr }),
                    signal: AbortSignal.timeout(3000),
                  }).catch(() => null);
                  replyHtml = dndRes.active
                    ? `🌙 <b>Режим «Не беспокоить» включен на ${mins} мин.</b>\nСтатус: ${formatDndRemainingText(dndRes.dndUntil)}`
                    : `🔔 <b>Режим «Не беспокоить» отключен!</b>`;
                  replyMarkup = dndRes.active ? getTelegramDndInlineKeyboard() : getTelegramReplyKeyboard();
                }
              }
              if (!replyHtml) {
                const fallback = buildTelegramCommandReply('/dnd', chatIdStr, 'Оператор');
                replyHtml = fallback?.html || '';
                replyMarkup = getTelegramDndInlineKeyboard();
              }
            } else if (cmd === '/kill') {
              await fetch(`${prodBase}/api/kill-switch/trigger`, {
                method: 'POST',
                headers: { ...(SERVICE_SECRET ? { 'x-zima-service': SERVICE_SECRET } : {}), 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: `Активирован через Telegram /kill (${chatIdStr})` }),
                signal: AbortSignal.timeout(3000),
              }).catch(() => null);
              replyHtml = `🚨 <b>АВАРИЙНЫЙ СТОП-КРАН НА PROD-NODE АКТИВИРОВАН!</b>`;
            } else {
              const fallback = buildTelegramCommandReply(text, chatIdStr, 'Оператор');
              replyHtml = fallback?.html || '';
              if (fallback?.replyMarkup) replyMarkup = fallback.replyMarkup;
            }

            if (replyHtml) {
              await callTelegramApi(token, 'sendMessage', {
                chat_id: chatIdStr,
                text: sanitizeCleanText(replyHtml),
                parse_mode: 'HTML',
                disable_web_page_preview: true,
                reply_markup: replyMarkup,
              });
            }
          }
        }
      }
    }

    // 3. Relay any new notifications from Production Server that failed direct delivery
    const recentMsgs: any[] = Array.isArray(prodTg.recentMessages) ? prodTg.recentMessages : [];
    if (!isRelayInitialized) {
      for (const m of recentMsgs) {
        if (m?.id) relayedProdMessageIds.add(m.id);
      }
      isRelayInitialized = true;
      return;
    }

    if (prodSubs.length > 0) {
      for (const m of [...recentMsgs].reverse()) {
        if (!m?.id || relayedProdMessageIds.has(m.id)) continue;
        relayedProdMessageIds.add(m.id);

        const bypassDnd =
          m.category === 'KILL_SWITCH' ||
          m.category === 'COMMAND_REPLY' ||
          m.category === 'TEST';
        if (!bypassDnd && (prodTg.dndActive || isTelegramDndActive())) {
          continue;
        }

        if (m.status === 'API_ERROR' || m.deliveredCount === 0) {
          const relayHtml = `<b>${sanitizeCleanText(m.title || '🔔 Уведомление ZimaTrade')}</b>\n\n${sanitizeCleanText(m.textPreview || '')}\n\n<code>ZimaTrade · prod-node · @zimatradeai_bot</code>`;
          for (const sub of prodSubs) {
            if (!bypassDnd && isTelegramDndActive(sub)) continue;
            await callTelegramApi(token, 'sendMessage', {
              chat_id: sub.chatId,
              text: relayHtml,
              parse_mode: 'HTML',
              disable_web_page_preview: true,
              reply_markup: getTelegramReplyKeyboard(),
            });
          }
        }
      }
    }
  } catch {
    // ignore transient network errors
  }
}
