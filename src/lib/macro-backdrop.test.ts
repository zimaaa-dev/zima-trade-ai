import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMacroBackdrop,
  parseCoinGeckoGlobal,
  parseDefiLlamaTvl,
  parseFearGreed,
  parseMempoolFees,
  parseYahooQuote,
} from './macro-backdrop.ts';

test('macro backdrop: formats available slices and omits missing ones', () => {
  assert.equal(formatMacroBackdrop({}), null);
  const line = formatMacroBackdrop({
    fearGreed: { value: 25.4, label: 'Extreme Fear' },
    dxy: { last: 104.2, changePct: -0.31 },
    vix: { last: 18.4, changePct: 5.1 },
    spx: null,
  });
  assert.equal(line, 'Fear&Greed=25 (Extreme Fear); DXY=104.20 (-0.31% за день); VIX=18.40 (+5.10% за день)');
  // A quote without a change is quoted as a bare level; zero/NaN levels are dropped.
  assert.equal(formatMacroBackdrop({ dxy: { last: 0, changePct: 1 }, vix: { last: 20 } }), 'VIX=20.00');
});

test('macro backdrop: Fear & Greed parser accepts only plausible payloads', () => {
  assert.deepEqual(parseFearGreed({ data: [{ value: '25', value_classification: 'Extreme Fear' }] }), {
    value: 25,
    label: 'Extreme Fear',
  });
  assert.equal(parseFearGreed({ data: [{ value: 'abc' }] }), null);
  assert.equal(parseFearGreed({ data: [{ value: '150' }] }), null);
  assert.equal(parseFearGreed(null), null);
  assert.equal(parseFearGreed({}), null);
});

test('macro backdrop: Yahoo quote parser uses meta price and previous close, then closes', () => {
  const q = parseYahooQuote({
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 5432.1, chartPreviousClose: 5400 },
          indicators: { quote: [{ close: [5300, 5400, null] }] },
        },
      ],
    },
  });
  assert.ok(q);
  assert.equal(q!.last, 5432.1);
  assert.ok(Math.abs(q!.changePct! - 0.5944) < 0.001);
  // No meta price: last non-null close, previous close from the closes array.
  const q2 = parseYahooQuote({
    chart: { result: [{ meta: {}, indicators: { quote: [{ close: [100, 110, null] }] } }] },
  });
  assert.equal(q2!.last, 110);
  assert.equal(q2!.changePct, 10);
  assert.equal(parseYahooQuote({ chart: { result: [] } }), null);
  assert.equal(parseYahooQuote({ chart: { result: [{ meta: {}, indicators: { quote: [{ close: [null] }] } }] } }), null);
  assert.equal(parseYahooQuote('garbage'), null);
});

test('macro backdrop: crypto/DeFi/fee slices are appended after the classic line', () => {
  const line = formatMacroBackdrop({
    fearGreed: { value: 15, label: 'Extreme Fear' },
    crypto: { mcapUsd: 2.15e12, changePct24h: 1.24, btcDominancePct: 54.36 },
    defiTvl: { tvlUsd: 95.4e9, changePct24h: -0.84 },
    btcFees: { fastestFee: 12.4, halfHourFee: 8 },
  });
  assert.equal(
    line,
    'Fear&Greed=15 (Extreme Fear); CryptoMcap=$2.15T (24h +1.2%), BTCdom=54.4%; DeFiTVL=$95.4B (24h -0.8%); BTCfee=12sat/vB'
  );
  // No 24h change available: the level is still quoted; zero fees are dropped.
  assert.equal(
    formatMacroBackdrop({ crypto: { mcapUsd: 900e9, changePct24h: null }, btcFees: { fastestFee: 0 } }),
    'CryptoMcap=$900.0B'
  );
  assert.equal(formatMacroBackdrop({ defiTvl: { tvlUsd: 0 } }), null);
});

test('macro backdrop: CoinGecko global parser keeps only plausible values', () => {
  const c = parseCoinGeckoGlobal({
    data: {
      total_market_cap: { usd: 2.15e12 },
      market_cap_change_percentage_24h_usd: 1.24,
      market_cap_percentage: { btc: 54.36 },
    },
  });
  assert.deepEqual(c, { mcapUsd: 2.15e12, changePct24h: 1.24, btcDominancePct: 54.36 });
  assert.equal(parseCoinGeckoGlobal({ data: { total_market_cap: { usd: 'n/a' }, market_cap_percentage: { btc: 250 } } }), null);
  assert.equal(parseCoinGeckoGlobal(null), null);
  assert.equal(parseCoinGeckoGlobal({}), null);
});

test('macro backdrop: DefiLlama TVL parser takes the last point and the day before it', () => {
  const day = 86_400;
  const base = 1_760_000_000;
  const rows = [
    { date: base - 2 * day, tvl: 100e9 },
    { date: base - day, tvl: 100e9 },
    { date: base, tvl: 110e9 },
  ];
  const d = parseDefiLlamaTvl(rows);
  assert.equal(d!.tvlUsd, 110e9);
  assert.ok(Math.abs(d!.changePct24h! - 10) < 1e-9);
  // Single point: TVL without a change; garbage is refused.
  assert.deepEqual(parseDefiLlamaTvl([{ date: base, tvl: 50e9 }]), { tvlUsd: 50e9, changePct24h: null });
  assert.equal(parseDefiLlamaTvl([]), null);
  assert.equal(parseDefiLlamaTvl('garbage'), null);
  assert.equal(parseDefiLlamaTvl([{ date: 'x', tvl: 1 }]), null);
});

test('macro backdrop: mempool fee parser accepts positive numbers only', () => {
  assert.deepEqual(parseMempoolFees({ fastestFee: 12, halfHourFee: 8 }), { fastestFee: 12, halfHourFee: 8 });
  assert.deepEqual(parseMempoolFees({ fastestFee: 0, halfHourFee: 8 }), { fastestFee: null, halfHourFee: 8 });
  assert.equal(parseMempoolFees({ fastestFee: 'abc', halfHourFee: null }), null);
  assert.equal(parseMempoolFees(null), null);
});
