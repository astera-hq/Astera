/**
 * PostgreSQL database access layer for storing and querying indexed Soroban events.
 *
 * Replaces the legacy SQLite code path so `index.ts`, `db.ts`, `api.ts`,
 * `reorg.ts`, and `backfill.ts` all share one Postgres `pg.Pool` backed by
 * `DATABASE_URL` and the SQL migrations in `indexer/migrations/` (#1872).
 */

import fs from 'node:fs';
import path from 'node:path';
import { Pool, PoolClient } from 'pg';
import { IndexedEvent } from './parser';

export type Queryable = Pick<Pool, 'query'>;

export function createPool(connectionString?: string): Pool {
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required to connect the indexer to PostgreSQL');
  }
  return new Pool({ connectionString: url });
}

export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid DATABASE_URL>';
  }
}

/**
 * Applies every migration file in `indexer/migrations/` in filename order,
 * tracking applied migrations in `schema_migrations`. Safe to run on every startup.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = path.resolve(__dirname, '../migrations'),
): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  if (!fs.existsSync(migrationsDir)) {
    return [];
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.js'))
    .sort();

  const existingResult = await pool.query<{ name: string }>(
    'SELECT name FROM schema_migrations',
  );
  const applied = new Set(existingResult.rows.map((r) => r.name));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const fullPath = path.join(migrationsDir, file);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const migration = require(fullPath) as {
      up?: (pgm: { sql: (query: string) => void }) => void;
    };
    if (typeof migration.up !== 'function') continue;

    const statements: string[] = [];
    migration.up({
      sql: (query: string) => {
        if (query && query.trim().length > 0) {
          statements.push(query);
        }
      },
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const sql of statements) {
        await client.query(sql);
      }
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [
        file,
      ]);
      await client.query('COMMIT');
      newlyApplied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return newlyApplied;
}

/**
 * Creates a Postgres pool from `connectionString` (or `DATABASE_URL`) and
 * ensures all SQL migrations are applied.
 */
export async function initDb(connectionString?: string): Promise<Pool> {
  const pool = createPool(connectionString);
  await runMigrations(pool);
  return pool;
}

