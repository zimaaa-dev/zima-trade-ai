import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseKronosForecastResponse,
  formatKronosAdvisory,
  kronosJournalFields,
} from './kronos-forecast.ts';

function sampleRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    symbol: 'BTCUSDT',
    model: 'NeoQuasar/Kronos-base',
    device: 'cpu',
    bars: 300,
    pred_len: 8,
    last_close: 100,
    predicted_close: 101.1667,
    latency_ms: 1200,
    expected_move_pct: 1.1667,
    prob_up_pct: 66.7,
    direction: 'UP',
    sample_moves_pct: [1, 2, 0.5],
    samples: 3,
    ...overrides,
  };
}

test('kronos: parses a valid sidecar response', () => {
  const f = parseKronosForecastResponse(sampleRaw(), 'BTCUSDT', 1700000000000);
  assert.ok(f);
  assert.equal(f!.symbol, 'BTCUSDT');
  assert.equal(f!.model, 'NeoQuasar/Kronos-base');
  assert.equal(f!.expectedMovePct, 1.1667);
  assert.equal(f!.probUpPct, 66.7);
  assert.equal(f!.direction, 'UP');
  assert.equal(f!.predLenBars, 8);
  assert.equal(f!.samples, 3);
  assert.equal(f!.atMs, 1700000000000);
  assert.equal(f!.latencyMs, 1200);
});

test('kronos: symbol matching is case-insensitive and mismatch is rejected', () => {
  assert.ok(parseKronosForecastResponse(sampleRaw(), 'btcusdt'));
  assert.equal(parseKronosForecastResponse(sampleRaw(), 'ETHUSDT'), null);
  assert.equal(parseKronosForecastResponse(sampleRaw({ symbol: '' }), 'BTCUSDT'), null);
});

test('kronos: malformed or out-of-range responses are refused', () => {
  const bad: Array<unknown> = [
    null,
    undefined,
    'ok',
    [],
    sampleRaw({ ok: false }),
    sampleRaw({ ok: 'true' }),
    sampleRaw({ model: '' }),
    sampleRaw({ expected_move_pct: 'abc' }),
    sampleRaw({ expected_move_pct: NaN }),
    sampleRaw({ last_close: 0 }),
    sampleRaw({ last_close: -5 }),
    sampleRaw({ predicted_close: undefined }),
    sampleRaw({ prob_up_pct: -1 }),
    sampleRaw({ prob_up_pct: 101 }),
    sampleRaw({ pred_len: 0 }),
    sampleRaw({ pred_len: 65 }),
    sampleRaw({ samples: 0 }),
    sampleRaw({ samples: 9 }),
    sampleRaw({ bars: 0 }),
  ];
  for (const raw of bad) {
    assert.equal(parseKronosForecastResponse(raw, 'BTCUSDT'), null, JSON.stringify(raw));
  }
});

test('kronos: direction is derived when the sidecar omits it', () => {
  const up = parseKronosForecastResponse(sampleRaw({ direction: undefined, expected_move_pct: 0.4, prob_up_pct: 100 }), 'BTCUSDT');
  assert.equal(up!.direction, 'UP');
  const flat = parseKronosForecastResponse(sampleRaw({ direction: undefined, expected_move_pct: 0.01, prob_up_pct: 100 }), 'BTCUSDT');
  assert.equal(flat!.direction, 'FLAT');
  const down = parseKronosForecastResponse(sampleRaw({ direction: undefined, expected_move_pct: -0.4, prob_up_pct: 0 }), 'BTCUSDT');
  assert.equal(down!.direction, 'DOWN');
});

test('kronos: advisory line for the conductor prompt', () => {
  const f = parseKronosForecastResponse(sampleRaw(), 'BTCUSDT');
  const line = formatKronosAdvisory(f);
  assert.ok(line);
  assert.match(line!, /Kronos/);
  assert.match(line!, /NeoQuasar\/Kronos-base/);
  assert.match(line!, /\+1\.17%/);
  assert.match(line!, /67%/);
  assert.match(line!, /вверх/);
  assert.equal(formatKronosAdvisory(null), null);
  const neg = formatKronosAdvisory(parseKronosForecastResponse(sampleRaw({ expected_move_pct: -0.8, prob_up_pct: 0, direction: 'DOWN' }), 'BTCUSDT'));
  assert.match(neg!, /-0\.80%/);
  assert.match(neg!, /вниз/);
});

test('kronos: journal fields carry numbers only', () => {
  const f = parseKronosForecastResponse(sampleRaw(), 'BTCUSDT');
  assert.deepEqual(kronosJournalFields(f), {
    kronosExpectedMovePct: 1.1667,
    kronosProbUpPct: 66.7,
    kronosDirection: 'UP',
  });
  assert.deepEqual(kronosJournalFields(null), {});
});
