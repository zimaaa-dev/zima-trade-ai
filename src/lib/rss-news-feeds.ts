// Curated free RSS/Atom news feeds (public, keyless, verified reachable with
// Node fetch from the production server — curl-only sources were dropped).
// They live in systemState.channels with sourceType 'RSS' like the two seeded
// feeds, but are scanned by the dedicated 10-minute RSS poller
// (scanActiveRssFeeds in server.ts) instead of the 20-second Telegram loop:
// news feeds change slowly, and polling a dozen feeds every 20 seconds wastes
// bandwidth and gets rate-limited.

export interface RssFeedSpec {
  channelId: number;
  title: string;
  url: string;
  category: string;
  influenceWeight: number;
  trustScore: number;
  winRateShadow: number;
  profitFactor: number;
  maxDrawdownPct: number;
  /** Retired URLs this feed replaced; existing channel rows are updated in place. */
  legacyUrls?: string[];
}

export const RSS_FEED_CATALOG: RssFeedSpec[] = [
  {
    channelId: 1008,
    title: 'The Defiant RSS',
    url: 'https://thedefiant.io/feed',
    category: 'DeFi и криптоиндустрия (RSS)',
    influenceWeight: 0.74,
    trustScore: 86.0,
    winRateShadow: 0.65,
    profitFactor: 1.74,
    maxDrawdownPct: 3.9,
    legacyUrls: ['https://www.coindesk.com/arc/outboundfeeds/rss/'],
  },
  {
    channelId: 1009,
    title: 'Cointelegraph RSS',
    url: 'https://cointelegraph.com/rss',
    category: 'Оперативные новости крипторынка (RSS)',
    influenceWeight: 0.76,
    trustScore: 88.0,
    winRateShadow: 0.66,
    profitFactor: 1.78,
    maxDrawdownPct: 3.8,
  },
  {
    channelId: 1010,
    title: 'The Block RSS',
    url: 'https://www.theblock.co/rss.xml',
    category: 'Институциональный рынок, исследования (RSS)',
    influenceWeight: 0.8,
    trustScore: 91.0,
    winRateShadow: 0.68,
    profitFactor: 1.84,
    maxDrawdownPct: 3.5,
  },
  {
    channelId: 1011,
    title: 'Decrypt RSS',
    url: 'https://decrypt.co/feed',
    category: 'Криптоиндустрия, DeFi, Web3 (RSS)',
    influenceWeight: 0.72,
    trustScore: 84.0,
    winRateShadow: 0.64,
    profitFactor: 1.7,
    maxDrawdownPct: 4.0,
  },
  {
    channelId: 1012,
    title: 'Blockworks RSS',
    url: 'https://blockworks.co/feed',
    category: 'Институциональная аналитика (RSS)',
    influenceWeight: 0.76,
    trustScore: 87.0,
    winRateShadow: 0.66,
    profitFactor: 1.76,
    maxDrawdownPct: 3.8,
  },
  {
    channelId: 1013,
    title: 'SEC Press Releases RSS',
    url: 'https://www.sec.gov/news/pressreleases.rss',
    category: 'Регулирование США (RSS)',
    influenceWeight: 0.86,
    trustScore: 96.0,
    winRateShadow: 0.7,
    profitFactor: 1.9,
    maxDrawdownPct: 3.0,
  },
  {
    channelId: 1014,
    title: 'Federal Reserve Press RSS',
    url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    category: 'Макроэкономика и денежная политика (RSS)',
    influenceWeight: 0.88,
    trustScore: 96.0,
    winRateShadow: 0.7,
    profitFactor: 1.9,
    maxDrawdownPct: 3.0,
  },
  {
    channelId: 1015,
    title: 'Bank of England News RSS',
    url: 'https://www.bankofengland.co.uk/rss/news',
    category: 'Макроэкономика и регулирование Великобритании (RSS)',
    influenceWeight: 0.84,
    trustScore: 94.0,
    winRateShadow: 0.69,
    profitFactor: 1.86,
    maxDrawdownPct: 3.2,
    legacyUrls: ['https://www.cftc.gov/RSS/RSSGP/rssgp.xml'],
  },
  {
    channelId: 1016,
    title: 'DLNews RSS',
    url: 'https://www.dlnews.com/arc/outboundfeeds/rss/',
    category: 'Криптоновости и регулирование ЕС (RSS)',
    influenceWeight: 0.78,
    trustScore: 88.0,
    winRateShadow: 0.67,
    profitFactor: 1.8,
    maxDrawdownPct: 3.5,
    legacyUrls: ['https://ec.europa.eu/commission/presscorner/api/rss?language=en'],
  },
  {
    channelId: 1017,
    title: 'Kraken Blog RSS',
    url: 'https://blog.kraken.com/feed',
    category: 'Аналитика биржи, листинги, индустрия (RSS)',
    influenceWeight: 0.74,
    trustScore: 86.0,
    winRateShadow: 0.65,
    profitFactor: 1.74,
    maxDrawdownPct: 3.9,
  },
  {
    channelId: 1018,
    title: 'Chainalysis Blog RSS',
    url: 'https://blog.chainalysis.com/feed/',
    category: 'Безопасность и расследования (RSS)',
    influenceWeight: 0.72,
    trustScore: 88.0,
    winRateShadow: 0.64,
    profitFactor: 1.7,
    maxDrawdownPct: 4.0,
  },
  {
    channelId: 1019,
    title: 'AMBCrypto RSS',
    url: 'https://ambcrypto.com/feed/',
    category: 'Альткоины, DeFi, индустрия (RSS)',
    influenceWeight: 0.72,
    trustScore: 84.0,
    winRateShadow: 0.64,
    profitFactor: 1.7,
    maxDrawdownPct: 4.0,
    // SlowMist resets Node connections; Bitcoin Magazine answers 403 to this server.
    legacyUrls: ['https://slowmist.medium.com/feed', 'https://bitcoinmagazine.com/feed'],
  },
];

