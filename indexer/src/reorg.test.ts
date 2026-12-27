/**
 * Reorg detection and transactional rollback tests against the PostgreSQL
 * indexer schema (#1872, #1958).
 */

import { storeEvents } from './db';
import { MockPgPool } from './mock-pg-pool';
import {
  detectReorg,
  findReorgFrom,
  initReorgTables,
  recordLedgerHash,
  rewindCursor,
  rollbackFrom,
} from './reorg';

async function fresh() {
  const mock = new MockPgPool();
  const pool = mock.asPool();
  await initReorgTables(pool);
  return { mock, pool };
}

async function insertEvent(pool: ReturnType<MockPgPool['asPool']>, id: string, ledger: number) {
  await storeEvents(pool, [
    {
      id,
      contractId: 'CTEST',
      contractType: 'invoice',
      eventType: 'invoice_created',
      topic: ['INVOICE', 'invoice_created'],
      value: {},
      actor: null,
      ledgerSequence: ledger,
      ledgerCloseAt: '2026-01-01T00:00:00Z',
      txHash: 'tx',
      createdAt: '2026-01-01T00:00:00Z',
    },
  ]);
}

describe('PostgreSQL reorg detection and rollback', () => {
  it('a parent that matches the recorded hash is not a reorg', async () => {
    const { pool } = await fresh();
    await recordLedgerHash(pool, { sequence: 10, hash: 'h10', prevHash: 'h9' });
    expect(await detectReorg(pool, { sequence: 11, hash: 'h11', prevHash: 'h10' })).toBe(false);
  });

  it('a parent with a different hash from the one recorded is a reorg', async () => {
    const { pool } = await fresh();
    await recordLedgerHash(pool, { sequence: 10, hash: 'h10', prevHash: 'h9' });
    expect(await detectReorg(pool, { sequence: 11, hash: 'h11', prevHash: 'h10-orphaned' })).toBe(
      true,
    );
  });

  it('no record for the parent means nothing to compare', async () => {
    const { pool } = await fresh();
    expect(await detectReorg(pool, { sequence: 11, hash: 'h11', prevHash: 'anything' })).toBe(false);
  });

  it('rollback removes events from the ledger onward, keeps earlier ones, and logs the reorg', async () => {
    const { mock, pool } = await fresh();
    await insertEvent(pool, 'e8', 8);
    await insertEvent(pool, 'e10', 10);
    await insertEvent(pool, 'e11', 11);
    await recordLedgerHash(pool, { sequence: 9, hash: 'h9', prevHash: 'h8' });
    await recordLedgerHash(pool, { sequence: 10, hash: 'h10', prevHash: 'h9' });

    const removed = await rollbackFrom(pool, 10);

    expect(removed).toBe(2);
    expect([...mock.events.keys()].sort()).toEqual(['e8']);
    expect([...mock.ledgerHashes.keys()].sort((a, b) => a - b)).toEqual([9]);
    expect(mock.reorgLog).toHaveLength(1);
    expect(mock.reorgLog[0]).toMatchObject({ reorg_ledger: 10, events_removed: 2 });
  });

  it('a simulated hash mismatch is detected and rolled back from the previous ledger', async () => {
    const { mock, pool } = await fresh();
    await insertEvent(pool, 'e9', 9);
    await insertEvent(pool, 'e10', 10);
    await recordLedgerHash(pool, { sequence: 9, hash: 'h9', prevHash: 'h8' });
    await recordLedgerHash(pool, { sequence: 10, hash: 'h10-orphaned', prevHash: 'h9' });

    const horizon = {
      ledgers: () => ({
        ledger: (sequence: number) => ({
          call: async () => ({
            hash: `h${sequence}-canonical`,
            prev_hash: sequence === 11 ? 'h10-canonical' : 'h9',
          }),
        }),
      }),
    } as never;

    const from = await findReorgFrom(pool, horizon, [11]);
    expect(from).toBe(10);

    await rollbackFrom(pool, from!);
    expect([...mock.events.keys()]).toEqual(['e9']);
  });

  it('a consistent page records each ledger hash and reports no reorg', async () => {
    const { mock, pool } = await fresh();
    await recordLedgerHash(pool, { sequence: 9, hash: 'h9', prevHash: 'h8' });
    const horizon = {
      ledgers: () => ({
        ledger: (sequence: number) => ({
          call: async () => ({ hash: `h${sequence}`, prev_hash: `h${sequence - 1}` }),
        }),
      }),
    } as never;

    expect(await findReorgFrom(pool, horizon, [10, 11])).toBeNull();
    expect([...mock.ledgerHashes.keys()].sort((a, b) => a - b)).toEqual([9, 10, 11]);
  });

  it('an unverifiable ledger throws rather than storing the page unchecked', async () => {
    const { pool } = await fresh();
    const horizon = {
      ledgers: () => ({
        ledger: () => ({
          call: async () => {
            throw new Error('horizon down');
          },
        }),
      }),
    } as never;
    await expect(findReorgFrom(pool, horizon, [10])).rejects.toThrow(/could not verify ledger 10/);
  });

  it('the rewound cursor resumes at the start of the reorged ledger', () => {
    const cursor = rewindCursor(10);
    expect(cursor).not.toBeNull();
    const firstEffectOfLedger10 = (BigInt(10) << BigInt(32)) + BigInt(1);
    expect(BigInt(cursor!) < firstEffectOfLedger10).toBe(true);
    expect(BigInt(cursor!) >= BigInt(9) << BigInt(32)).toBe(true);
    expect(rewindCursor(0)).toBeNull();
  });
});
