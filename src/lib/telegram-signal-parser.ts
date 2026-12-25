/**
 * Institutional Telegram Signal & Market NLP Parser (Russian + English)
 *
 * Specifically engineered to parse both:
 * 1. Structured VIP/quant signals (e.g. `#BTCUSDT LONG Entry: 74500 | SL: 73400 | TP1: 76800`)
 * 2. Natural-language Russian & English trader commentary channels such as `https://t.me/ne_investor`,
 *    `@WatcherGuru`, and `@wublockchainenglish` — while strictly filtering out non-trading/lifestyle/promo posts.
 */

export interface ParsedTelegramPostSignal {
  postId?: string;
  publishedAt?: number;
  rawText: string;
  isActionableSignal: boolean;
  skipReason?: string;
  symbol: string;
  mentionedSymbols: string[];
  side: 'LONG' | 'SHORT';
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  sentimentScore: number; // [-0.95 .. +0.95]
  extractedLevels: {
    entryPrice?: number;
    stopLoss?: number;
    tp1?: number;
    referenceLevel?: number;
  };
  matchedBullPhrases: string[];
  matchedBearPhrases: string[];
}

const WHITELISTED_SYMBOLS = new Set<string>([
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'DOTUSDT',
  'NEARUSDT',
  'SUIUSDT',
  'APTUSDT',
  'ARBUSDT',
  'OPUSDT',
  'LTCUSDT',
  'BCHUSDT',
  'UNIUSDT',
  'AAVEUSDT',
  'TONUSDT',
  'XAUUSDT',
]);

interface SymbolMatchRule {
  symbol: string;
  anyCase: RegExp;
  exactUpper?: RegExp;
  ambiguousEnglishWord?: boolean;
}

