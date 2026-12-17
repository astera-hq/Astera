/**
 * Tests for the #1957 indexer endpoints: open secondary-market listings and
 * tranche realized APY. Runs against an in-memory SQLite database.
 *
 *   cd indexer && npx ts-node src/tranche-listings.test.ts
 */
import assert from 'node:assert';
import { initDb, storeEvents, getOpenListingIds, getTrancheRealizedApy } from './db';
import { IndexedEvent } from './parser';

const TOKEN = 'CTOKENTEST';
const DAY_MS = 24 * 60 * 60 * 1000;

let seq = 0;
function evt(
  topic: string,
  eventType: string,
  value: unknown[],
  atMs: number,
): IndexedEvent {
  seq += 1;
  return {
    id: `tl-test-${seq}`,
    contractId: 'CTEST',
    contractType: topic.toLowerCase() as IndexedEvent['contractType'],
    eventType,
    topic: [topic, eventType],
    value,
    actor: null,
    ledgerSequence: seq,
    ledgerCloseAt: new Date(atMs).toISOString(),
    txHash: `tl-test-tx-${seq}`,
    createdAt: new Date(atMs).toISOString(),
  };
}

async function run() {
  console.log('[indexer tranche/listings test] Running tests...');
  const now = Date.parse('2026-08-21T00:00:00Z');

  // ── Open listings ─────────────────────────────────────────────────────────
  {
    const db = initDb(':memory:');
    await storeEvents(db, [
      evt('pool', 'lst_open', [1, 10, 'GSELLER', 100, 500], now - 5 * DAY_MS),
      evt('pool', 'lst_open', [2, 11, 'GSELLER', 100, 500], now - 4 * DAY_MS),
      evt('pool', 'lst_open', [3, 12, 'GSELLER', 100, 500], now - 3 * DAY_MS),
      evt('pool', 'lst_cncl', [2, 11, 'GSELLER'], now - 2 * DAY_MS),
      evt('pool', 'lst_buy', [3, 12, 'GBUYER', 'GSELLER'], now - DAY_MS),
    ]);
    assert.deepStrictEqual(getOpenListingIds(db), [1], 'only listing 1 remains open');
  }

  {
    const db = initDb(':memory:');
    assert.deepStrictEqual(getOpenListingIds(db), [], 'no events means no open listings');
  }

  // ── Tranche realized APY ──────────────────────────────────────────────────
  {
    const db = initDb(':memory:');
    // Invoice 1: senior 1000 deployed, returns 1100 after 30 days.
    // Junior 500 deployed, returns 500 (no profit). Both held 30 days.
    // Invoice 2 is funded but never repaid, so it must not count.
    await storeEvents(db, [
      evt('tranche', 'fund', [1, TOKEN, 1000, 500], now - 60 * DAY_MS),
      evt('tranche', 'repay', [1, TOKEN, 1100, 500], now - 30 * DAY_MS),
      evt('tranche', 'fund', [2, TOKEN, 1000, 0], now - 20 * DAY_MS),
      // A repayment for a different token must be ignored.
      evt('tranche', 'fund', [3, 'COTHER', 1000, 0], now - 60 * DAY_MS),
      evt('tranche', 'repay', [3, 'COTHER', 2000, 0], now - 30 * DAY_MS),
    ]);
    const apy = getTrancheRealizedApy(db, TOKEN, now);
    // Senior: profit 100, capital-days 1000*30 => 100/30000 * 365 * 100 = 1216.67%
    const expectedSenior = (100 / (1000 * 30)) * 365 * 100;
    assert.ok(Math.abs(apy.senior.realizedApyPct - expectedSenior) < 1e-6, `senior apy ${apy.senior.realizedApyPct}`);
    assert.strictEqual(apy.senior.sampleSize, 1);
    assert.strictEqual(apy.junior.realizedApyPct, 0, 'junior returned its principal');
    assert.strictEqual(apy.junior.sampleSize, 1, 'junior deployed 500 on invoice 1');
  }

  {
    const db = initDb(':memory:');
    // A repayment older than 365 days is outside the trailing window.
    await storeEvents(db, [
      evt('tranche', 'fund', [9, TOKEN, 1000, 0], now - 800 * DAY_MS),
      evt('tranche', 'repay', [9, TOKEN, 1100, 0], now - 700 * DAY_MS),
    ]);
    const apy = getTrancheRealizedApy(db, TOKEN, now);
    assert.strictEqual(apy.senior.realizedApyPct, 0, 'stale repayments are excluded');
    assert.strictEqual(apy.senior.sampleSize, 0);
  }

  {
    const db = initDb(':memory:');
    const apy = getTrancheRealizedApy(db, TOKEN, now);
    assert.deepStrictEqual(apy, {
      senior: { realizedApyPct: 0, sampleSize: 0 },
      junior: { realizedApyPct: 0, sampleSize: 0 },
    }, 'empty database reports zero APY');
  }

  console.log('[indexer tranche/listings test] All tests passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
