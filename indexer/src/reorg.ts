/**
 * Ledger-reorg detection and transactional rollback for the PostgreSQL indexer.
 *
 * Keeps a hash chain of recently indexed ledgers (`ledger_hashes`). Before a
 * page of events is stored, each ledger it touches is fetched from Horizon and
 * its `prev_hash` is compared with the hash recorded for its predecessor. A
 * mismatch rolls back orphaned events and hash records inside one Postgres
 * transaction and rewinds the poll cursor so the canonical chain is re-indexed.
 */

import { Pool } from 'pg';
import { Horizon } from '@stellar/stellar-sdk';
import { logger } from './logger';

export interface LedgerMeta {
  sequence: number;
  hash: string;
  prevHash: string;
}

/** Ensures the reorg tables exist. Safe to call on every startup. */
export async function initReorgTables(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ledger_hashes (
      ledger_sequence BIGINT PRIMARY KEY,
      ledger_hash TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      indexed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS reorg_log (
      id SERIAL PRIMARY KEY,
      detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reorg_ledger BIGINT NOT NULL,
      rolled_back_from BIGINT NOT NULL,
      events_removed INTEGER NOT NULL,
      detail TEXT
    );
  `);
}

export async function fetchLedgerMeta(
  horizon: Horizon.Server,
  sequence: number,
): Promise<LedgerMeta | null> {
  try {
    const ledger: any = await horizon.ledgers().ledger(sequence).call();
    return { sequence, hash: ledger.hash, prevHash: ledger.prev_hash };
  } catch (err) {
    logger.warn({ err, sequence }, '[reorg] Failed to fetch ledger metadata');
    return null;
  }
}

/**
 * True if we recorded a hash for the ledger before `meta.sequence` and it is
 * not the parent `meta` points to. With no record for that ledger there is
 * nothing to compare.
 */
export async function detectReorg(pool: Pool, meta: LedgerMeta): Promise<boolean> {
  const result = await pool.query<{ ledger_hash: string }>(
    'SELECT ledger_hash FROM ledger_hashes WHERE ledger_sequence = $1',
    [meta.sequence - 1],
  );
  const row = result.rows[0];
  if (!row) return false;
  return row.ledger_hash !== meta.prevHash;
}

export async function recordLedgerHash(pool: Pool, meta: LedgerMeta): Promise<void> {
  await pool.query(
    `INSERT INTO ledger_hashes (ledger_sequence, ledger_hash, prev_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (ledger_sequence) DO UPDATE SET
       ledger_hash = excluded.ledger_hash,
       prev_hash = excluded.prev_hash,
       indexed_at = now()`,
    [meta.sequence, meta.hash, meta.prevHash],
  );
}

/**
 * Deletes indexed events and hash records from `fromLedger` onward in one
 * Postgres transaction, and logs the rollback in `reorg_log`. Returns the
 * number of events removed.
 */
export async function rollbackFrom(pool: Pool, fromLedger: number): Promise<number> {
  const client = await pool.connect();
  let removed = 0;
  try {
    await client.query('BEGIN');
    const delResult = await client.query(
      'DELETE FROM events WHERE ledger_sequence >= $1',
      [fromLedger],
    );
    removed = delResult.rowCount ?? 0;
    await client.query('DELETE FROM ledger_hashes WHERE ledger_sequence >= $1', [fromLedger]);
    await client.query(
      `INSERT INTO reorg_log (reorg_ledger, rolled_back_from, events_removed, detail)
       VALUES ($1, $2, $3, $4)`,
      [
        fromLedger,
        fromLedger,
        removed,
        `Rolled back ${removed} event(s) from ledger ${fromLedger} onward`,
      ],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  logger.warn({ fromLedger, removed }, '[reorg] Rolled back; re-indexing from this ledger');
  return removed;
}

/**
 * The Horizon paging token that resumes at the start of `ledger`. Effect paging
 * tokens are TOIDs, which put the ledger sequence in the high 32 bits, so
 * `(ledger << 32) - 1` sorts just before every effect of that ledger.
 */
export function rewindCursor(ledger: number): string | null {
  if (!Number.isInteger(ledger) || ledger <= 0) return null;
  return ((BigInt(ledger) << BigInt(32)) - BigInt(1)).toString();
}

/**
 * Checks the ledgers a page touches, in order, before anything from the page is
 * stored. Returns the ledger to roll back from when a reorg is detected, or
 * null when the chain is consistent. Throws when a ledger cannot be fetched.
 */
export async function findReorgFrom(
  pool: Pool,
  horizon: Horizon.Server,
  ledgers: number[],
): Promise<number | null> {
  const ordered = [...new Set(ledgers)].filter((s) => s > 0).sort((a, b) => a - b);
  for (const sequence of ordered) {
    const meta = await fetchLedgerMeta(horizon, sequence);
    if (!meta) throw new Error(`[reorg] could not verify ledger ${sequence}`);
    if (await detectReorg(pool, meta)) return meta.sequence - 1;
    await recordLedgerHash(pool, meta);
  }
  return null;
}
