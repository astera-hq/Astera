/**
 * Reorg detection and rollback against the real events schema (#1958). Runs against an in-memory
 * SQLite database, so it needs no external service:
 *
 *   cd indexer && ts-node src/reorg.test.ts
 */
import assert from 'node:assert';
import { test } from 'node:test';
import { initDb } from './db';
import {
  detectReorg,
  findReorgFrom,
  initReorgTables,
  recordLedgerHash,
  rewindCursor,
  rollbackFrom,
} from './reorg';

function fresh() {
  const db = initDb(':memory:');
  initReorgTables(db);
  return db;
}

function insertEvent(db: ReturnType<typeof fresh>, id: string, ledger: number) {
  db.prepare(
    `INSERT INTO events (id, contract_id, event_type, topic, value, ledger_sequence, ledger_close_at, tx_hash, created_at)
     VALUES (?, 'CTEST', 'invoice_created', 'topic', '{}', ?, '2026-01-01T00:00:00Z', 'tx', '2026-01-01T00:00:00Z')`,
  ).run(id, ledger);
}

test('a parent that matches the recorded hash is not a reorg', () => {
  const db = fresh();
  recordLedgerHash(db, { sequence: 10, hash: 'h10', prevHash: 'h9' });
  assert.equal(detectReorg(db, { sequence: 11, hash: 'h11', prevHash: 'h10' }), false);
});

test('a parent with a different hash from the one recorded is a reorg', () => {
  const db = fresh();
  recordLedgerHash(db, { sequence: 10, hash: 'h10', prevHash: 'h9' });
  // The chain now says ledger 11's parent is a different ledger 10.
  assert.equal(detectReorg(db, { sequence: 11, hash: 'h11', prevHash: 'h10-orphaned' }), true);
});

test('no record for the parent means nothing to compare', () => {
  const db = fresh();
  assert.equal(detectReorg(db, { sequence: 11, hash: 'h11', prevHash: 'anything' }), false);
});

test('rollback removes events from the ledger onward, keeps earlier ones, and logs the reorg', () => {
  const db = fresh();
  insertEvent(db, 'e8', 8);
  insertEvent(db, 'e10', 10);
  insertEvent(db, 'e11', 11);
  recordLedgerHash(db, { sequence: 9, hash: 'h9', prevHash: 'h8' });
  recordLedgerHash(db, { sequence: 10, hash: 'h10', prevHash: 'h9' });

  const removed = rollbackFrom(db, 10);

  assert.equal(removed, 2);
  const kept = db.prepare('SELECT id FROM events ORDER BY id').all() as { id: string }[];
  assert.deepEqual(kept.map((r) => r.id), ['e8']);
  const hashes = db.prepare('SELECT ledger_sequence FROM ledger_hashes ORDER BY ledger_sequence').all() as { ledger_sequence: number }[];
  assert.deepEqual(hashes.map((r) => r.ledger_sequence), [9]);
  const log = db.prepare('SELECT reorg_ledger, events_removed FROM reorg_log').all() as { reorg_ledger: number; events_removed: number }[];
  assert.deepEqual(log, [{ reorg_ledger: 10, events_removed: 2 }]);
});

test('a simulated hash mismatch is detected and rolled back from the previous ledger', async () => {
  const db = fresh();
  insertEvent(db, 'e9', 9);
  insertEvent(db, 'e10', 10);
  recordLedgerHash(db, { sequence: 9, hash: 'h9', prevHash: 'h8' });
  recordLedgerHash(db, { sequence: 10, hash: 'h10-orphaned', prevHash: 'h9' });

  // Horizon now serves a canonical ledger 11 whose parent is a different ledger 10.
  const horizon = {
    ledgers: () => ({
      ledger: (sequence: number) => ({
        call: async () => ({ hash: `h${sequence}-canonical`, prev_hash: sequence === 11 ? 'h10-canonical' : 'h9' }),
      }),
    }),
  } as never;

  const from = await findReorgFrom(db, horizon, [11]);
  assert.equal(from, 10, 'a reorg at ledger 11 rolls back from ledger 10');

  rollbackFrom(db, from!);
  const remaining = db.prepare('SELECT id FROM events').all() as { id: string }[];
  assert.deepEqual(remaining.map((r) => r.id), ['e9'], 'the orphaned ledger 10 event is removed, ledger 9 is kept');
});

test('a consistent page records each ledger hash and reports no reorg', async () => {
  const db = fresh();
  recordLedgerHash(db, { sequence: 9, hash: 'h9', prevHash: 'h8' });
  const horizon = {
    ledgers: () => ({
      ledger: (sequence: number) => ({
        call: async () => ({ hash: `h${sequence}`, prev_hash: `h${sequence - 1}` }),
      }),
    }),
  } as never;

  assert.equal(await findReorgFrom(db, horizon, [10, 11]), null);
  const recorded = db.prepare('SELECT ledger_sequence FROM ledger_hashes ORDER BY ledger_sequence').all() as { ledger_sequence: number }[];
  assert.deepEqual(recorded.map((r) => r.ledger_sequence), [9, 10, 11]);
});

test('an unverifiable ledger throws rather than storing the page unchecked', async () => {
  const db = fresh();
  const horizon = {
    ledgers: () => ({
      ledger: () => ({
        call: async () => {
          throw new Error('horizon down');
        },
      }),
    }),
  } as never;
  await assert.rejects(findReorgFrom(db, horizon, [10]));
});

test('the rewound cursor resumes at the start of the reorged ledger', () => {
  const cursor = rewindCursor(10);
  assert.ok(cursor !== null);
  // Effect paging tokens put the ledger in the high 32 bits: ledger 10's first effect is (10 << 32) + 1.
  const firstEffectOfLedger10 = (BigInt(10) << BigInt(32)) + BigInt(1);
  assert.ok(BigInt(cursor!) < firstEffectOfLedger10, 'resume includes every effect of ledger 10');
  assert.ok(BigInt(cursor!) >= BigInt(9) << BigInt(32), 'and does not rewind past ledger 9');
  assert.equal(rewindCursor(0), null);
});
