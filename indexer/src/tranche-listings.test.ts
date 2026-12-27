/**
 * Tests for open secondary-market listings and tranche realized APY against
 * the PostgreSQL indexer query layer (#1872, #1957).
 */

import { storeEvents, getOpenListingIds, getTrancheRealizedApy } from './db';
import { MockPgPool } from './mock-pg-pool';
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

describe('PostgreSQL tranche APY and open secondary-market listings', () => {
  const now = Date.parse('2026-08-21T00:00:00Z');

  it('replays lst_open, lst_cncl, and lst_buy in ledger order', async () => {
    const pool = new MockPgPool().asPool();
    await storeEvents(pool, [
      evt('pool', 'lst_open', [1, 10, 'GSELLER', 100, 500], now - 5 * DAY_MS),
      evt('pool', 'lst_open', [2, 11, 'GSELLER', 100, 500], now - 4 * DAY_MS),
      evt('pool', 'lst_open', [3, 12, 'GSELLER', 100, 500], now - 3 * DAY_MS),
      evt('pool', 'lst_cncl', [2, 11, 'GSELLER'], now - 2 * DAY_MS),
      evt('pool', 'lst_buy', [3, 12, 'GBUYER', 'GSELLER'], now - DAY_MS),
    ]);
    expect(await getOpenListingIds(pool)).toEqual([1]);

    const emptyPool = new MockPgPool().asPool();
    expect(await getOpenListingIds(emptyPool)).toEqual([]);
  });

  it('computes trailing 365-day realized APY per tranche for a token', async () => {
    const pool = new MockPgPool().asPool();
    await storeEvents(pool, [
      evt('tranche', 'fund', [1, TOKEN, 1000, 500], now - 60 * DAY_MS),
      evt('tranche', 'repay', [1, TOKEN, 1100, 500], now - 30 * DAY_MS),
      evt('tranche', 'fund', [2, TOKEN, 1000, 0], now - 20 * DAY_MS),
      evt('tranche', 'fund', [3, 'COTHER', 1000, 0], now - 60 * DAY_MS),
      evt('tranche', 'repay', [3, 'COTHER', 2000, 0], now - 30 * DAY_MS),
    ]);

    const apy = await getTrancheRealizedApy(pool, TOKEN, now);
    const expectedSenior = (100 / (1000 * 30)) * 365 * 100;
    expect(Math.abs(apy.senior.realizedApyPct - expectedSenior)).toBeLessThan(1e-6);
    expect(apy.senior.sampleSize).toBe(1);
    expect(apy.junior.realizedApyPct).toBe(0);
    expect(apy.junior.sampleSize).toBe(1);
  });

  it('excludes stale repayments older than 365 days and handles empty tables', async () => {
    const stalePool = new MockPgPool().asPool();
    await storeEvents(stalePool, [
      evt('tranche', 'fund', [9, TOKEN, 1000, 0], now - 800 * DAY_MS),
      evt('tranche', 'repay', [9, TOKEN, 1100, 0], now - 700 * DAY_MS),
    ]);
    const staleApy = await getTrancheRealizedApy(stalePool, TOKEN, now);
    expect(staleApy.senior.realizedApyPct).toBe(0);
    expect(staleApy.senior.sampleSize).toBe(0);

    const emptyPool = new MockPgPool().asPool();
    expect(await getTrancheRealizedApy(emptyPool, TOKEN, now)).toEqual({
      senior: { realizedApyPct: 0, sampleSize: 0 },
      junior: { realizedApyPct: 0, sampleSize: 0 },
    });
  });
});
