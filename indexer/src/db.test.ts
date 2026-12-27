/**
 * PostgreSQL DB and migration tests for the indexer (`runMigrations`,
 * `storeEvents`, `searchInvoices`, `recomputeSmeRiskSignals`, `getSmeRiskSignals`).
 */

import {
  createPool,
  runMigrations,
  storeEvents,
  recomputeSmeRiskSignals,
  getSmeRiskSignals,
  searchInvoices,
  redactDatabaseUrl,
} from './db';
import { MockPgPool } from './mock-pg-pool';
import { IndexedEvent } from './parser';

const SME_A = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFXYCZTM6WPIXY6OROLET';
const SME_B = 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37';

function createdEvent(
  id: number,
  owner: string,
  amount: number,
  debtor: string,
  ledgerSequence: number,
): IndexedEvent {
  return {
    id: `db-test-evt-${id}`,
    contractId: 'CINVOICETEST',
    contractType: 'invoice',
    eventType: 'created',
    topic: ['INVOICE', 'created'],
    value: [id, owner, String(amount), 'ipfs://meta', 1_700_000_000, debtor],
    actor: owner,
    ledgerSequence,
    ledgerCloseAt: '2026-08-21T00:00:00Z',
    txHash: `db-test-tx-${id}`,
    createdAt: '2026-08-21T00:00:00Z',
  };
}

describe('PostgreSQL indexer database layer', () => {
  it('applies all SQL migrations in indexer/migrations idempotently', async () => {
    const mock = new MockPgPool();
    const first = await runMigrations(mock.asPool());
    expect(first).toEqual([
      '1700000000000_init-schema.js',
      '1700000000001_reorg-tracking.js',
      '1700000000002_sme-risk-signals.js',
      '1700000000003_invoices.js',
      '1700000000004_pool-and-analytics.js',
    ]);

    const second = await runMigrations(mock.asPool());
    expect(second).toEqual([]);
  });

  it('requires DATABASE_URL in createPool and redacts credentials for logging', () => {
    const prev = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      expect(() => createPool()).toThrow(/DATABASE_URL is required/);
    } finally {
      if (prev !== undefined) process.env.DATABASE_URL = prev;
    }

    expect(redactDatabaseUrl('postgres://astera:secret@indexer-postgres:5432/astera_indexer')).toBe(
      'postgres://indexer-postgres:5432/astera_indexer',
    );
  });

  it('stores events, updates invoices, and computes SME risk signals idempotently', async () => {
    const pool = new MockPgPool().asPool();

    await storeEvents(pool, [
      createdEvent(900001, SME_A, 8000, 'db-test-debtor-1', 900001),
      createdEvent(900002, SME_A, 2000, 'db-test-debtor-2', 900002),
      createdEvent(900003, SME_B, 5000, 'db-test-debtor-3', 900003),
      createdEvent(900004, SME_B, 5000, 'db-test-debtor-4', 900004),
    ]);

    const invoices = await searchInvoices(pool, 'db-test-debtor-1');
    expect(invoices).toHaveLength(1);
    expect(invoices[0].id).toBe('900001');
    expect(invoices[0].amount).toBe('8000');

    await recomputeSmeRiskSignals(pool, '2026-08-21T00:00:00Z');

    const rowA = (await getSmeRiskSignals(pool, SME_A))[0];
    expect(rowA).toBeDefined();
    expect(rowA.debtorConcentrationBps).toBe(8000);
    expect(rowA.totalVolume).toBe(10000n);

    const rowB = (await getSmeRiskSignals(pool, SME_B))[0];
    expect(rowB).toBeDefined();
    expect(rowB.debtorConcentrationBps).toBe(5000);

    await recomputeSmeRiskSignals(pool, '2026-08-21T00:05:00Z');
    const rowAAgain = (await getSmeRiskSignals(pool, SME_A))[0];
    expect(rowAAgain.debtorConcentrationBps).toBe(rowA.debtorConcentrationBps);
  });
});