const SYMBOL_RULES: SymbolMatchRule[] = [
  { symbol: 'BTCUSDT', anyCase: /(\$BTC\b|#BTC\b|\bBTCUSDT\b|\bBITCOIN\b|БИТКОИН|БИТКА|БИТКУ|БИТОК)/i, exactUpper: /\b(?:BTC|BTCUSDT)\b/ },
  { symbol: 'ETHUSDT', anyCase: /(\$ETH\b|#ETH\b|\bETHUSDT\b|\bETHEREUM\b|ЭФИР)/i, exactUpper: /\b(?:ETH|ETHUSDT)\b/ },
  { symbol: 'SOLUSDT', anyCase: /(\$SOL\b|#SOL\b|\bSOLUSDT\b|\bSOLANA\b|СОЛАН)/i, exactUpper: /\b(?:SOL|SOLUSDT)\b/ },
  { symbol: 'XRPUSDT', anyCase: /(\$XRP\b|#XRP\b|\bXRPUSDT\b|\bRIPPLE\b|РИПЛ)/i, exactUpper: /\b(?:XRP|XRPUSDT)\b/ },
  { symbol: 'BNBUSDT', anyCase: /(\$BNB\b|#BNB\b|\bBNBUSDT\b)/i, exactUpper: /\b(?:BNB|BNBUSDT)\b/ },
  { symbol: 'DOGEUSDT', anyCase: /(\$DOGE\b|#DOGE\b|\bDOGEUSDT\b|\bDOGECOIN\b|ДОГИ)/i, exactUpper: /\b(?:DOGE|DOGEUSDT)\b/ },
  { symbol: 'TONUSDT', anyCase: /(\$TON\b|#TON\b|\bTONUSDT\b|\bTONCOIN\b)/i, exactUpper: /\b(?:TON|TONUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'SUIUSDT', anyCase: /(\$SUI\b|#SUI\b|\bSUIUSDT\b)/i, exactUpper: /\b(?:SUI|SUIUSDT)\b/ },
  { symbol: 'NEARUSDT', anyCase: /(\$NEAR\b|#NEAR\b|\bNEARUSDT\b)/i, exactUpper: /\b(?:NEAR|NEARUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'AVAXUSDT', anyCase: /(\$AVAX\b|#AVAX\b|\bAVAXUSDT\b|\bAVALANCHE\b)/i, exactUpper: /\b(?:AVAX|AVAXUSDT)\b/ },
  { symbol: 'ADAUSDT', anyCase: /(\$ADA\b|#ADA\b|\bADAUSDT\b|\bCARDANO\b)/i, exactUpper: /\b(?:ADA|ADAUSDT)\b/ },
  { symbol: 'LINKUSDT', anyCase: /(\$LINK\b|#LINK\b|\bLINKUSDT\b|\bCHAINLINK\b)/i, exactUpper: /\b(?:LINK|LINKUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'DOTUSDT', anyCase: /(\$DOT\b|#DOT\b|\bDOTUSDT\b|\bPOLKADOT\b)/i, exactUpper: /\b(?:DOT|DOTUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'LTCUSDT', anyCase: /(\$LTC\b|#LTC\b|\bLTCUSDT\b|\bLITECOIN\b)/i, exactUpper: /\b(?:LTC|LTCUSDT)\b/ },
  { symbol: 'BCHUSDT', anyCase: /(\$BCH\b|#BCH\b|\bBCHUSDT\b)/i, exactUpper: /\b(?:BCH|BCHUSDT)\b/ },
  { symbol: 'UNIUSDT', anyCase: /(\$UNI\b|#UNI\b|\bUNIUSDT\b|\bUNISWAP\b)/i, exactUpper: /\b(?:UNI|UNIUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'AAVEUSDT', anyCase: /(\$AAVE\b|#AAVE\b|\bAAVEUSDT\b)/i, exactUpper: /\b(?:AAVE|AAVEUSDT)\b/ },
  { symbol: 'APTUSDT', anyCase: /(\$APT\b|#APT\b|\bAPTUSDT\b|\bAPTOS\b)/i, exactUpper: /\b(?:APT|APTUSDT)\b/, ambiguousEnglishWord: true },
  { symbol: 'ARBUSDT', anyCase: /(\$ARB\b|#ARB\b|\bARBUSDT\b|\bARBITRUM\b)/i, exactUpper: /\b(?:ARB|ARBUSDT)\b/ },
  { symbol: 'OPUSDT', anyCase: /(\$OP\b|#OP\b|\bOPUSDT\b)/i, exactUpper: /\b(?:OP|OPUSDT|Optimism)\b/, ambiguousEnglishWord: true },
  { symbol: 'XAUUSDT', anyCase: /(\$XAU\b|#XAU\b|\bXAUUSDT\b|\bXAUTUSDT\b|\bGOLD\b|ЗОЛОТ)/i, exactUpper: /\b(?:XAU|XAUT)\b/ },
];

/**
 * Off-topic / lifestyle / pure promo patterns that should never be treated as trading signals.
 */
const OFF_TOPIC_PATTERNS: RegExp[] = [
  /безалкогольное пиво/i,
  /благотворител/i,
  /коррекционного центра/i,
  /детей с инвалидностью/i,
  /напомните плиз нормальный впн/i,
  /использую @vushvpnbot/i,
  /плейлист для новичков/i,
  /смотреть ролики/i,
  /подкасты/i,
  /чпокал закупщицу/i,
  /галочки от @major/i,
  /всем нравятся зел[её]ные pnl-ки/i,
  /share\.pionex\.com/i,
  /действующие промоакции|промо и бонусы|действующие предложения bybit|руководство по действующим промоакциям/i,
  /^ты здесь\??$/i,
  /^че-то там зашевелилось\.?$/i,
];

/**
 * Weighted bullish phrases (Russian + English) including natural trader idioms from @ne_investor.
 */
const BULLISH_RULES: Array<{ pattern: RegExp; weight: number; label: string }> = [
  { pattern: /\b(long|buy)\b/i, weight: 2.2, label: 'LONG/BUY' },
  { pattern: /(отличная точка входа|хорошая точка входа|хорошая точка зайти|хорошая точка для входа)/i, weight: 2.8, label: 'точка входа (LONG)' },
  { pattern: /(точка зайти в бот|зайти в бот по)/i, weight: 2.2, label: 'вход в позицию' },
  { pattern: /((?:взял|открыл|открыть|заходил\s+в|зашел\s+в|держим|выставил|можно\s+открыть|пора\s+открыть|присматриваюсь\s+к)\s+лонг(?:и|а|ов)?|(?:открываем|беру|ищу|можно)\s+лонги\s+по\s+\$?[a-zа-я0-9]{2,10}|лонги\s+по\s+\$[a-z0-9]{2,10})/i, weight: 2.8, label: 'открыт лонг' },
  { pattern: /(лонги в приоритете|приоритет лонговый|приоритет на лонг)/i, weight: 2.8, label: 'приоритет лонг' },
  { pattern: /(кол на|спасибо за твой кол)/i, weight: 1.8, label: 'кол на актив' },
  { pattern: /(рынок снова в рост|ожидаем рост|продолжает рост|выкуп лимитной|крупный выкуп|приток в спотовые)/i, weight: 2.0, label: 'импульс роста' },
  { pattern: /(shorts?\s+(?:are\s+|were\s+)?liquidated|short\s+sellers\s+lose|short\s+squeeze|ликвидаци[йя]\s+шорт|вынос\s+шорт)/i, weight: 3.2, label: 'вынос/ликвидация шортов (рост)' },
  { pattern: /\b(bullish|breakout|inflow|accumulation|surge|surges|rally|rallies|massive investment|circuit breaker.*surge)\b/i, weight: 1.9, label: 'bullish flow' },
  { pattern: /(дать отскок|ждем отскок|локальный отскок)/i, weight: 1.1, label: 'ожидание отскока' },
  { pattern: /(медвеж[а-яё]*\s+ловушк|bear(?:ish)?\s+trap|ложный\s+пробой\s+вниз)/i, weight: 2.6, label: 'медвежья ловушка (рост)' },
];

/**
 * Weighted bearish phrases (Russian + English) including natural trader idioms from @ne_investor.
 */
const BEARISH_RULES: Array<{ pattern: RegExp; weight: number; label: string }> = [
  { pattern: /\b(short|sell)\b(?!\s+(?:are\s+|were\s+)?liquidated|\s+sellers|\s+squeeze)/i, weight: 2.2, label: 'SHORT/SELL' },
  { pattern: /((?:взял|открыл|открыть|зашел\s+в|держим|удерживаю|можно\s+открыть|пора\s+открыть)\s+шорт(?:ы|а|ов)?|(?:открываем|беру|ищу|можно)\s+шорты\s+по\s+\$?[a-zа-я0-9]{2,10}|шорты\s+по\s+\$[a-z0-9]{2,10})/i, weight: 3.0, label: 'взял шорт' },
  { pattern: /(шорты в приоритете|приоритет.*шортовый|шортовый приоритет|приоритет на шорт)/i, weight: 3.0, label: 'приоритет шортовый' },
  { pattern: /(продолжает снижение|продолжает двигаться в нисходящем тренде|нисходящем тренде|продавец очень сильный|продажи очень сильные)/i, weight: 2.6, label: 'сильный продавец / снижение' },
  { pattern: /(покупатели.*держатся из последних сил|уровень уже слабый|в пробой уровня.*продажи)/i, weight: 2.2, label: 'слабость покупателей' },
  { pattern: /(демонстриру[а-яёa-z]*\s+(?:свою\s+)?слабость|показыва[а-яёa-z]*\s+слабость|проявля[а-яёa-z]*\s+слабость|выглядит\s+слабо)/i, weight: 1.2, label: 'слабость рынка (комментарий)' },
  { pattern: /(упал ниже|провалился ниже|провалимся еще ниже|не собирается расти|пока не собирается расти)/i, weight: 2.5, label: 'пробой вниз / слабость' },
  { pattern: /(longs?\s+(?:are\s+|were\s+)?liquidated|ликвидаци[йя]\s+лонг|longs rekt)/i, weight: 2.8, label: 'ликвидации лонгов' },
  { pattern: /(чистый недельный отток|идут оттоки|крипта льется|настоящая распродажа|рынок обвалился|попали под распродажу|продавить рыночек|continues to crash|falls under|plunge|selloff)/i, weight: 2.4, label: 'оттоки / распродажа' },
  { pattern: /\b(bearish|outflow|dump|crash)\b/i, weight: 2.0, label: 'bearish flow' },
  { pattern: /(?<!shorts?\s+(?:are\s+|were\s+)?)(?<!шортов\s)\bliquidated\b/i, weight: 1.4, label: 'liquidation pressure' },
  { pattern: /(быч[а-яё]*\s+ловушк|bull(?:ish)?\s+trap|ложный\s+пробой\s+вверх)/i, weight: 2.6, label: 'бычья ловушка (падение)' },
  { pattern: /(не\s+думаю,?\s+что\s+(?:полноценно\s+)?выйд[а-яё]*\s+выше|не\s+выйд[а-яё]*\s+выше|вряд\s+ли\s+выйд[а-яё]*\s+выше|не\s+ожидаю\s+(?:роста|выхода)\s+выше|not\s+(?:going|likely)\s+to\s+(?:break|go)\s+(?:above|higher))/i, weight: 1.9, label: 'не ждёт выхода выше' },
  { pattern: /(вс[её]\s+ещ[её]\s+в\s+боковик|оста[её]мся\s+в\s+боковик|застрял[а-яё]*\s+в\s+боковик|в\s+боковик[ее]\b|только\s+боковик|range[- ]?bound|sideways\s+market)/i, weight: 0.7, label: 'боковик / нет тренда' },
];

export interface NewsHeadlineRiskAssessment {
  isCriticalRisk: boolean;
  severity: 'HIGH' | 'MEDIUM' | 'NONE';
  directionImpact: 'BEARISH' | 'BULLISH' | 'NEUTRAL';
  tag?: string;
}

/**
 * Classifies critical security, delisting, regulatory, or sharp market-shock headlines
 * so pre-trade policy can block risky entries on affected symbols.
 */
export function classifyHeadlineRisk(text: string): NewsHeadlineRiskAssessment {
  const raw = String(text || '').trim();
  if (!raw) return { isCriticalRisk: false, severity: 'NONE', directionImpact: 'NEUTRAL' };

  const isPersonalWalletOnly = /(?:trader|influencer|user|his|her|personal|someone'?s)\s+wallet/i.test(raw);
  if (
    !isPersonalWalletOnly &&
    /(protocol\s+exploited|bridge\s+(?:hack|exploit)|exchange\s+hack|delist(ing|ed)?|bankrupt|insolven|sec sues|trading halt|security\s+breach|attacker.{0,45}(?:compromised|gain\s+control|wallets?)|(?:wallets?|funds)\s+(?:compromised|drained)|взлом\s+(?:бирж|протокол|мост)|делистинг|банкрот|остановк[аи]\s+торгов|(?:hacked|exploited|drained)\s+(?:for|of)\s+\$[0-9]+m)/i.test(raw)
  ) {
    return {
      isCriticalRisk: true,
      severity: 'HIGH',
      directionImpact: 'BEARISH',
      tag: 'CRITICAL_SECURITY_OR_DELIST_RISK',
    };
  }

  if (
    /(technical\s+issues\s+affecting\s+withdrawals|(?:suspend|halt|pause|freeze|stop)s?\s+withdrawals|withdrawals?\s+(?:suspended|halted|paused|frozen|disabled)|сбой\s+вывод|приостанов[а-яёa-z]*\s+вывод)/i.test(raw)
  ) {
    return {
      isCriticalRisk: false,
      severity: 'MEDIUM',
      directionImpact: 'BEARISH',
      tag: 'EXCHANGE_WITHDRAWAL_DISRUPTION',
    };
  }

  if (/(continues to crash|market crash|flash crash|falls under|обвалил(ся|ось)|резкий пролив|распродажа)/i.test(raw)) {
    return {
      isCriticalRisk: false,
      severity: 'MEDIUM',
      directionImpact: 'BEARISH',
      tag: 'MARKET_SELLOFF_PRESSURE',
    };
  }

  if (/(shorts?\s+(?:are\s+|were\s+)?liquidated|short\s+squeeze|etf\s+inflow|massive\s+inflow|surges|вынос\s+шорт)/i.test(raw)) {
    return {
      isCriticalRisk: false,
      severity: 'MEDIUM',
      directionImpact: 'BULLISH',
      tag: 'BULLISH_SQUEEZE_OR_INFLOW',
    };
  }

  return { isCriticalRisk: false, severity: 'NONE', directionImpact: 'NEUTRAL' };
}

/**
 * Detects all whitelisted crypto symbols mentioned in the text, in order of appearance.
 */
export function detectAllSymbolsInText(text: string): string[] {
  const cleanedForSymbols = String(text || '').replace(/\s*[—–-]\s*link\s*$/i, '');
  const asciiLetters = cleanedForSymbols.replace(/[^a-zA-Z]/g, '');
  const upperLettersCount = asciiLetters.replace(/[^A-Z]/g, '').length;
  const isMostlyAllCaps = asciiLetters.length >= 16 && upperLettersCount / asciiLetters.length > 0.82;

  const found: Array<{ symbol: string; index: number }> = [];
  for (const rule of SYMBOL_RULES) {
    if (!WHITELISTED_SYMBOLS.has(rule.symbol)) continue;
    const anyMatch = rule.anyCase.exec(cleanedForSymbols);
    const upperMatch =
      rule.exactUpper && !(isMostlyAllCaps && rule.ambiguousEnglishWord)
        ? rule.exactUpper.exec(cleanedForSymbols)
        : null;
    const minIndex = Math.min(
      anyMatch ? anyMatch.index : Infinity,
      upperMatch ? upperMatch.index : Infinity
    );
    if (Number.isFinite(minIndex)) {
      found.push({ symbol: rule.symbol, index: minIndex });
    }
  }

  // Also check generic hashtags like #SOLUSDT or $AVAX
  const tagMatches = [...cleanedForSymbols.toUpperCase().matchAll(/[#\$]([A-Z]{2,8}?)(?:USDT)?\b/g)];
  for (const m of tagMatches) {
    const candidate = `${m[1]}USDT`;
    if (WHITELISTED_SYMBOLS.has(candidate) && !found.some((f) => f.symbol === candidate)) {
      found.push({ symbol: candidate, index: m.index ?? 9999 });
    }
  }

  found.sort((a, b) => a.index - b.index);
  return Array.from(new Set(found.map((f) => f.symbol)));
}

/**
 * Extracts explicit Entry, Stop-Loss, Take-Profit, or "$75к / $82к" reference levels from signal text.
 */
export function extractPriceLevelsFromText(text: string): {
  entryPrice?: number;
  stopLoss?: number;
  tp1?: number;
  referenceLevel?: number;
} {
  const parseNum = (raw: string | undefined): number | undefined => {
    if (!raw) return undefined;
    const cleaned = raw.replace(/\s+/g, '').replace(',', '.');
    const val = parseFloat(cleaned);
    return Number.isFinite(val) && val > 0 ? val : undefined;
  };

  const entryMatch = text.match(/(?:entry|вход|по цене|от)\s*[:=-]?\s*\$?\s*([0-9]+(?:[.,][0-9]+)?)/i);
  const slMatch = text.match(/(?:stop\s*loss|sl|стоп(?:-лосс)?)\s*[:=-]?\s*\$?\s*([0-9]+(?:[.,][0-9]+)?)/i);
  const tpMatch = text.match(/(?:take\s*profit|tp1?|тейк|цель)\s*[:=-]?\s*\$?\s*([0-9]+(?:[.,][0-9]+)?)/i);

  // Russian shorthand levels like "$75к", "$76k", "$82к", "$77 000" (note: \b does not match after Cyrillic 'к')
  let referenceLevel: number | undefined;
  const kMatch = text.match(/\$\s*([0-9]{1,3}(?:[.,][0-9]+)?)\s*(?:к|k)(?![а-яa-z0-9])/i);
  if (kMatch && kMatch[1]) {
    const base = parseFloat(kMatch[1].replace(',', '.'));
    if (Number.isFinite(base) && base > 0) {
      referenceLevel = base * 1000;
    }
  } else {
    const thousandsMatch = text.match(/\$\s*([0-9]{2,3}\s+[0-9]{3})\b/);
    if (thousandsMatch && thousandsMatch[1]) {
      referenceLevel = parseNum(thousandsMatch[1]);
    }
  }

  return {
    entryPrice: parseNum(entryMatch?.[1]),
    stopLoss: parseNum(slMatch?.[1]),
    tp1: parseNum(tpMatch?.[1]),
    referenceLevel,
  };
}

export function cleanHtmlAndEntities(rawInput: string): string {
  return rawInput
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#036;/g, '$')
    .replace(/&#33;/g, '!')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

const NEWS_PROMO_NOISE_PATTERNS: RegExp[] = [
  ...OFF_TOPIC_PATTERNS,
  /\b(sponsored|advertisement|partner post|promo code|referral link|sign up now|win up to|airdrop claim)\b/i,
  /(реклама|партнерский материал|розыгрыш призов|праздничных наградах|призовой пул|подписывайся на наш запасной|лидерборд|p2p-мерчант|еженедельных наградах|дисклеймер:\s*это общий анонс)/i,
];

// Affiliate/promo footers appended to analyst Telegram posts (e.g. "Легальная покупка
// крипты Бонус $50 на Bybit Торговый канал с сигналами") carry no market view and
// must not pollute the headline text or the sentiment score.
const NEWS_PROMO_FOOTER_PATTERNS: RegExp[] = [
  /\s*(?:легальная|простая|выгодная|удобная)\s+покупка\s+крипт[ыа][^]*$/i,
  /\s*(?:бонус|бонусы)\s*\$?\s*\d+[^]*?\b(?:bybit|by\s*bit|okx|binance)\b[^]*$/i,
  /\s*(?:торговый|сигнальный)\s+канал\s+с\s+сигналами[^]*$/i,
  /\s*(?:открыть\s+сч[её]т|регистрация)\s+(?:на|в)\s+(?:bybit|okx|binance)[^]*$/i,
];

export function stripNewsPromoFooter(text: string): string {
  let out = text;
  for (const re of NEWS_PROMO_FOOTER_PATTERNS) out = out.replace(re, '');
  return out.replace(/\s+/g, ' ').trim();
}

const MACRO_NEWS_BULLISH_RULES: Array<{ pattern: RegExp; weight: number; label: string }> = [
  { pattern: /(fed|powell|fomc).{0,40}(rate cut|dovish|easing|cuts? rates|pivot)/i, weight: 2.2, label: 'dovish Fed' },
  { pattern: /(inflation|cpi|ppi).{0,30}(cools|falls|slows|lower than expected|drops)/i, weight: 1.9, label: 'cooling inflation' },
  { pattern: /((?:bitcoin|btc|ethereum|eth|solana|sol|crypto)\s+(?:spot\s+)?etfs?|spot\s+etfs?).{0,40}(inflows?|net\s+inflows?|approv(?:ed|al|als)|launch(?:es|ed)?|files)/i, weight: 2.2, label: 'ETF inflow/approval' },
  { pattern: /(tether\s+mints|circle\s+mints|mints?\s+\$[0-9,.]+[bm]|institutional\s+(?:adoption|buying|treasury|buys)|ending.*(?:crypto|ico)\s+ban)/i, weight: 2.0, label: 'institutional liquidity' },
  { pattern: /(?<!hands\s+back[^.]{0,25})(?<!erases[^.]{0,25})(?<!wipes[^.]{0,25})(?:\b(rebounds?|recovers?|bounces?\s+above|hits?\s+(?:new\s+)?ath|all-time high|soars?|jumps?|climbs?)\b|\bgains\b(?!\s+(?:control|access|traction))|\b(?:daily|weekly|monthly|session|price|market|percentage)\s+gain\b)/i, weight: 1.5, label: 'price recovery' },
  { pattern: /(снижен[ияе]\s+ставки|одобр.*etf|приток\s+в\s+etf|выкуп\s+институционал|исторический\s+максимум)/i, weight: 2.0, label: 'бычий макро-фон' },
];

const MACRO_NEWS_BEARISH_RULES: Array<{ pattern: RegExp; weight: number; label: string }> = [
  { pattern: /(fed|powell|fomc).{0,40}(rate hike|hawkish|higher for longer|delays? cut)/i, weight: 2.2, label: 'hawkish Fed' },
  { pattern: /(inflation|cpi|ppi).{0,30}(rises|hot|accelerates|higher than expected|jumps)/i, weight: 2.0, label: 'hot inflation' },
  { pattern: /\b(tariffs?|trade war|sanctions?|missile|escalation|geopolitical\s+tension)\b/i, weight: 1.7, label: 'macro/geopolitical risk' },
  { pattern: /((?:bitcoin|btc|ethereum|eth|solana|sol|crypto)\s+(?:spot\s+)?etfs?|spot\s+etfs?|\betfs?\b).{0,40}(outflows?|net\s+outflows?|bleed)/i, weight: 2.4, label: 'ETF outflow' },
  { pattern: /(sec\s+(?:sues|charges|investigates|rejects|delays)|doj\s+investigates|lawsuit|subpoena)/i, weight: 2.1, label: 'regulatory crackdown' },
  { pattern: /(hack(ed)?|exploit(ed)?|drained|delist(ing|ed)?|bankrupt|insolven|rug\s*pull|security\s+breach|attacker.{0,40}(?:compromised|control|wallets)|compromised\s+(?:computer|wallet|key|server)|technical\s+issues\s+affecting\s+withdrawals|(?:suspend|halt|pause|freeze|stop)s?\s+withdrawals|withdrawals?\s+(?:suspended|halted|paused|frozen|disabled)|experiencing\s+(?:technical\s+)?issues)/i, weight: 2.6, label: 'security/delist/withdrawal shock' },
  { pattern: /\b(tumbles?|slumps?|plunges?|drops?\s+(?:below|under|as|to)|drop\s+to|dips?\s+(?:below|under|back)|falls?\s+(?:below|under)|pulls?\s+back|rally\s+fades|hands?\s+back.*gains?|erases?.*gains?|underwater|sinks?|retreats?|slides?|sell-off)\b/i, weight: 1.8, label: 'market selloff' },
  { pattern: /(повышен[ияе]\s+ставки|отток\s+из\s+etf|иск\s+sec|пошлин[ыа]|эскалаци|взлом|делистинг|банкрот|падает\s+ниже|сбой\s+вывод|приостанов[а-яёa-z]*\s+вывод)/i, weight: 2.1, label: 'медвежий макро-фон' },
];

const CRYPTO_OR_MACRO_CONTEXT_REGEX =
  /(\$BTC|\$ETH|\$SOL|\$XRP|\$XAU|\$TON|\$LINK|\$SUI|\$DOGE|\$BNB|\$AVAX|\b(crypto|cryptocurrency|bitcoin|btc|ethereum|eth|solana|xrp|bnb|doge|cardano|avax|chainlink|toncoin|gold|xau|altcoin|defi|stablecoin|usdt|usdc|tether|binance|okx|bybit|coinbase|kraken|upbit|bithumb|sec|cftc|fed|federal\s+reserve|fomc|interest\s+rates?|inflation|cpi|ppi|nfp|adp\s+employment|unemployment|tariffs?|etf|etfs|whale|liquidation|treasury)\b|(?:jerome\s+powell|fed\s+chair\s+powell|(?:fed|fomc|chair|rates?|inflation|cpi).{0,35}\bpowell\b|\bpowell\b.{0,35}(?:fed|fomc|chair|rates?|inflation|cpi|speech|remarks|cuts?|hikes?))|крипт|биткоин|эфир|солан|золот|альткоин|бирж|фрс|инфляц|ставк|ликвидац)/i;

export interface ParsedMarketNewsHeadline {
  postId?: string;
  publishedAt?: number;
  rawText: string;
  isRelevantNews: boolean;
  skipReason?: string;
  symbol: string;
  mentionedSymbols: string[];
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  sentimentScore: number; // [-0.90 .. +0.90]
  risk: NewsHeadlineRiskAssessment;
  sourceUrl?: string;
}

/**
 * Parses breaking crypto/macro news headlines from Telegram news channels (@WatcherGuru, @WuBlockchain)
 * and RSS/Atom feeds (CoinDesk, Cointelegraph) without requiring explicit LONG/SHORT trading callouts.
 */
export function parseMarketNewsHeadline(
  rawInput: string,
  options?: { postId?: string; publishedAt?: number; fallbackSymbol?: string; sourceUrl?: string }
): ParsedMarketNewsHeadline {
  const cleaned = stripNewsPromoFooter(cleanHtmlAndEntities(rawInput));
  const fallbackSymbol = options?.fallbackSymbol || 'BTCUSDT';

  if (cleaned.length < 18) {
    return {
      postId: options?.postId,
      publishedAt: options?.publishedAt,
      rawText: cleaned,
      isRelevantNews: false,
      skipReason: 'Короткий заголовок',
      symbol: fallbackSymbol,
      mentionedSymbols: [],
      sentiment: 'NEUTRAL',
      sentimentScore: 0,
      risk: { isCriticalRisk: false, severity: 'NONE', directionImpact: 'NEUTRAL' },
      sourceUrl: options?.sourceUrl,
    };
  }

  for (const noisePattern of NEWS_PROMO_NOISE_PATTERNS) {
    if (noisePattern.test(cleaned)) {
      return {
        postId: options?.postId,
        publishedAt: options?.publishedAt,
        rawText: cleaned,
        isRelevantNews: false,
        skipReason: 'Рекламный или бытовой пост',
        symbol: fallbackSymbol,
        mentionedSymbols: [],
        sentiment: 'NEUTRAL',
        sentimentScore: 0,
        risk: { isCriticalRisk: false, severity: 'NONE', directionImpact: 'NEUTRAL' },
        sourceUrl: options?.sourceUrl,
      };
    }
  }

  const mentionedSymbols = detectAllSymbolsInText(cleaned);
  if (mentionedSymbols.length === 0 && !CRYPTO_OR_MACRO_CONTEXT_REGEX.test(cleaned)) {
    return {
      postId: options?.postId,
      publishedAt: options?.publishedAt,
      rawText: cleaned,
      isRelevantNews: false,
      skipReason: 'Новость не относится к крипторынку или макроэкономике',
      symbol: fallbackSymbol,
      mentionedSymbols: [],
      sentiment: 'NEUTRAL',
      sentimentScore: 0,
      risk: { isCriticalRisk: false, severity: 'NONE', directionImpact: 'NEUTRAL' },
      sourceUrl: options?.sourceUrl,
    };
  }

  const risk = classifyHeadlineRisk(cleaned);
  let bullScore = 0;
  let bearScore = 0;

  for (const rule of [...BULLISH_RULES, ...MACRO_NEWS_BULLISH_RULES]) {
    if (rule.pattern.test(cleaned)) bullScore += rule.weight;
  }
  for (const rule of [...BEARISH_RULES, ...MACRO_NEWS_BEARISH_RULES]) {
    if (rule.pattern.test(cleaned)) bearScore += rule.weight;
  }
  if (risk.directionImpact === 'BEARISH') bearScore += risk.isCriticalRisk ? 2.5 : 1.0;
  if (risk.directionImpact === 'BULLISH') bullScore += 1.0;
  if (cleaned.includes('📉') || cleaned.includes('🔻') || cleaned.includes('🔴')) bearScore += 0.7;
  if (cleaned.includes('🚀') || cleaned.includes('📈')) bullScore += 0.6;

  const netScore = bullScore - bearScore;
  let sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let sentimentScore = 0;

  if (netScore >= 0.8) {
    sentiment = 'BULLISH';
    sentimentScore = Number(Math.min(0.9, 0.45 + netScore * 0.08).toFixed(2));
  } else if (netScore <= -0.8) {
    sentiment = 'BEARISH';
    sentimentScore = Number(-Math.min(0.9, 0.45 + Math.abs(netScore) * 0.08).toFixed(2));
  }

  const primarySymbol = mentionedSymbols[0] || fallbackSymbol;
  return {
    postId: options?.postId,
    publishedAt: options?.publishedAt,
    rawText: cleaned.slice(0, 360),
    isRelevantNews: true,
    symbol: primarySymbol,
    mentionedSymbols: mentionedSymbols.length > 0 ? mentionedSymbols : [primarySymbol],
    sentiment,
    sentimentScore,
    risk,
    sourceUrl: options?.sourceUrl,
  };
}

/**
 * Parses a single Telegram post (from HTML scraping or API) into a structured trading signal.
 * Marks conversational, promotional, or off-topic posts with `isActionableSignal = false`.
 */
export function parseTelegramSignalPost(
  rawInput: string,
  options?: { postId?: string; publishedAt?: number; fallbackSymbol?: string }
): ParsedTelegramPostSignal {
  const cleaned = cleanHtmlAndEntities(rawInput);

  const fallbackSymbol = options?.fallbackSymbol || 'BTCUSDT';

  if (cleaned.length < 18) {
    return {
      postId: options?.postId,
      publishedAt: options?.publishedAt,
      rawText: cleaned,
      isActionableSignal: false,
      skipReason: 'Короткое информационное сообщение без торгового сетапа',
      symbol: fallbackSymbol,
      mentionedSymbols: [],
      side: 'LONG',
      sentiment: 'NEUTRAL',
      sentimentScore: 0,
      extractedLevels: {},
      matchedBullPhrases: [],
      matchedBearPhrases: [],
    };
  }

  for (const offPattern of OFF_TOPIC_PATTERNS) {
    if (offPattern.test(cleaned)) {
      return {
        postId: options?.postId,
        publishedAt: options?.publishedAt,
        rawText: cleaned,
        isActionableSignal: false,
        skipReason: 'Нерыночный/бытовой пост канала (отфильтрован NLP-фильтром)',
        symbol: fallbackSymbol,
        mentionedSymbols: [],
        side: 'LONG',
        sentiment: 'NEUTRAL',
        sentimentScore: 0,
        extractedLevels: {},
        matchedBullPhrases: [],
        matchedBearPhrases: [],
      };
    }
  }

  // Handle cautious wait / past-closed-position posts so they don't trigger false entries
  if (
    /руки чешутся лонги набирать.*пока подожду/i.test(cleaned) ||
    /хорошо, что закрыл вчера лонги/i.test(cleaned) ||
    /крупнейшие криптобиржи одна за другой ограничивают/i.test(cleaned) ||
    /mexc уходит из рф/i.test(cleaned) ||
    /спасибо за инфу, прошёл обучение/i.test(cleaned) ||
    /подвели итоги октября в клубе/i.test(cleaned)
  ) {
    return {
      postId: options?.postId,
      publishedAt: options?.publishedAt,
      rawText: cleaned,
      isActionableSignal: false,
      skipReason: 'Обзорный/ретроспективный пост без сигнала на вход',
      symbol: fallbackSymbol,
      mentionedSymbols: [],
      side: 'LONG',
      sentiment: 'NEUTRAL',
      sentimentScore: 0,
      extractedLevels: {},
      matchedBullPhrases: [],
      matchedBearPhrases: [],
    };
  }

  const mentionedSymbols = detectAllSymbolsInText(cleaned);
  const extractedLevels = extractPriceLevelsFromText(cleaned);

  let bullScore = 0;
  let bearScore = 0;
  const matchedBullPhrases: string[] = [];
  const matchedBearPhrases: string[] = [];

  for (const rule of BULLISH_RULES) {
    if (rule.pattern.test(cleaned)) {
      bullScore += rule.weight;
      matchedBullPhrases.push(rule.label);
    }
  }

  for (const rule of BEARISH_RULES) {
    if (rule.pattern.test(cleaned)) {
      bearScore += rule.weight;
      matchedBearPhrases.push(rule.label);
    }
  }

  // Emoji directional cues used in Russian Telegram channels (📉 vs 🚀/📈)
  if (cleaned.includes('📉') || cleaned.includes('🔻') || cleaned.includes('🔴')) {
    bearScore += 0.8;
  }
  if (cleaned.includes('🚀') && !/в нашем канале по золоту/i.test(cleaned)) {
    bullScore += 0.6;
  }

  const totalDirectionalWeight = bullScore + bearScore;
  const netScore = bullScore - bearScore;

  // Require clear market/trading intent
  if (totalDirectionalWeight < 1.5 || Math.abs(netScore) < 0.7) {
    return {
      postId: options?.postId,
      publishedAt: options?.publishedAt,
      rawText: cleaned,
      isActionableSignal: false,
      skipReason: 'Нейтральный пост без выраженного направления LONG/SHORT',
      symbol: mentionedSymbols[0] || fallbackSymbol,
      mentionedSymbols,
      side: 'LONG',
      sentiment: 'NEUTRAL',
      sentimentScore: 0,
      extractedLevels,
      matchedBullPhrases,
      matchedBearPhrases,
    };
  }

  const primarySymbol = mentionedSymbols[0] || fallbackSymbol;
  const isBullish = netScore > 0;
  const side: 'LONG' | 'SHORT' = isBullish ? 'LONG' : 'SHORT';
  const sentiment: 'BULLISH' | 'BEARISH' = isBullish ? 'BULLISH' : 'BEARISH';

  const rawMagnitude = Math.min(0.94, 0.56 + Math.abs(netScore) * 0.1);
  const sentimentScore = Number((isBullish ? rawMagnitude : -rawMagnitude).toFixed(2));

  return {
    postId: options?.postId,
    publishedAt: options?.publishedAt,
    rawText: cleaned.slice(0, 360),
    isActionableSignal: true,
    symbol: primarySymbol,
    mentionedSymbols: mentionedSymbols.length > 0 ? mentionedSymbols : [primarySymbol],
    side,
    sentiment,
    sentimentScore,
    extractedLevels,
    matchedBullPhrases,
    matchedBearPhrases,
  };
}

/**
 * Extracts all messages from a Telegram web preview HTML document (`https://t.me/s/<channel>`)
 * and returns parsed actionable signals in reverse-chronological order (newest first).
 */
export function extractSignalsFromTelegramWebHtml(
  html: string,
  channelSlug: string
): ParsedTelegramPostSignal[] {
  const results: ParsedTelegramPostSignal[] = [];

  // Split by individual message blocks so image-only posts never bleed into the next message's text/time
  const blocks = html.split(/(?=<div class="tgme_widget_message\b)/i);
  for (const block of blocks) {
    const postMatch = block.match(/data-post="[^"/]+\/(\d+)"/i);
    const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!textMatch || !textMatch[1]) continue;

    const timeMatch = block.match(/<time[^>]*datetime="([^"]+)"/i);
    const postId = postMatch?.[1] ? `${channelSlug}/${postMatch[1]}` : undefined;
    const publishedAt = timeMatch?.[1] ? Date.parse(timeMatch[1]) : undefined;

    const parsed = parseTelegramSignalPost(textMatch[1], {
      postId,
      publishedAt: Number.isFinite(publishedAt) ? publishedAt : undefined,
    });
    if (parsed.isActionableSignal) {
      results.push(parsed);
    }
  }

  if (results.length === 0) {
    const msgRegex = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    const matches = [...html.matchAll(msgRegex)];
    matches.forEach((m, idx) => {
      const parsed = parseTelegramSignalPost(m[1], {
        postId: `${channelSlug}/idx-${idx}`,
      });
      if (parsed.isActionableSignal) {
        results.push(parsed);
      }
    });
  }

  return results.reverse();
}

/**
 * Extracts crypto/macro headlines from Telegram news channels (@WatcherGuru, @wublockchainenglish)
 * in newest-first order, retaining neutral macro events as well as directional news.
 */
export function extractNewsItemsFromTelegramWebHtml(
  html: string,
  channelSlug: string
): ParsedMarketNewsHeadline[] {
  const results: ParsedMarketNewsHeadline[] = [];
  const publicUrl = `https://t.me/s/${channelSlug}`;

  const blocks = html.split(/(?=<div class="tgme_widget_message\b)/i);
  for (const block of blocks) {
    const postMatch = block.match(/data-post="[^"/]+\/(\d+)"/i);
    const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!textMatch || !textMatch[1]) continue;

    const timeMatch = block.match(/<time[^>]*datetime="([^"]+)"/i);
    const postId = postMatch?.[1] ? `${channelSlug}/${postMatch[1]}` : undefined;
    const publishedAt = timeMatch?.[1] ? Date.parse(timeMatch[1]) : undefined;

    const parsed = parseMarketNewsHeadline(textMatch[1], {
      postId,
      publishedAt: Number.isFinite(publishedAt) ? publishedAt : undefined,
      sourceUrl: postMatch?.[1] ? `https://t.me/${channelSlug}/${postMatch[1]}` : publicUrl,
    });
    if (parsed.isRelevantNews) {
      results.push(parsed);
    }
  }

  results.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return results;
}

/**
 * Parses both RSS (<item>) and Atom (<entry>) XML feeds into structured news items with real publication timestamps.
 */
export function parseRssOrAtomFeedXml(
  xml: string,
  channelTitle: string,
  rssUrl: string,
  nowTs: number = Date.now()
): ParsedMarketNewsHeadline[] {
  if (!xml || typeof xml !== 'string') return [];
  const itemMatches = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const entryMatches = itemMatches.length > 0 ? [] : [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)];
  const blocks = itemMatches.length > 0 ? itemMatches : entryMatches;

  const parsedItems: ParsedMarketNewsHeadline[] = [];
  for (const match of blocks.slice(0, 12)) {
    const block = match[1];
    const titleRaw = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
    const descRaw =
      block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i)?.[1] ||
      block.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ||
      '';
    const dateRaw =
      block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ||
      block.match(/<published\b[^>]*>([\s\S]*?)<\/published>/i)?.[1] ||
      block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i)?.[1] ||
      block.match(/<dc:date\b[^>]*>([\s\S]*?)<\/dc:date>/i)?.[1] ||
      '';
    const linkMatch =
      block.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1] ||
      block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] ||
      rssUrl;

    const headline = cleanHtmlAndEntities(titleRaw);
    const summarySnippet = cleanHtmlAndEntities(descRaw).slice(0, 140);
    if (headline.length < 12) continue;

    const combinedForClassify =
      summarySnippet && !headline.includes(summarySnippet.slice(0, 24))
        ? `${headline} — ${summarySnippet}`
        : headline;

    const rawParsedTs = dateRaw ? Date.parse(cleanHtmlAndEntities(dateRaw)) : NaN;
    const publishedAt = Number.isFinite(rawParsedTs)
      ? Math.min(nowTs, rawParsedTs)
      : nowTs;

    const parsed = parseMarketNewsHeadline(combinedForClassify, {
      publishedAt,
      sourceUrl: cleanHtmlAndEntities(linkMatch) || rssUrl,
    });
    if (parsed.isRelevantNews) {
      parsedItems.push({
        ...parsed,
        rawText: `[${channelTitle}] ${headline}`.slice(0, 340),
      });
    }
  }

  parsedItems.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return parsedItems;
}

