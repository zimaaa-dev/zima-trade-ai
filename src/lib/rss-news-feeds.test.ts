import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RSS_FEED_CATALOG,
  RssFetchCache,
  buildRssChannel,
  isRssOrFeedChannel,
  rssContentTooLarge,
} from './rss-news-feeds.ts';

test('rss catalog: unique channel ids and urls, https everywhere, feed channels are well-formed', () => {
  const ids = new Set(RSS_FEED_CATALOG.map((f) => f.channelId));
  const urls = new Set(RSS_FEED_CATALOG.map((f) => f.url.toLowerCase()));
  assert.equal(ids.size, RSS_FEED_CATALOG.length);
  assert.equal(urls.size, RSS_FEED_CATALOG.length);
  for (const f of RSS_FEED_CATALOG) {
    assert.ok(f.url.startsWith('https://'), f.url);
    assert.ok(f.influenceWeight > 0 && f.influenceWeight <= 1, f.title);
    const ch = buildRssChannel(f, 1_760_000_000_000);
    assert.equal(ch.sourceType, 'RSS');
    assert.equal(ch.username, f.url);
    assert.equal(ch.status, 'APPROVED');
    assert.equal(ch.isEnabled, true);
    assert.equal(ch.channelId, f.channelId);
    assert.ok(isRssOrFeedChannel(ch));
  }
});

test('rss channel classifier: only url/rss channels go to the RSS poller', () => {
  assert.equal(isRssOrFeedChannel({ sourceType: 'TELEGRAM', username: '@ne_investor' }), false);
  assert.equal(isRssOrFeedChannel({ sourceType: 'TELEGRAM', username: 'https://t.me/ne_investor' }), true);
  assert.equal(isRssOrFeedChannel({ username: 'https://www.theblock.co/rss.xml' }), true);
  assert.equal(isRssOrFeedChannel({ sourceType: 'RSS', username: 'anything' }), true);
  assert.equal(isRssOrFeedChannel(null), false);
});

test('rss fetch cache: sends validators, keeps them on 304, replaces them on 200', () => {
  const cache = new RssFetchCache();
  const url = 'https://example.com/feed';
  const h0 = cache.headers(url);
  assert.equal(h0['If-None-Match'], undefined);
  assert.equal(h0['If-Modified-Since'], undefined);
  assert.ok(String(h0['User-Agent']).startsWith('Mozilla/5.0'));

  const mk = (status: number, h: Record<string, string>) => ({
    status,
    headers: { get: (name: string) => h[name.toLowerCase()] ?? null },
  });
  cache.record(url, mk(200, { etag: '"v1"', 'last-modified': 'Mon, 01 Dec 2026 00:00:00 GMT' }));
  assert.equal(cache.size, 1);
  const h1 = cache.headers(url);
  assert.equal(h1['If-None-Match'], '"v1"');
  assert.equal(h1['If-Modified-Since'], 'Mon, 01 Dec 2026 00:00:00 GMT');

  // 304 Not Modified: nothing new was downloaded, validators stay.
  cache.record(url, mk(304, {}));
  assert.equal(cache.headers(url)['If-None-Match'], '"v1"');

  // A fresh 200 without validators drops the entry (next poll is unconditional).
  cache.record(url, mk(200, {}));
  assert.equal(cache.size, 0);
  assert.equal(cache.headers(url)['If-None-Match'], undefined);

  // A different feed URL has its own entry and headers.
  cache.record('https://example.com/other', mk(200, { etag: '"x"' }));
  assert.equal(cache.headers(url)['If-None-Match'], undefined);
  assert.equal(cache.headers('https://example.com/other')['If-None-Match'], '"x"');
  cache.clear();
  assert.equal(cache.size, 0);
});

test('rss byte cap: announced size above 400 KB is skipped, missing/odd size is not', () => {
  assert.equal(rssContentTooLarge('400000'), false);
  assert.equal(rssContentTooLarge('400001'), true);
  assert.equal(rssContentTooLarge(null), false);
  assert.equal(rssContentTooLarge(''), false);
  assert.equal(rssContentTooLarge('chunked'), false);
});

test('rss catalog: replaced feeds carry their retired URL so existing channels migrate in place', () => {
  const catalogUrls = new Set(RSS_FEED_CATALOG.map((f) => f.url.toLowerCase()));
  const legacy = RSS_FEED_CATALOG.flatMap((f) => f.legacyUrls || []);
  assert.ok(RSS_FEED_CATALOG.filter((f) => f.legacyUrls?.length).length >= 4);
  for (const u of legacy) {
    assert.ok(!catalogUrls.has(u.toLowerCase()), `retired url still in catalog: ${u}`);
  }
  // Sources that blocked Node fetch from the server must not be active catalog URLs.
  for (const f of RSS_FEED_CATALOG) {
    for (const dead of ['glassnode', 'bitcoinmagazine', 'slowmist', 'coindesk', 'cftc', 'europa.eu']) {
      assert.ok(!f.url.toLowerCase().includes(dead), `blocked source is an active feed: ${f.url}`);
    }
  }
});
