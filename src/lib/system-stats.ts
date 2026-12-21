// Derived system statistics computed from live runtime state:
// recalibration window stats and the fresh news context (last 6h).
// Extracted verbatim from server.ts.
import { systemState } from './runtime-state.ts';
import {
  parseTelegramSignalPost,
  parseMarketNewsHeadline,
  detectAllSymbolsInText,
  classifyHeadlineRisk,
} from './telegram-signal-parser.ts';
import type { MarketNewsSummaryItem } from './ai-strategy-conductor.ts';
import { INSTITUTIONAL_WHITELIST_SET } from './symbol-whitelist.ts';
import type { RecalibrationStats } from '../types.ts';

export function computeRecalibrationStats(): RecalibrationStats {
  const cutoffTs = systemState.recalibrationCutoffTs || Date.UTC(2026, 10, 24, 13, 30, 0);
  const postTrades = (systemState.closedTrades || []).filter(
    (t: any) => (Number(t?.closedAt) || 0) >= cutoffTs
  );
  const tradesCount = postTrades.length;
  const wins = postTrades.filter((t: any) => (Number(t?.netPnlUsdt) || 0) >= 0).length;
  const losses = tradesCount - wins;
  const winRatePct = tradesCount > 0 ? Number(((wins / tradesCount) * 100).toFixed(1)) : 0;
  const netPnlUsdt = Number(
    postTrades.reduce((acc: number, t: any) => acc + (Number(t?.netPnlUsdt) || 0), 0).toFixed(2)
  );
  const sinceLabel =
    new Date(cutoffTs).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }) + ' МСК';

  return {
    cutoffTs,
    sinceLabel,
    tradesCount,
    wins,
    losses,
    winRatePct,
    netPnlUsdt,
  };
}

