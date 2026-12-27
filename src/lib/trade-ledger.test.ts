import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendLedgerDecision,
  appendLedgerTrade,
  ledgerFilePath,
  noteAcceptedEpisode,
  readLedgerEntries,
  resetAcceptedEpisodes,
} from './trade-ledger';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zima-ledger-'));
}

test('ledger: monthly file name is derived from UTC timestamp', () => {
  const ts = Date.UTC(2026, 11, 25, 22, 30); // 2026-12-25 22:30 UTC
  assert.ok(ledgerFilePath(ts, '/x/ledger').endsWith(path.join('ledger-2026-12.jsonl')));
  const jan = Date.UTC(2027, 0, 1, 0, 0);
  assert.ok(ledgerFilePath(jan, '/x/ledger').endsWith(path.join('ledger-2027-01.jsonl')));
});

test('ledger: decisions and closed trades append as JSONL and read back in order', () => {
  const dir = tmpDir();
  assert.equal(
    appendLedgerDecision(
      {
        id: 'xai-1',
        ts: Date.UTC(2026, 11, 25, 10, 0),
        symbol: 'BTCUSDT',
        side: 'LONG',
        decision: 'REJECT',
        confidence: 0.52,
        reasonRu: 'слабая уверенность',
        confidenceFloor: 0.65,
      },
      dir
    ),
    true
  );
  assert.equal(
    appendLedgerTrade(
      {
        id: 'trd-1',
        closedAt: Date.UTC(2026, 11, 25, 11, 0),
        symbol: 'ETHUSDT',
        side: 'LONG',
        exitReason: 'SL_HIT',
        netPnlUsdt: -6.47,
        leverage: 4,
        botId: 'strat-btc-bounce-hunter',
        aiContext: { confidence: 0.65 },
      },
      dir
    ),
    true
  );
  const entries = readLedgerEntries(dir);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, 'decision');
  assert.equal((entries[0] as any).confidence, 0.52);
  assert.equal(entries[1].kind, 'trade_closed');
  assert.equal((entries[1] as any).netPnlUsdt, -6.47);
  assert.equal((entries[1] as any).aiContext.confidence, 0.65);
});

test('ledger: survives missing directory, malformed lines and writes into separate month files', () => {
  const dir = path.join(tmpDir(), 'nested', 'ledger');
  assert.deepEqual(readLedgerEntries(dir), []);
  appendLedgerDecision(
    { id: 'a', ts: Date.UTC(2026, 10, 30, 23, 0), symbol: 'BTCUSDT', side: 'LONG', decision: 'APPROVE', confidence: 0.8 },
    dir
  );
  appendLedgerDecision(
    { id: 'b', ts: Date.UTC(2026, 11, 1, 0, 5), symbol: 'BTCUSDT', side: 'SHORT', decision: 'REJECT', confidence: 0.4 },
    dir
  );
  // Torn line written by a crash must not break reading.
  fs.appendFileSync(path.join(dir, 'ledger-2026-11.jsonl'), '{"kind":"trade_closed", bad json\n', 'utf-8');
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['ledger-2026-11.jsonl', 'ledger-2026-12.jsonl']);
  const entries = readLedgerEntries(dir);
  assert.deepEqual(entries.map((e) => (e as any).id), ['a', 'b']);

  // An unwritable target (path is a file) fails softly, never throws.
  const fileAsDir = path.join(tmpDir(), 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'x');
  assert.equal(
    appendLedgerDecision(
      { id: 'c', ts: Date.UTC(2026, 11, 2), symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4 },
      fileAsDir
    ),
    false
  );
});

test('accepted episodes: repeats for the same symbol+side inside the window are not counted twice', () => {
  resetAcceptedEpisodes();
  const t0 = 1_760_000_000_000;
  const win = 10 * 60_000;
  assert.equal(noteAcceptedEpisode('BCHUSDT', 'LONG', t0, win), true);
  assert.equal(noteAcceptedEpisode('BCHUSDT', 'LONG', t0 + 60_000, win), false);
  assert.equal(noteAcceptedEpisode('BCHUSDT', 'SHORT', t0 + 60_000, win), true);
  assert.equal(noteAcceptedEpisode('ETHUSDT', 'LONG', t0 + 60_000, win), true);
  // After the window expires the same candidate counts as a new episode.
  assert.equal(noteAcceptedEpisode('BCHUSDT', 'LONG', t0 + win, win), true);
  // Many fresh keys are fine; the most recent one is still deduped.
  for (let i = 0; i < 520; i++) noteAcceptedEpisode('S' + i + 'USDT', 'LONG', t0 + 2 * win, win);
  assert.equal(noteAcceptedEpisode('S519USDT', 'LONG', t0 + 2 * win + 1000, win), false);
});