function parseJsonColumn(raw: unknown): any {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseEventValue(raw: unknown): any[] {
  const parsed = parseJsonColumn(raw);
  return Array.isArray(parsed) ? parsed : [];
}

export async function storeEvents(pool: Pool, events: IndexedEvent[]): Promise<void> {
  if (events.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const event of events) {
      await client.query(
        `
        INSERT INTO events
          (id, contract_id, contract_type, event_type, topic, value, actor_address, ledger_sequence, ledger_close_at, tx_hash, created_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)
        ON CONFLICT (id) DO NOTHING
        `,
        [
          event.id,
          event.contractId,
          event.contractType,
          event.eventType,
          JSON.stringify(event.topic),
          event.value === null ? null : JSON.stringify(event.value),
          event.actor,
          event.ledgerSequence,
          event.ledgerCloseAt,
          event.txHash,
          event.createdAt,
        ],
      );
      await updateInvoiceFromEvent(client, event);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getEvents(
  pool: Queryable,
  options: {
    contractId?: string;
    eventType?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<IndexedEvent[]> {
  const { contractId, eventType, limit = 50, offset = 0 } = options;
  if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
    throw new Error('Invalid pagination parameters: limit and offset must be non-negative integers');
  }

  let query = 'SELECT * FROM events WHERE 1=1';
  const params: any[] = [];

  if (contractId) {
    params.push(contractId);
    query += ` AND contract_id = $${params.length}`;
  }

  if (eventType) {
    params.push(eventType);
    query += ` AND event_type = $${params.length}`;
  }

  params.push(limit, offset);
  query += ` ORDER BY ledger_sequence DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

  const result = await pool.query(query, params);

  return result.rows.map((row: any) => {
    const value = parseJsonColumn(row.value);
    const topic = (parseJsonColumn(row.topic) ?? []) as string[];
    const evType = row.event_type as string;
    const contractType =
      row.contract_type ||
      (topic?.[0]?.toLowerCase() === 'invoice'
        ? 'invoice'
        : (topic?.[0]?.toLowerCase() as any) || 'unknown');
    return {
      id: row.id,
      contractId: row.contract_id,
      contractType,
      eventType: evType,
      topic,
      value,
      actor: row.actor_address ?? null,
      ledgerSequence: Number(row.ledger_sequence),
      ledgerCloseAt:
        row.ledger_close_at instanceof Date
          ? row.ledger_close_at.toISOString()
          : String(row.ledger_close_at),
      txHash: row.tx_hash,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    };
  });
}

export async function getLatestLedger(pool: Queryable): Promise<string | null> {
  const result = await pool.query<{ ledger_sequence: string | number }>(
    'SELECT ledger_sequence FROM events ORDER BY ledger_sequence DESC LIMIT 1',
  );
  const row = result.rows[0];
  return row ? String(row.ledger_sequence) : null;
}

export async function getEventCount(pool: Queryable): Promise<number> {
  const result = await pool.query<{ count: string | number }>(
    'SELECT COUNT(*) AS count FROM events',
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function upsertPoolHistory(
  pool: Queryable,
  token: string,
  snapshot: { deposited: number; deployed: number; utilization: number; defaultRate: number },
): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  await pool.query(
    `
    INSERT INTO pool_history (token, snapshot_date, deposited, deployed, utilization, default_rate)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (token, snapshot_date) DO UPDATE SET
      deposited = excluded.deposited,
      deployed = excluded.deployed,
      utilization = excluded.utilization,
      default_rate = excluded.default_rate
    `,
    [token, date, snapshot.deposited, snapshot.deployed, snapshot.utilization, snapshot.defaultRate],
  );
}

export async function getPoolHistory(
  pool: Queryable,
  token: string,
  limit = 90,
): Promise<Array<{ time: string; deposited: number; deployed: number; utilization: number; defaultRate: number }>> {
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 90, 365));
  const result = await pool.query(
    `
    SELECT snapshot_date AS time, deposited, deployed, utilization, default_rate AS "defaultRate"
    FROM pool_history
    WHERE token = $1
    ORDER BY snapshot_date DESC
    LIMIT $2
    `,
    [token, safeLimit],
  );
  return result.rows
    .map((row: any) => ({
      time: String(row.time),
      deposited: Number(row.deposited),
      deployed: Number(row.deployed),
      utilization: Number(row.utilization),
      defaultRate: Number(row.defaultRate ?? row.default_rate ?? 0),
    }))
    .reverse();
}

export async function upsertAnalyticsSummary(
  pool: Queryable,
  snapshot: { tvl: number; volume: number; defaultRate: number; activeInvoices: number },
): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  await pool.query(
    `
    INSERT INTO analytics_summary (snapshot_date, tvl, volume, default_rate, active_invoices)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (snapshot_date) DO UPDATE SET
      tvl = excluded.tvl,
      volume = excluded.volume,
      default_rate = excluded.default_rate,
      active_invoices = excluded.active_invoices
    `,
    [date, snapshot.tvl, snapshot.volume, snapshot.defaultRate, snapshot.activeInvoices],
  );
}

export async function getAnalyticsSummary(
  pool: Queryable,
  limit = 90,
): Promise<Array<{ time: string; tvl: number; volume: number; defaultRate: number; activeInvoices: number }>> {
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 90, 365));
  const result = await pool.query(
    `
    SELECT snapshot_date AS time, tvl, volume, default_rate AS "defaultRate",
           active_invoices AS "activeInvoices"
    FROM analytics_summary
    ORDER BY snapshot_date DESC
    LIMIT $1
    `,
    [safeLimit],
  );
  return result.rows
    .map((row: any) => ({
      time: String(row.time),
      tvl: Number(row.tvl),
      volume: Number(row.volume),
      defaultRate: Number(row.defaultRate ?? row.default_rate ?? 0),
      activeInvoices: Number(row.activeInvoices ?? row.active_invoices ?? 0),
    }))
    .reverse();
}

export interface IndexedInvoice {
  id: string;
  owner: string;
  debtor: string;
  amount: string;
  status: string;
  dueDate: number | null;
  updatedLedger: number;
}

function valueAt(value: any, arrayIndex: number, objectKeys: string[]): any {
  if (Array.isArray(value)) return value[arrayIndex];
  if (value && typeof value === 'object') {
    for (const key of objectKeys) {
      if (value[key] !== undefined && value[key] !== null) return value[key];
    }
  }
  return undefined;
}

function invoiceStatus(eventType: string): string | null {
  switch (eventType.toLowerCase()) {
    case 'created':
      return 'Pending';
    case 'awaitingverification':
      return 'AwaitingVerification';
    case 'verified':
      return 'Verified';
    case 'disputed':
      return 'Disputed';
    case 'funded':
      return 'Funded';
    case 'paid':
      return 'Paid';
    case 'default':
    case 'defaulted':
      return 'Defaulted';
    case 'cancelled':
    case 'canceled':
      return 'Cancelled';
    case 'expired':
      return 'Expired';
    default:
      return null;
  }
}

function scalarToString(value: any): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'object') return String(value);
  return '';
}

export async function updateInvoiceFromEvent(
  db: Pool | PoolClient | Queryable,
  event: IndexedEvent,
): Promise<void> {
  if (event.contractType !== 'invoice') return;

  const idValue = valueAt(event.value, 0, ['id', 'invoiceId', 'invoice_id']);
  if (idValue === undefined) return;
  const id = scalarToString(idValue);

  const owner = scalarToString(valueAt(event.value, 1, ['owner', 'sme', 'ownerAddress']));
  const debtor = scalarToString(valueAt(event.value, 5, ['debtor', 'debtorName', 'debtor_id']));
  const amount = scalarToString(valueAt(event.value, 2, ['amount', 'invoiceAmount']));
  const dueDateValue = valueAt(event.value, 6, ['dueDate', 'due_date']);
  const dueDate = dueDateValue === undefined ? null : Number(dueDateValue);
  const status = invoiceStatus(event.eventType);

  if (event.eventType.toLowerCase() === 'created') {
    await db.query(
      `
      INSERT INTO invoices (id, owner, debtor, amount, status, due_date, updated_ledger)
      VALUES ($1, $2, $3, $4::numeric, $5, $6, $7)
      ON CONFLICT (id) DO UPDATE SET
        owner = CASE WHEN excluded.owner <> '' THEN excluded.owner ELSE invoices.owner END,
        debtor = CASE WHEN excluded.debtor <> '' THEN excluded.debtor ELSE invoices.debtor END,
        amount = CASE WHEN excluded.amount <> 0 THEN excluded.amount ELSE invoices.amount END,
        status = excluded.status,
        due_date = CASE WHEN excluded.due_date IS NOT NULL THEN excluded.due_date ELSE invoices.due_date END,
        updated_ledger = excluded.updated_ledger
      `,
      [id, owner, debtor, amount || '0', status || 'Pending', dueDate, event.ledgerSequence],
    );
  } else if (status) {
    await db.query(
      `
      INSERT INTO invoices (id, owner, debtor, amount, status, due_date, updated_ledger)
      VALUES ($1, $2, $3, 0, $4, $5, $6)
      ON CONFLICT (id) DO UPDATE SET
        status = excluded.status,
        due_date = CASE WHEN excluded.due_date IS NOT NULL THEN excluded.due_date ELSE invoices.due_date END,
        updated_ledger = excluded.updated_ledger
      `,
      [id, owner, debtor, status, dueDate, event.ledgerSequence],
    );
  }
}

export async function searchInvoices(
  pool: Queryable,
  query: string,
  options: { status?: string; limit?: number; offset?: number } = {},
): Promise<IndexedInvoice[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const term = query.trim();

  let sql =
    'SELECT id, owner, debtor, amount, status, due_date, updated_ledger FROM invoices WHERE 1 = 1';
  const params: any[] = [];

  if (term) {
    const pattern = `%${term.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    params.push(pattern);
    const p = `$${params.length}`;
    sql += ` AND (LOWER(owner) LIKE ${p} ESCAPE '\\' OR LOWER(debtor) LIKE ${p} ESCAPE '\\' OR LOWER(id) LIKE ${p} ESCAPE '\\')`;
  }
  if (options.status) {
    params.push(options.status);
    sql += ` AND LOWER(status) = LOWER($${params.length})`;
  }

  params.push(limit, offset);
  sql += ` ORDER BY updated_ledger DESC, id ASC LIMIT $${params.length - 1} OFFSET $${params.length}`;

  const result = await pool.query(sql, params);
  return result.rows.map((row: any) => ({
    id: String(row.id),
    owner: String(row.owner),
    debtor: String(row.debtor),
    amount: String(row.amount),
    status: String(row.status),
    dueDate: row.due_date === null || row.due_date === undefined ? null : Number(row.due_date),
    updatedLedger: Number(row.updated_ledger),
  }));
}

export async function recomputeSmeRiskSignals(pool: Queryable, updatedAt: string): Promise<void> {
  await pool.query(
    `
    WITH created AS (
      SELECT
        COALESCE(actor_address, value->>1, '') AS sme,
        COALESCE(value->>5, '') AS debtor,
        COALESCE((value->>2)::numeric, 0) AS amount
      FROM events
      WHERE contract_type = 'invoice' AND event_type = 'created'
    ),
    totals AS (
      SELECT sme, SUM(amount) AS total_volume FROM created WHERE sme <> '' GROUP BY sme
    ),
    concentrations AS (
      SELECT debtor_totals.sme,
             ROUND(MAX(debtor_totals.debtor_volume) * 10000.0 / NULLIF(totals.total_volume, 0))::integer AS concentration,
             totals.total_volume
      FROM (
        SELECT sme, debtor, SUM(amount) AS debtor_volume
        FROM created WHERE sme <> '' GROUP BY sme, debtor
      ) debtor_totals
      JOIN totals ON totals.sme = debtor_totals.sme
      GROUP BY debtor_totals.sme, totals.total_volume
    )
    INSERT INTO sme_risk_signals (sme, debtor_concentration_bps, invoice_size_risk_bps, total_volume, updated_at)
    SELECT sme, concentration, 0, total_volume, $1::timestamptz
    FROM concentrations
    ON CONFLICT (sme) DO UPDATE SET
      debtor_concentration_bps = excluded.debtor_concentration_bps,
      invoice_size_risk_bps = excluded.invoice_size_risk_bps,
      total_volume = excluded.total_volume,
      updated_at = excluded.updated_at
    `,
    [updatedAt],
  );
}

export async function getSmeRiskSignals(
  pool: Queryable,
  sme: string,
): Promise<
  Array<{
    sme: string;
    debtorConcentrationBps: number;
    invoiceSizeRiskBps: number;
    totalVolume: bigint;
  }>
> {
  const result = await pool.query(
    `
    SELECT sme, debtor_concentration_bps, invoice_size_risk_bps, total_volume
    FROM sme_risk_signals WHERE sme = $1
    `,
    [sme],
  );
  return result.rows.map((row: any) => ({
    sme: row.sme,
    debtorConcentrationBps: Number(row.debtor_concentration_bps),
    invoiceSizeRiskBps: Number(row.invoice_size_risk_bps),
    totalVolume: BigInt(row.total_volume),
  }));
}

/**
 * Open secondary-market listing ids, replayed from lst_open / lst_cncl / lst_buy
 * events in ledger order (#1957). A listing is open after its lst_open and is
 * removed by a later lst_cncl or lst_buy for the same listing id.
 */
export async function getOpenListingIds(pool: Queryable): Promise<number[]> {
  const result = await pool.query<{ event_type: string; value: unknown }>(
    `
    SELECT event_type, value FROM events
    WHERE event_type IN ('lst_open', 'lst_cncl', 'lst_buy')
    ORDER BY ledger_sequence ASC, id ASC
    `,
  );

  const open = new Set<number>();
  for (const row of result.rows) {
    const listingId = Number(parseEventValue(row.value)[0]);
    if (!Number.isFinite(listingId)) continue;
    if (row.event_type === 'lst_open') {
      open.add(listingId);
    } else {
      open.delete(listingId);
    }
  }
  return [...open].sort((a, b) => a - b);
}

export interface TrancheApyBreakdown {
  realizedApyPct: number;
  sampleSize: number;
}

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Realized APY per tranche for a token over the trailing 365 days (#1957).
 */
export async function getTrancheRealizedApy(
  pool: Queryable,
  token: string,
  nowMs: number = Date.now(),
): Promise<{ senior: TrancheApyBreakdown; junior: TrancheApyBreakdown }> {
  const result = await pool.query<{
    event_type: string;
    value: unknown;
    ledger_close_at: string | Date;
  }>(
    `
    SELECT event_type, value, ledger_close_at FROM events
    WHERE event_type IN ('fund', 'repay') AND LOWER(topic->>0) = 'tranche'
    ORDER BY ledger_sequence ASC, id ASC
    `,
  );

  type Funding = { atMs: number; senior: number; junior: number };
  const fundings = new Map<string, Funding>();
  const acc = {
    senior: { profit: 0, capitalDays: 0, sampleSize: 0 },
    junior: { profit: 0, capitalDays: 0, sampleSize: 0 },
  };

  for (const row of result.rows) {
    const [invoiceId, rowToken, seniorAmt, juniorAmt] = parseEventValue(row.value);
    if (rowToken !== token) continue;
    const key = String(Number(invoiceId));
    const closeAtStr =
      row.ledger_close_at instanceof Date
        ? row.ledger_close_at.toISOString()
        : String(row.ledger_close_at);
    const atMs = Date.parse(closeAtStr);
    if (!Number.isFinite(atMs)) continue;

    if (row.event_type === 'fund') {
      fundings.set(key, { atMs, senior: Number(seniorAmt), junior: Number(juniorAmt) });
      continue;
    }

    const funding = fundings.get(key);
    if (!funding) continue;
    fundings.delete(key);
    if (atMs < nowMs - YEAR_MS) continue;

    const days = (atMs - funding.atMs) / (24 * 60 * 60 * 1000);
    if (days <= 0) continue;

    const tranches: Array<['senior' | 'junior', number, number]> = [
      ['senior', funding.senior, Number(seniorAmt)],
      ['junior', funding.junior, Number(juniorAmt)],
    ];
    for (const [name, deployed, returned] of tranches) {
      if (!(deployed > 0) || !Number.isFinite(returned)) continue;
      acc[name].profit += returned - deployed;
      acc[name].capitalDays += deployed * days;
      acc[name].sampleSize += 1;
    }
  }

  const toApy = (t: {
    profit: number;
    capitalDays: number;
    sampleSize: number;
  }): TrancheApyBreakdown => ({
    realizedApyPct: t.capitalDays > 0 ? (t.profit / t.capitalDays) * 365 * 100 : 0,
    sampleSize: t.sampleSize,
  });
  return { senior: toApy(acc.senior), junior: toApy(acc.junior) };
}