export function computeLiveNewsContext(nowTs = Date.now()): {
  marketNewsScore: number;
  freshCount6h: number;
  criticalRiskSymbols: string[];
  bySymbol: Record<string, { score: number; hasCriticalRisk: boolean; criticalTag?: string }>;
  summaryItems: MarketNewsSummaryItem[];
  strongestItems: Array<{
    symbol: string;
    sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    sentimentScore: number;
    strength: number;
    headline: string;
    sourceHandle: string;
    ageMinutes: number;
  }>;
} {
  const maxAgeMs = 6 * 3600 * 1000;
  const allFresh6h = (systemState.parsedNewsFeed || []).filter(
    (item: any) => nowTs - (Number(item?.timestamp) || 0) <= maxAgeMs
  );
  const freshTg6h = allFresh6h
    .filter((item: any) => item?.dataSource === 'LIVE_TELEGRAM_WEB')
    .slice(0, 48);
  const freshTgKeys = new Set(freshTg6h.map((i: any) => i?.id || i?.rawText));
  const freshOther6h = allFresh6h
    .filter((item: any) => !freshTgKeys.has(item?.id || item?.rawText))
    .slice(0, Math.max(0, 96 - freshTg6h.length));
  const freshItems = [...freshTg6h, ...freshOther6h].sort(
    (a: any, b: any) => (Number(b?.timestamp) || 0) - (Number(a?.timestamp) || 0)
  );

  let marketScoreSum = 0;
  let marketWeightSum = 0;
  const symbolAgg: Record<string, { sum: number; wSum: number; hasCriticalRisk: boolean; criticalTag?: string }> = {};
  const summaryItems: MarketNewsSummaryItem[] = [];
  const strongestAll: Array<{
    symbol: string;
    sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    sentimentScore: number;
    strength: number;
    headline: string;
    sourceHandle: string;
    ageMinutes: number;
  }> = [];

  for (const item of freshItems) {
    const rawText = String(item?.rawText || '');
    const storedSym = String(item?.symbol || 'BTCUSDT').toUpperCase();
    const explicitlyMentioned = detectAllSymbolsInText(rawText);
    const ageHours = Math.max(0, (nowTs - (Number(item?.timestamp) || nowTs)) / 3600000);
    const freshness = Math.max(0.25, 1 - ageHours / 6);
    const risk = classifyHeadlineRisk(rawText);

    // Re-score headline with latest rules; never fall back to stale sentimentScore if re-parsed neutral/irrelevant
    const reparsedSig =
      !item?.isNewsOnly && !isNewsOnlySource(item)
        ? parseTelegramSignalPost(rawText, { fallbackSymbol: 'BTCUSDT' })
        : null;
    const reparsedNews = reparsedSig?.isActionableSignal
      ? null
      : parseMarketNewsHeadline(rawText, { fallbackSymbol: 'BTCUSDT' });

    const storedScore = Number(item?.sentimentScore) || 0;
    // Rescue strong stored signals: a reparse that now looks irrelevant must not
    // silently drop a strong item (|storedScore| >= 0.5) from the whole context.
    if (
      reparsedNews &&
      !reparsedNews.isRelevantNews &&
      !reparsedSig?.isActionableSignal &&
      Math.abs(storedScore) < 0.5
    ) {
      continue;
    }

    const symCandidate = reparsedSig?.isActionableSignal
      ? reparsedSig.symbol
      : reparsedNews?.isRelevantNews
      ? reparsedNews.symbol
      : storedSym;
    const sym = INSTITUTIONAL_WHITELIST_SET.has(symCandidate) ? symCandidate : 'BTCUSDT';

    const score =
      reparsedSig?.isActionableSignal && reparsedSig.sentiment !== 'NEUTRAL'
        ? reparsedSig.sentimentScore
        : reparsedNews && reparsedNews.isRelevantNews
        ? reparsedNews.sentimentScore
        : Math.abs(storedScore) >= 0.5
        ? storedScore
        : 0;
    const sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
      score > 0.15 ? 'BULLISH' : score < -0.15 ? 'BEARISH' : 'NEUTRAL';

    const weight = Math.max(0.35, Number(item?.impactWeight) || 0.75) * freshness;
    marketScoreSum += score * weight;
    marketWeightSum += weight;
    strongestAll.push({
      symbol: sym,
      sentiment,
      sentimentScore: score,
      strength: Number((Math.abs(score) * weight + (risk.isCriticalRisk ? 0.5 : 0)).toFixed(3)),
      headline: rawText.replace(/^\[[^\]]+\]\s*/, '').slice(0, 180),
      sourceHandle: String(item?.sourceHandle || ''),
      ageMinutes: Math.max(0, Math.round((nowTs - (Number(item?.timestamp) || nowTs)) / 60000)),
    });

    if (!symbolAgg[sym]) {
      symbolAgg[sym] = { sum: 0, wSum: 0, hasCriticalRisk: false };
    }
    symbolAgg[sym].sum += score * weight;
    symbolAgg[sym].wSum += weight;
    if (risk.isCriticalRisk && explicitlyMentioned.includes(sym)) {
      symbolAgg[sym].hasCriticalRisk = true;
      symbolAgg[sym].criticalTag = risk.tag;
    }

    if (summaryItems.length < 10) {
      const handleStr = String(item?.sourceHandle || '');
      const cleanSource =
        handleStr.startsWith('http') || !handleStr
          ? String(item?.sourceTitle || 'RSS Feed').replace(/\s+News\s+RSS/i, ' RSS')
          : handleStr;
      const cleanHeadline = rawText.replace(/^\[[^\]]+\]\s*/, '').slice(0, 130);
      summaryItems.push({
        source: cleanSource,
        symbol: sym,
        sentiment,
        headline: cleanHeadline,
      });
    }
  }

  const bySymbol: Record<string, { score: number; hasCriticalRisk: boolean; criticalTag?: string }> = {};
  const criticalRiskSymbols: string[] = [];
  for (const [sym, agg] of Object.entries(symbolAgg)) {
    bySymbol[sym] = {
      score: agg.wSum > 0 ? Number((agg.sum / agg.wSum).toFixed(2)) : 0,
      hasCriticalRisk: agg.hasCriticalRisk,
      criticalTag: agg.criticalTag,
    };
    if (agg.hasCriticalRisk) {
      criticalRiskSymbols.push(sym);
    }
  }

  const marketNewsScore =
    marketWeightSum > 0 ? Number((marketScoreSum / marketWeightSum).toFixed(2)) : 0;

  return {
    marketNewsScore,
    freshCount6h: freshItems.length,
    criticalRiskSymbols,
    bySymbol,
    summaryItems,
    strongestItems: [...strongestAll].sort((a, b) => b.strength - a.strength).slice(0, 12),
  };
}

export const NEWS_ONLY_HANDLES_LOWER = new Set([
  '@watcherguru',
  '@wublockchain',
  '@wublockchainenglish',
  '@cointelegraph',
  '@unfolded',
  '@whale_alert_io',
  'announcements.bybit.com',
]);

export function isNewsOnlySource(source?: {
  username?: string;
  sourceHandle?: string;
  sourceType?: string;
  dataSource?: string;
}): boolean {
  const sType = String(source?.sourceType || '').toUpperCase();
  if (sType === 'RSS' || sType === 'TWITTER' || sType === 'EXCHANGE_ANN') return true;
  if (source?.dataSource === 'LIVE_RSS_FEED' || source?.dataSource === 'LIVE_BYBIT_API') return true;
  const handle = String(source?.username || source?.sourceHandle || '').trim().toLowerCase();
  if (!handle) return false;
  if (handle.startsWith('http://') || handle.startsWith('https://')) return true;
  return NEWS_ONLY_HANDLES_LOWER.has(handle);
}
