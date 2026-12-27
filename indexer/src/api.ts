// Express REST API and metrics server for querying indexed Soroban events from PostgreSQL.

import express, { Express } from 'express';
import { Pool } from 'pg';
import { register, collectDefaultMetrics, Gauge } from 'prom-client';
import {
  getEvents,
  getLatestLedger,
  getEventCount,
  getPoolHistory,
  getAnalyticsSummary,
  searchInvoices,
  getOpenListingIds,
  getTrancheRealizedApy,
} from './db';

function parseStrictInt(raw: unknown, defaultValue: number, name: string): number {
  if (raw === undefined || raw === '') return defaultValue;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid ${name}: expected a non-negative integer`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}: expected a non-negative integer`);
  }
  return parsed;
}

export function createApiApp(pool: Pool): Express {
  const app = express();
  app.use(express.json());

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'postgres', timestamp: new Date().toISOString() });
    } catch (err: any) {
      res.status(503).json({ status: 'error', error: err.message });
    }
  });

  app.get('/events', async (req, res) => {
    try {
      const { contract_id, event_type, limit, offset } = req.query;
      const events = await getEvents(pool, {
        contractId: typeof contract_id === 'string' && contract_id ? contract_id : undefined,
        eventType: typeof event_type === 'string' && event_type ? event_type : undefined,
        limit: parseStrictInt(limit, 50, 'limit'),
        offset: parseStrictInt(offset, 0, 'offset'),
      });
      res.json({ events, count: events.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/events/contract/:contractId', async (req, res) => {
    try {
      const { contractId } = req.params;
      const { limit, offset } = req.query;
      const events = await getEvents(pool, {
        contractId,
        limit: parseStrictInt(limit, 50, 'limit'),
        offset: parseStrictInt(offset, 0, 'offset'),
      });
      res.json({ contractId, events, count: events.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/events/type/:eventType', async (req, res) => {
    try {
      const { eventType } = req.params;
      const { limit, offset } = req.query;
      const events = await getEvents(pool, {
        eventType,
        limit: parseStrictInt(limit, 50, 'limit'),
        offset: parseStrictInt(offset, 0, 'offset'),
      });
      res.json({ eventType, events, count: events.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/ledger/latest', async (_req, res) => {
    try {
      const latest = await getLatestLedger(pool);
      res.json({ latestLedger: latest !== null ? Number(latest) : null });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/pool/:token/utilization-history', async (req, res) => {
    try {
      const limit = parseStrictInt(req.query.limit, 90, 'limit');
      const history = await getPoolHistory(pool, req.params.token, limit);
      res.json({ token: req.params.token, history, utilizationHistory: history });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/pool/:token/rate-history', async (req, res) => {
    try {
      const limit = parseStrictInt(req.query.limit, 90, 'limit');
      const history = (await getPoolHistory(pool, req.params.token, limit)).map((row) => ({
        time: row.time,
        defaultRate: row.defaultRate,
      }));
      res.json({ token: req.params.token, history, rateHistory: history });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/analytics/summary', async (req, res) => {
    try {
      const limit = parseStrictInt(req.query.limit, 90, 'limit');
      const history = await getAnalyticsSummary(pool, limit);
      const latest = history[history.length - 1] || {
        time: null,
        tvl: 0,
        volume: 0,
        defaultRate: 0,
        activeInvoices: 0,
      };
      res.json({ latest, history, summary: latest });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/invoices/search', async (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const limit = parseStrictInt(req.query.limit, 50, 'limit');
      const offset = parseStrictInt(req.query.offset, 0, 'offset');
      const invoices = await searchInvoices(pool, q, { status, limit, offset });
      res.json({ invoices, count: invoices.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/tranches/:token/apy', async (req, res) => {
    try {
      const apy = await getTrancheRealizedApy(pool, req.params.token);
      res.json({ token: req.params.token, ...apy });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/secondary-market/listings/open', async (_req, res) => {
    try {
      res.json({ listingIds: await getOpenListingIds(pool) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}

export function startApiServer(pool: Pool, port: number) {
  const app = createApiApp(pool);
  return app.listen(port, () => {
    console.log(`[Astera Indexer API] Server running on port ${port}`);
  });
}

let metricsInitialized = false;
let latestLedgerGauge: Gauge<string>;
let indexedEventsGauge: Gauge<string>;

function ensureMetricsGauges() {
  if (metricsInitialized) return;
  metricsInitialized = true;
  collectDefaultMetrics({ register });

  latestLedgerGauge =
    (register.getSingleMetric('astera_indexer_latest_ledger') as Gauge<string> | undefined) ??
    new Gauge({
      name: 'astera_indexer_latest_ledger',
      help: 'Latest ledger sequence indexed',
      registers: [register],
    });
  indexedEventsGauge =
    (register.getSingleMetric('astera_indexer_events_total') as Gauge<string> | undefined) ??
    new Gauge({
      name: 'astera_indexer_events_total',
      help: 'Number of indexed event rows',
      registers: [register],
    });
}

export function createMetricsApp(pool: Pool): Express {
  ensureMetricsGauges();

  const app = express();
  app.get('/tranches/:token/apy', async (req, res) => {
    try {
      const apy = await getTrancheRealizedApy(pool, req.params.token);
      res.json({ token: req.params.token, ...apy });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/secondary-market/listings/open', async (_req, res) => {
    try {
      res.json({ listingIds: await getOpenListingIds(pool) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/metrics', async (_req, res) => {
    try {
      const [latest, count] = await Promise.all([getLatestLedger(pool), getEventCount(pool)]);
      latestLedgerGauge.set(latest !== null ? Number(latest) : 0);
      indexedEventsGauge.set(count);
      res.set('Content-Type', register.contentType);
      res.end(await register.metrics());
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}

export function startMetricsServer(pool: Pool, port: number) {
  const app = createMetricsApp(pool);
  return app.listen(port, () => {
    console.log(`[Astera Indexer Metrics] Internal server running on port ${port}`);
  });
}
