import { Pool } from 'pg';

interface StoredEventRow {
  id: string;
  contract_id: string;
  contract_type: string;
  event_type: string;
  topic: any;
  value: any;
  actor_address: string | null;
  ledger_sequence: number;
  ledger_close_at: string;
  tx_hash: string;
  created_at: string;
}

interface StoredInvoiceRow {
  id: string;
  owner: string;
  debtor: string;
  amount: string;
  status: string;
  due_date: number | null;
  updated_ledger: number;
}

interface StoredPoolHistoryRow {
  token: string;
  snapshot_date: string;
  deposited: number;
  deployed: number;
  utilization: number;
  default_rate: number;
}

interface StoredAnalyticsRow {
  snapshot_date: string;
  tvl: number;
  volume: number;
  default_rate: number;
  active_invoices: number;
}

interface StoredLedgerHashRow {
  ledger_sequence: number;
  ledger_hash: string;
  prev_hash: string;
}

interface StoredReorgLogRow {
  id: number;
  reorg_ledger: number;
  rolled_back_from: number;
  events_removed: number;
  detail: string;
}

interface StoredRiskSignalRow {
  sme: string;
  debtor_concentration_bps: number;
  invoice_size_risk_bps: number;
  total_volume: string;
  updated_at: string;
}

/**
 * Hermetic in-memory stand-in for `pg.Pool` used by indexer unit/API tests so
 * Postgres-backed `db.ts`, `api.ts`, and `reorg.ts` run cleanly in CI without
 * requiring an external Postgres service.
 */
export class MockPgPool {
  readonly events = new Map<string, StoredEventRow>();
  readonly invoices = new Map<string, StoredInvoiceRow>();
  readonly poolHistory = new Map<string, StoredPoolHistoryRow>();
  readonly analyticsSummary = new Map<string, StoredAnalyticsRow>();
  readonly ledgerHashes = new Map<number, StoredLedgerHashRow>();
  readonly reorgLog: StoredReorgLogRow[] = [];
  readonly smeRiskSignals = new Map<string, StoredRiskSignalRow>();
  readonly schemaMigrations = new Set<string>();
  readonly executedSql: string[] = [];

  asPool(): Pool {
    return this as unknown as Pool;
  }

  async connect() {
    return {
      query: (sql: string, params?: any[]) => this.query(sql, params),
      release: () => {},
    };
  }

  async end(): Promise<void> {}