export function buildRssChannel(feed: RssFeedSpec, nowMs: number = Date.now()) {
  return {
    channelId: feed.channelId,
    title: feed.title,
    username: feed.url,
    sourceType: 'RSS',
    category: feed.category,
    influenceWeight: feed.influenceWeight,
    isEnabled: true,
    lastSignalText: `Синхронизация ленты ${feed.title}...`,
    lastParsedAt: nowMs,
    status: 'APPROVED',
    trustScore: feed.trustScore,
    scamEditCount: 0,
    totalSignals: 0,
    winRateShadow: feed.winRateShadow,
    profitFactor: feed.profitFactor,
    maxDrawdownPct: feed.maxDrawdownPct,
    daysInQuarantine: 30,
  };
}

/** True for RSS/Atom or URL-based channels (they go to the RSS poller, not Telegram). */
export function isRssOrFeedChannel(channel: any): boolean {
  const type = String(channel?.sourceType || '').toUpperCase();
  if (type === 'RSS' || type === 'TWITTER') return true;
  return /^https?:\/\//i.test(String(channel?.username || '').trim());
}

export const RSS_FETCH_TIMEOUT_MS = 6_500;
export const RSS_MAX_BYTES = 400_000;

export interface RssCacheEntry {
  etag?: string;
  lastModified?: string;
}

const RSS_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const RSS_ACCEPT = 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9';

/**
 * Conditional-GET bookkeeping per feed URL: feeds are polled every 10 minutes
 * and answer 304 Not Modified when nothing changed, so the body is not
 * downloaded again.
 */
export class RssFetchCache {
  private entries = new Map<string, RssCacheEntry>();

  headers(url: string): Record<string, string> {
    const h: Record<string, string> = { 'User-Agent': RSS_USER_AGENT, Accept: RSS_ACCEPT };
    const e = this.entries.get(url);
    if (e?.etag) h['If-None-Match'] = e.etag;
    if (e?.lastModified) h['If-Modified-Since'] = e.lastModified;
    return h;
  }

  /** Remember the validators of a fresh response; 304 keeps what we already had. */
  record(url: string, res: { status: number; headers: { get(name: string): string | null } }): void {
    if (res.status === 304) return;
    const etag = res.headers.get('etag') || undefined;
    const lastModified = res.headers.get('last-modified') || undefined;
    if (etag || lastModified) this.entries.set(url, { etag, lastModified });
    else this.entries.delete(url);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Skip a feed whose announced Content-Length exceeds the per-feed byte cap. */
export function rssContentTooLarge(contentLengthHeader: string | null): boolean {
  const n = Number(contentLengthHeader);
  return Number.isFinite(n) && n > RSS_MAX_BYTES;
}

export const rssFetchCache = new RssFetchCache();
