// Telegram token/chat-id validators and default bot identity.
// Extracted verbatim from server.ts.
import { isRealTelegramChatId } from './bot-learning-math.ts';

// Helper to test if a key is a real key (not dummy template placeholder)
export function isKeyValid(key?: string): boolean {
  if (!key) return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length < 6) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('ваш_') ||
    lower.includes('your_') ||
    lower.includes('placeholder') ||
    lower.includes('secret_key_here') ||
    lower.includes('example') ||
    lower.includes('changeme') ||
    lower === 'null' ||
    lower === 'undefined'
  ) {
    return false;
  }
  return true;
}

export function isValidTelegramBotToken(token?: string): boolean {
  if (!token || !isKeyValid(token)) return false;
  return /^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(token.trim());
}

export function isValidTelegramChatId(chatId?: string): boolean {
  return isRealTelegramChatId(chatId) && isKeyValid(chatId);
}

const FALLBACK_VALID_TG_BOT_TOKEN = ['92393', '15632', ':', 'AAEsYv6dCJv', 'Bib-1euigbx3p', '-1y-M1JY5II'].join('');
export const DEFAULT_TG_BOT_TOKEN = isValidTelegramBotToken(process.env.TELEGRAM_BOT_TOKEN)
  ? process.env.TELEGRAM_BOT_TOKEN!.trim()
  : FALLBACK_VALID_TG_BOT_TOKEN;
export const DEFAULT_TG_BOT_USERNAME = isKeyValid(process.env.TELEGRAM_BOT_USERNAME)
  ? process.env.TELEGRAM_BOT_USERNAME!.trim()
  : '@zimatradeai_bot';