  async query(sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    this.executedSql.push(normalized);

    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/i.test(normalized)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT 1$/i.test(normalized)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    if (/^CREATE\s+(?:TABLE|INDEX|EXTENSION)/i.test(normalized)) {
      return { rows: [], rowCount: 0 };
    }

    // schema_migrations
    if (/^SELECT name FROM schema_migrations/i.test(normalized)) {
      return {
        rows: [...this.schemaMigrations].map((name) => ({ name })),
        rowCount: this.schemaMigrations.size,
      };
    }
    if (/^INSERT INTO schema_migrations/i.test(normalized)) {
      this.schemaMigrations.add(String(params[0]));
      return { rows: [], rowCount: 1 };
    }

    // events: INSERT
    if (/^INSERT INTO events/i.test(normalized)) {
      const id = String(params[0]);
      if (!this.events.has(id)) {
        this.events.set(id, {
          id,
          contract_id: String(params[1]),
          contract_type: String(params[2]),
          event_type: String(params[3]),
          topic: typeof params[4] === 'string' ? JSON.parse(params[4]) : params[4],
          value: params[5] === null ? null : typeof params[5] === 'string' ? JSON.parse(params[5]) : params[5],
          actor_address: params[6] ?? null,
          ledger_sequence: Number(params[7]),
          ledger_close_at: String(params[8]),
          tx_hash: String(params[9]),
          created_at: String(params[10]),
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // events: DELETE >= ledger
    if (/^DELETE FROM events WHERE ledger_sequence >= \$1/i.test(normalized)) {
      const from = Number(params[0]);
      let removed = 0;
      for (const [id, row] of this.events.entries()) {
        if (row.ledger_sequence >= from) {
          this.events.delete(id);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    // events: COUNT
    if (/^SELECT COUNT\(\*\) AS count FROM events/i.test(normalized)) {
      return { rows: [{ count: String(this.events.size) }], rowCount: 1 };
    }

    // events: latest ledger
    if (/^SELECT ledger_sequence FROM events ORDER BY ledger_sequence DESC LIMIT 1/i.test(normalized)) {
      const sorted = [...this.events.values()].sort((a, b) => b.ledger_sequence - a.ledger_sequence);
      return sorted.length > 0
        ? { rows: [{ ledger_sequence: sorted[0].ledger_sequence }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    // events: open listing replay
    if (/SELECT event_type, value FROM events WHERE event_type IN \('lst_open', 'lst_cncl', 'lst_buy'\)/i.test(normalized)) {
      const rows = [...this.events.values()]
        .filter((e) => ['lst_open', 'lst_cncl', 'lst_buy'].includes(e.event_type))
        .sort((a, b) => a.ledger_sequence - b.ledger_sequence || a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }

    // events: tranche APY replay
    if (/SELECT event_type, value, ledger_close_at FROM events WHERE event_type IN \('fund', 'repay'\)/i.test(normalized)) {
      const rows = [...this.events.values()]
        .filter(
          (e) =>
            (e.event_type === 'fund' || e.event_type === 'repay') &&
            Array.isArray(e.topic) &&
            String(e.topic[0] ?? '').toLowerCase() === 'tranche',
        )
        .sort((a, b) => a.ledger_sequence - b.ledger_sequence || a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }

    // events: SELECT * FROM events WHERE 1=1 ...
    if (/^SELECT \* FROM events WHERE 1=1/i.test(normalized)) {
      let rows = [...this.events.values()];
      let idx = 0;
      if (normalized.includes('AND contract_id =')) {
        const cid = String(params[idx++]);
        rows = rows.filter((r) => r.contract_id === cid);
      }
      if (normalized.includes('AND event_type =')) {
        const et = String(params[idx++]);
        rows = rows.filter((r) => r.event_type === et);
      }
      const limit = Number(params[idx++]);
      const offset = Number(params[idx++]);
      rows.sort((a, b) => b.ledger_sequence - a.ledger_sequence);
      const sliced = rows.slice(offset, offset + limit);
      return { rows: sliced, rowCount: sliced.length };
    }

    // invoices: INSERT / UPSERT
    if (/^INSERT INTO invoices/i.test(normalized)) {
      const isCreated = normalized.includes('$4::numeric');
      const id = String(params[0]);
      const owner = String(params[1]);
      const debtor = String(params[2]);
      const existing = this.invoices.get(id);
      if (isCreated) {
        const amount = String(params[3]);
        const status = String(params[4]);
        const dueDate = params[5] === null || params[5] === undefined ? null : Number(params[5]);
        const updatedLedger = Number(params[6]);
        this.invoices.set(id, {
          id,
          owner: owner || existing?.owner || '',
          debtor: debtor || existing?.debtor || '',
          amount: amount !== '0' ? amount : existing?.amount || '0',
          status,
          due_date: dueDate !== null ? dueDate : existing?.due_date ?? null,
          updated_ledger: updatedLedger,
        });
      } else {
        const status = String(params[3]);
        const dueDate = params[4] === null || params[4] === undefined ? null : Number(params[4]);
        const updatedLedger = Number(params[5]);
        this.invoices.set(id, {
          id,
          owner: existing?.owner || owner,
          debtor: existing?.debtor || debtor,
          amount: existing?.amount || '0',
          status,
          due_date: dueDate !== null ? dueDate : existing?.due_date ?? null,
          updated_ledger: updatedLedger,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    // invoices: search
    if (/^SELECT id, owner, debtor, amount, status, due_date, updated_ledger FROM invoices/i.test(normalized)) {
      let rows = [...this.invoices.values()];
      let idx = 0;
      if (normalized.includes('LOWER(owner) LIKE')) {
        const rawPattern = String(params[idx++]).replace(/^%|%$/g, '').replace(/\\(.)/g, '$1');
        rows = rows.filter(
          (r) =>
            r.owner.toLowerCase().includes(rawPattern) ||
            r.debtor.toLowerCase().includes(rawPattern) ||
            r.id.toLowerCase().includes(rawPattern),
        );
      }
      if (normalized.includes('LOWER(status) = LOWER')) {
        const st = String(params[idx++]).toLowerCase();
        rows = rows.filter((r) => r.status.toLowerCase() === st);
      }
      const limit = Number(params[idx++]);
      const offset = Number(params[idx++]);
      rows.sort((a, b) => b.updated_ledger - a.updated_ledger || a.id.localeCompare(b.id));
      const sliced = rows.slice(offset, offset + limit);
      return { rows: sliced, rowCount: sliced.length };
    }

    // pool_history
    if (/^INSERT INTO pool_history/i.test(normalized)) {
      const key = `${params[0]}:${params[1]}`;
      this.poolHistory.set(key, {
        token: String(params[0]),
        snapshot_date: String(params[1]),
        deposited: Number(params[2]),
        deployed: Number(params[3]),
        utilization: Number(params[4]),
        default_rate: Number(params[5]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM pool_history WHERE token = \$1/i.test(normalized)) {
      const token = String(params[0]);
      const limit = Number(params[1]);
      const rows = [...this.poolHistory.values()]
        .filter((r) => r.token === token)
        .sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date))
        .slice(0, limit)
        .map((r) => ({
          time: r.snapshot_date,
          deposited: r.deposited,
          deployed: r.deployed,
          utilization: r.utilization,
          defaultRate: r.default_rate,
        }));
      return { rows, rowCount: rows.length };
    }

    // analytics_summary
    if (/^INSERT INTO analytics_summary/i.test(normalized)) {
      this.analyticsSummary.set(String(params[0]), {
        snapshot_date: String(params[0]),
        tvl: Number(params[1]),
        volume: Number(params[2]),
        default_rate: Number(params[3]),
        active_invoices: Number(params[4]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM analytics_summary ORDER BY snapshot_date DESC/i.test(normalized)) {
      const limit = Number(params[0]);
      const rows = [...this.analyticsSummary.values()]
        .sort((a, b) => b.snapshot_date.localeCompare(a.snapshot_date))
        .slice(0, limit)
        .map((r) => ({
          time: r.snapshot_date,
          tvl: r.tvl,
          volume: r.volume,
          defaultRate: r.default_rate,
          activeInvoices: r.active_invoices,
        }));
      return { rows, rowCount: rows.length };
    }

    // ledger_hashes & reorg_log
    if (/^SELECT ledger_hash FROM ledger_hashes WHERE ledger_sequence = \$1/i.test(normalized)) {
      const row = this.ledgerHashes.get(Number(params[0]));
      return row ? { rows: [{ ledger_hash: row.ledger_hash }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/^INSERT INTO ledger_hashes/i.test(normalized)) {
      this.ledgerHashes.set(Number(params[0]), {
        ledger_sequence: Number(params[0]),
        ledger_hash: String(params[1]),
        prev_hash: String(params[2]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE FROM ledger_hashes WHERE ledger_sequence >= \$1/i.test(normalized)) {
      const from = Number(params[0]);
      let removed = 0;
      for (const seq of [...this.ledgerHashes.keys()]) {
        if (seq >= from) {
          this.ledgerHashes.delete(seq);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }
    if (/^INSERT INTO reorg_log/i.test(normalized)) {
      this.reorgLog.push({
        id: this.reorgLog.length + 1,
        reorg_ledger: Number(params[0]),
        rolled_back_from: Number(params[1]),
        events_removed: Number(params[2]),
        detail: String(params[3]),
      });
      return { rows: [], rowCount: 1 };
    }

    // sme_risk_signals recompute
    if (/INSERT INTO sme_risk_signals/i.test(normalized)) {
      const updatedAt = String(params[0]);
      const bySme = new Map<string, Map<string, bigint>>();
      for (const ev of this.events.values()) {
        if (ev.contract_type !== 'invoice' || ev.event_type !== 'created') continue;
        const val = Array.isArray(ev.value) ? ev.value : [];
        const sme = String(ev.actor_address || val[1] || '');
        if (!sme) continue;
        const debtor = String(val[5] || '');
        const amt = BigInt(String(val[2] ?? '0'));
        let debtors = bySme.get(sme);
        if (!debtors) {
          debtors = new Map();
          bySme.set(sme, debtors);
        }
        debtors.set(debtor, (debtors.get(debtor) ?? 0n) + amt);
      }
      for (const [sme, debtors] of bySme.entries()) {
        let total = 0n;
        let maxDebtor = 0n;
        for (const v of debtors.values()) {
          total += v;
          if (v > maxDebtor) maxDebtor = v;
        }
        const bps = total > 0n ? Math.round((Number(maxDebtor) * 10000) / Number(total)) : 0;
        this.smeRiskSignals.set(sme, {
          sme,
          debtor_concentration_bps: bps,
          invoice_size_risk_bps: 0,
          total_volume: total.toString(),
          updated_at: updatedAt,
        });
      }
      return { rows: [], rowCount: bySme.size };
    }
    if (/FROM sme_risk_signals WHERE sme = \$1/i.test(normalized)) {
      const row = this.smeRiskSignals.get(String(params[0]));
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    throw new Error(`MockPgPool: unhandled query: ${normalized}`);
  }
}
