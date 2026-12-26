import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMacroBackdrop, parseFearGreed, parseYahooQuote } from './macro-backdrop.ts';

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
