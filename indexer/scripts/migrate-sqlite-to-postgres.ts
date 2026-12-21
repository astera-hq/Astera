#!/usr/bin/env ts-node
/**
 * One-time migration of an existing SQLite indexer database into Postgres.
 *
 * Usage:
 *   DATABASE_URL=postgres://... npx ts-node scripts/migrate-sqlite-to-postgres.ts --sqlite ./indexer.db
 *
 * Run `npm run migrate:up` against DATABASE_URL first so the target schema
 * exists. This script only copies rows — it does not touch the SQLite file.
 */

import Database from "better-sqlite3";
import { Pool } from "pg";
import { runMigrations, storeEvents } from "../src/db";
import { IndexedEvent } from "../src/parser";

const BATCH_SIZE = 1000;

function parseArgs(argv: string[]): { sqlitePath: string } {
  const idx = argv.indexOf("--sqlite");
  const sqlitePath = idx !== -1 ? argv[idx + 1] : "./indexer.db";
  if (!sqlitePath) {
    throw new Error("--sqlite <path> is required");
  }
  return { sqlitePath };
}

function rowToIndexedEvent(row: any): IndexedEvent {
  return {
    id: row.id,
    contractId: row.contract_id,
    contractType: (row.contract_type || "unknown") as IndexedEvent["contractType"],
    eventType: row.event_type,
    topic: JSON.parse(row.topic),
    value: row.value ? JSON.parse(row.value) : null,
    actor: row.actor_address ?? null,
    ledgerSequence: row.ledger_sequence,
    ledgerCloseAt: row.ledger_close_at,
    txHash: row.tx_hash,
    createdAt: row.created_at,
  };
}

async function main() {
  const { sqlitePath } = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required (target Postgres connection string)");
  }

  console.log(`[migrate] Applying Postgres migrations against ${databaseUrl}`);
  await runMigrations(databaseUrl);

  const sqlite = new Database(sqlitePath, { readonly: true });
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    const total = (
      sqlite.prepare("SELECT COUNT(*) as c FROM events").get() as { c: number }
    ).c;
    console.log(`[migrate] Copying ${total} events from ${sqlitePath}`);

    let copied = 0;
    let lastId = "";
    // Deterministic keyset pagination over the SQLite source (id is a
    // primary key derived from Horizon's paging_token, which sorts
    // chronologically) — avoids OFFSET, which gets slower as it grows.
    const stmt = sqlite.prepare(
      "SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?",
    );

    while (true) {
      const rows = stmt.all(lastId, BATCH_SIZE) as any[];
      if (rows.length === 0) break;

      const events = rows.map(rowToIndexedEvent);
      const { inserted } = await storeEvents(pool, events);
      copied += rows.length;
      lastId = rows[rows.length - 1].id;

      console.log(
        `[migrate] Copied ${copied}/${total} events (${inserted} newly inserted this batch)`,
      );
    }

    const trancheRows = sqlite.prepare("SELECT * FROM tranche_apy").all() as any[];
    if (trancheRows.length > 0) {
      console.log(`[migrate] Copying ${trancheRows.length} tranche_apy rows`);
      for (const row of trancheRows) {
        await pool.query(
          `INSERT INTO tranche_apy
             (token, tranche_class, realized_principal, realized_return, closed_positions, realized_apy_bps, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (token, tranche_class) DO UPDATE SET
             realized_principal = $3,
             realized_return = $4,
             closed_positions = $5,
             realized_apy_bps = $6,
             updated_at = $7`,
          [
            row.token,
            row.tranche_class,
            row.realized_principal,
            row.realized_return,
            row.closed_positions,
            row.realized_apy_bps,
            row.updated_at,
          ],
        );
      }
    }

    const { rows: countRows } = await pool.query("SELECT COUNT(*) as c FROM events");
    console.log(
      `[migrate] Done. SQLite had ${total} events; Postgres now has ${countRows[0].c}.`,
    );
  } finally {
    sqlite.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[migrate] Fatal error:", err);
  process.exit(1);
});


#!/usr/bin/env node
// Usage: node scripts/compare-spec.mjs <wasm-spec.json> <ts-spec.json>
import { readFileSync } from 'node:fs';

// Names that are implementation details, not stable ABI
const IGNORE = (name) => name.startsWith('__') || name === '_constructor';

const stripDocs = (v) =>
  Array.isArray(v) ? v.map(stripDocs)
  : v && typeof v === 'object'
    ? Object.fromEntries(
        Object.keys(v).filter((k) => k !== 'doc').sort().map((k) => [k, stripDocs(v[k])]))
    : v;

/** Adapt here if your generators emit a different shape. */
function extract(entries) {
  const fns = [];
  const errors = [];
  for (const e of entries) {
    if (e.function_v0) {
      const f = stripDocs(e.function_v0);
      if (!IGNORE(f.name)) fns.push(f);
    } else if (e.error_enum_v0) {
      const en = stripDocs(e.error_enum_v0);
      en.cases = [...en.cases].sort((a, b) => a.value - b.value);
      errors.push(en);
    }
  }
  fns.sort((a, b) => a.name.localeCompare(b.name));
  errors.sort((a, b) => a.name.localeCompare(b.name));
  return { functions: fns, errors };
}

export function normalize(json) {
  return extract(Array.isArray(json) ? json : json.entries ?? []);
}

export function diff(a, b) {
  const problems = [];
  const names = (xs) => new Map(xs.map((x) => [x.name, JSON.stringify(x)]));
  for (const kind of ['functions', 'errors']) {
    const A = names(a[kind]);
    const B = names(b[kind]);
    for (const [n, v] of A) {
      if (!B.has(n)) problems.push(`${kind}: "${n}" only in WASM path`);
      else if (B.get(n) !== v) problems.push(`${kind}: "${n}" differs between paths`);
    }
    for (const n of B.keys()) if (!A.has(n)) problems.push(`${kind}: "${n}" only in TS fallback`);
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [wasmPath, tsPath] = process.argv.slice(2);
  const read = (p) => normalize(JSON.parse(readFileSync(p, 'utf8')));
  const wasm = read(wasmPath);
  const ts = read(tsPath);
  if (wasm.functions.length === 0) {
    console.error('WASM spec has no exported functions; refusing to pass on empty output');
    process.exit(2);
  }
  const problems = diff(wasm, ts);
  if (problems.length) {
    console.error('Spec generators disagree:\n' + problems.map((p) => ' - ' + p).join('\n'));
    process.exit(1);
  }
  console.log(`OK: ${wasm.functions.length} functions, ${wasm.errors.length} error enums match`);
}
