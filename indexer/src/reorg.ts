/**
 * Ledger-reorg detection, for the SQLite indexer.
 *
 * Stellar reorgs are rare but not impossible; without this, an event indexed
 * from an orphaned ledger would sit in the database indefinitely. We keep a hash
 * chain of recently indexed ledgers (`ledger_hashes`). Before a page of events is
 * stored, each ledger it touches is fetched from Horizon and its `prev_hash` is
 * compared with the hash we recorded for the ledger before it. A mismatch means
 * the chain was reorganised under us: events from that previous ledger onward
 * are rolled back, and the poll cursor is rewound so the canonical chain is
 * re-indexed from there (#1958).
 */

import Database from 'better-sqlite3';
import { Horizon } from '@stellar/stellar-sdk';
import { logger } from './logger';

export interface LedgerMeta {
  sequence: number;
  hash: string;
  prevHash: string;
}

/** Creates the reorg tables. Safe to call on every start. */
export function initReorgTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_hashes (
      ledger_sequence INTEGER PRIMARY KEY,
      ledger_hash TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      indexed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reorg_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reorg_ledger INTEGER NOT NULL,
      rolled_back_from INTEGER NOT NULL,
      events_removed INTEGER NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

export async function fetchLedgerMeta(horizon: Horizon.Server, sequence: number): Promise<LedgerMeta | null> {
  try {
    const ledger: any = await horizon.ledgers().ledger(sequence).call();
    return { sequence, hash: ledger.hash, prevHash: ledger.prev_hash };
  } catch (err) {
    logger.warn({ err, sequence }, '[reorg] Failed to fetch ledger metadata');
    return null;
  }
}

/**
 * True if we recorded a hash for the ledger before `meta.sequence` and it is not the
 * parent `meta` points to. With no record for that ledger there is nothing to compare.
 */
export function detectReorg(db: Database.Database, meta: LedgerMeta): boolean {
  const row = db
    .prepare('SELECT ledger_hash FROM ledger_hashes WHERE ledger_sequence = ?')
    .get(meta.sequence - 1) as { ledger_hash: string } | undefined;
  if (!row) return false;
  return row.ledger_hash !== meta.prevHash;
}

export function recordLedgerHash(db: Database.Database, meta: LedgerMeta): void {
  db.prepare(
    `INSERT INTO ledger_hashes (ledger_sequence, ledger_hash, prev_hash)
     VALUES (?, ?, ?)
     ON CONFLICT (ledger_sequence) DO UPDATE SET
       ledger_hash = excluded.ledger_hash,
       prev_hash = excluded.prev_hash,
       indexed_at = datetime('now')`,
  ).run(meta.sequence, meta.hash, meta.prevHash);
}

/**
 * Deletes indexed events and hash records from `fromLedger` onward, in one transaction, and
 * logs the rollback. Returns the number of events removed.
 *
 * Tables derived from events (pool_history, analytics_summary, invoices) are not rewound here;
 * they are rebuilt as the canonical events are indexed again.
 */
export function rollbackFrom(db: Database.Database, fromLedger: number): number {
  const run = db.transaction((from: number) => {
    const removed = db.prepare('DELETE FROM events WHERE ledger_sequence >= ?').run(from).changes;
    db.prepare('DELETE FROM ledger_hashes WHERE ledger_sequence >= ?').run(from);
    db.prepare(
      `INSERT INTO reorg_log (reorg_ledger, rolled_back_from, events_removed, detail)
       VALUES (?, ?, ?, ?)`,
    ).run(from, from, removed, `Rolled back ${removed} event(s) from ledger ${from} onward`);
    return removed;
  });
  const removed = run(fromLedger);
  logger.warn({ fromLedger, removed }, '[reorg] Rolled back; re-indexing from this ledger');
  return removed;
}

/**
 * The Horizon paging token that resumes at the start of `ledger`. Effect paging tokens are
 * TOIDs, which put the ledger sequence in the high 32 bits, so `(ledger << 32) - 1` sorts just
 * before every effect of that ledger.
 */
export function rewindCursor(ledger: number): string | null {
  if (!Number.isInteger(ledger) || ledger <= 0) return null;
  return ((BigInt(ledger) << BigInt(32)) - BigInt(1)).toString();
}

/**
 * Checks the ledgers a page touches, in order, before anything from the page is stored. Returns
 * the ledger to roll back from when a reorg is detected, or null when the chain is consistent.
 * Throws when a ledger cannot be fetched: the page is then retried rather than stored unverified.
 */
export async function findReorgFrom(
  db: Database.Database,
  horizon: Horizon.Server,
  ledgers: number[],
): Promise<number | null> {
  const ordered = [...new Set(ledgers)].filter((s) => s > 0).sort((a, b) => a - b);
  for (const sequence of ordered) {
    const meta = await fetchLedgerMeta(horizon, sequence);
    if (!meta) throw new Error(`[reorg] could not verify ledger ${sequence}`);
    if (detectReorg(db, meta)) return meta.sequence - 1;
    recordLedgerHash(db, meta);
  }
  return null;
}
