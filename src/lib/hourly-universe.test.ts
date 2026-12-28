import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectHourlyUniverseSymbols } from './bot-engine-cycle';

test('hourly universe: top-N by turnover, BTC/ETH benchmarks always kept', () => {
  const candidates = Array.from({ length: 40 }, (_, i) => `SYM${i}USDT`);
  const turnover: Record<string, number> = {};
  candidates.forEach((s, i) => (turnover[s] = i));
  turnover.BTCUSDT = 1;
  turnover.ETHUSDT = 2;
  const pool = [...candidates, 'BTCUSDT', 'ETHUSDT'];
  const picked = selectHourlyUniverseSymbols(pool, (s) => turnover[s] || 0, 25);
  // 25 by turnover (SYM39..SYM15) plus the two benchmarks that were below the cut-off.
  assert.equal(picked.length, 27);
  assert.ok(picked.includes('SYM39USDT') && picked.includes('SYM15USDT'));
  assert.ok(!picked.includes('SYM14USDT'));
  assert.ok(picked.includes('BTCUSDT') && picked.includes('ETHUSDT'));
  for (const s of ['BTCUSDT', 'ETHUSDT', 'SYM39USDT']) assert.equal(picked.filter((x) => x === s).length, 1);
});

test('hourly universe: anchors already in the top-N are not duplicated; small pools pass through', () => {
  assert.deepEqual(selectHourlyUniverseSymbols(['A', 'B'], () => 1, 25), ['A', 'B']);
  const picked = selectHourlyUniverseSymbols(['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], (s) => (s === 'SOLUSDT' ? 9 : 1), 3);
  assert.equal(picked.length, 3);
  assert.deepEqual([...picked].sort(), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
});
