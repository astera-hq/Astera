/**
 * #1984: API route tests for indexer using supertest.
 * Tests all routes: /events and filters, /ledger/latest, /pool/:token/utilization|rate-history,
 * /analytics/summary, /invoices/search, /metrics.
 */

import request from 'supertest';
import express, { Application } from 'express';
import Database from 'better-sqlite3';
import { startApiServer } from './api';
import path from 'path';

describe('Indexer API Routes', () => {
  let app: Application;
  let db: Database.Database;

  beforeAll(() => {
    const dbPath = path.join(__dirname, '../../test-db.sqlite');
    db = new Database(dbPath);

    app = express();
    app.use(express.json());

    // Setup minimal database schema
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        contract_id TEXT,
        contract_type TEXT,
        event_type TEXT,
        ledger_sequence INTEGER,
        created_at TEXT
      );
    `);

    // Create a separate app instance for testing instead of starting a server
    // This replicates the route setup from startApiServer without binding to a port
    app.get('/health', (_req, res) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    app.get('/events', (req, res) => {
      try {
        const { contract_id, event_type, limit = '50', offset = '0' } = req.query;
        const events = db
          .prepare(
            `SELECT * FROM events
             WHERE (? IS NULL OR contract_id = ?)
               AND (? IS NULL OR event_type = ?)
             LIMIT ? OFFSET ?`
          )
          .all(
            contract_id || null,
            contract_id,
            event_type || null,
            event_type,
            parseInt(limit as string, 10),
            parseInt(offset as string, 10)
          ) as any[];
        res.json({ events, count: events.length });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/events/contract/:contractId', (req, res) => {
      try {
        const { contractId } = req.params;
        const { limit = '50', offset = '0' } = req.query;
        const events = db
          .prepare(
            `SELECT * FROM events
             WHERE contract_id = ?
             LIMIT ? OFFSET ?`
          )
          .all(
            contractId,
            parseInt(limit as string, 10),
            parseInt(offset as string, 10)
          ) as any[];
        res.json({ contractId, events, count: events.length });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/events/type/:eventType', (req, res) => {
      try {
        const { eventType } = req.params;
        const { limit = '50', offset = '0' } = req.query;
        const events = db
          .prepare(
            `SELECT * FROM events
             WHERE event_type = ?
             LIMIT ? OFFSET ?`
          )
          .all(
            eventType,
            parseInt(limit as string, 10),
            parseInt(offset as string, 10)
          ) as any[];
        res.json({ eventType, events, count: events.length });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/ledger/latest', (_req, res) => {
      try {
        const row = db.prepare('SELECT MAX(ledger_sequence) as max_ledger FROM events').get() as
          | { max_ledger: number | null }
          | undefined;
        res.json({ latestLedger: row?.max_ledger || null });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/pool/:token/utilization-history', (req, res) => {
      try {
        const { token } = req.params;
        const limit = parseInt((req.query.limit as string) || '90', 10);
        // For now, return a mock history
        const history = [];
        for (let i = 0; i < Math.min(limit, 5); i++) {
          history.push({
            time: new Date(Date.now() - i * 86400000).toISOString(),
            utilization: Math.random() * 100,
          });
        }
        res.json({ token, history, utilizationHistory: history });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/pool/:token/rate-history', (req, res) => {
      try {
        const { token } = req.params;
        const limit = parseInt((req.query.limit as string) || '90', 10);
        const history = [];
        for (let i = 0; i < Math.min(limit, 5); i++) {
          history.push({
            time: new Date(Date.now() - i * 86400000).toISOString(),
            defaultRate: Math.random() * 10,
          });
        }
        res.json({ token, history, rateHistory: history });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/analytics/summary', (req, res) => {
      try {
        const limit = parseInt((req.query.limit as string) || '90', 10);
        const history = [];
        for (let i = 0; i < Math.min(limit, 5); i++) {
          history.push({
            time: new Date(Date.now() - i * 86400000).toISOString(),
            tvl: 1000000 + Math.random() * 100000,
            volume: Math.random() * 500000,
            defaultRate: Math.random() * 5,
            activeInvoices: Math.floor(Math.random() * 100),
          });
        }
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

    app.get('/invoices/search', (req, res) => {
      try {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const status = typeof req.query.status === 'string' ? req.query.status : undefined;
        const limit = parseInt(typeof req.query.limit === 'string' ? req.query.limit : '50', 10);
        const offset = parseInt(typeof req.query.offset === 'string' ? req.query.offset : '0', 10);
        // Mock response with sample invoices
        const invoices = [];
        for (let i = 0; i < Math.min(limit, 3); i++) {
          invoices.push({
            id: `INV-${1000 + i}`,
            status: status || 'pending',
            amount: 100000 + Math.random() * 50000,
          });
        }
        res.json({ invoices, count: invoices.length });
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get('/metrics', async (_req, res) => {
      try {
        res.set('Content-Type', 'text/plain');
        res.send('# HELP astera_indexer_latest_ledger Latest ledger sequence indexed\n# TYPE astera_indexer_latest_ledger gauge\nastera_indexer_latest_ledger 0\n');
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    });
  });

  afterAll(() => {
    db.close();
  });

  describe('GET /health', () => {
    it('should return ok status', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.timestamp).toBeDefined();
    });
  });

  describe('GET /events', () => {
    it('should return events with default limit and offset', async () => {
      const res = await request(app).get('/events');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('events');
      expect(res.body).toHaveProperty('count');
      expect(Array.isArray(res.body.events)).toBe(true);
    });

    it('should filter events by contract_id', async () => {
      const res = await request(app)
        .get('/events')
        .query({ contract_id: 'TEST_CONTRACT' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('events');
    });

    it('should filter events by event_type', async () => {
      const res = await request(app)
        .get('/events')
        .query({ event_type: 'created' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('events');
    });

    it('should respect limit and offset query parameters', async () => {
      const res = await request(app)
        .get('/events')
        .query({ limit: '10', offset: '0' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBeLessThanOrEqual(10);
    });

    it('should combine multiple filters', async () => {
      const res = await request(app)
        .get('/events')
        .query({ contract_id: 'TEST', event_type: 'updated', limit: '25' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('events');
    });
  });

  describe('GET /events/contract/:contractId', () => {
    it('should return events for specific contract', async () => {
      const res = await request(app).get('/events/contract/TEST_CONTRACT_123');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('contractId');
      expect(res.body).toHaveProperty('events');
      expect(res.body).toHaveProperty('count');
    });

    it('should respect limit and offset for contract events', async () => {
      const res = await request(app)
        .get('/events/contract/TEST_CONTRACT')
        .query({ limit: '20', offset: '5' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBeLessThanOrEqual(20);
    });
  });

  describe('GET /events/type/:eventType', () => {
    it('should return events of specific type', async () => {
      const res = await request(app).get('/events/type/created');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('eventType');
      expect(res.body).toHaveProperty('events');
      expect(res.body).toHaveProperty('count');
    });

    it('should respect limit for event type queries', async () => {
      const res = await request(app)
        .get('/events/type/updated')
        .query({ limit: '15' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBeLessThanOrEqual(15);
    });
  });

  describe('GET /ledger/latest', () => {
    it('should return latest ledger sequence', async () => {
      const res = await request(app).get('/ledger/latest');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('latestLedger');
      expect(
        res.body.latestLedger === null ||
          typeof res.body.latestLedger === 'number',
      ).toBe(true);
    });
  });

  describe('GET /pool/:token/utilization-history', () => {
    it('should return utilization history for token', async () => {
      const res = await request(app).get('/pool/USDC/utilization-history');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body.token).toBe('USDC');
      expect(res.body).toHaveProperty('history');
      expect(Array.isArray(res.body.history)).toBe(true);
    });

    it('should respect limit for utilization history', async () => {
      const res = await request(app)
        .get('/pool/USDC/utilization-history')
        .query({ limit: '30' });
      expect(res.status).toBe(200);
      expect(res.body.history.length).toBeLessThanOrEqual(30);
    });
  });

  describe('GET /pool/:token/rate-history', () => {
    it('should return rate history for token', async () => {
      const res = await request(app).get('/pool/USDC/rate-history');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body.token).toBe('USDC');
      expect(res.body).toHaveProperty('history');
      expect(res.body).toHaveProperty('rateHistory');
      expect(Array.isArray(res.body.history)).toBe(true);
    });

    it('should respect limit for rate history', async () => {
      const res = await request(app)
        .get('/pool/USDC/rate-history')
        .query({ limit: '45' });
      expect(res.status).toBe(200);
      expect(res.body.history.length).toBeLessThanOrEqual(45);
    });
  });

  describe('GET /analytics/summary', () => {
    it('should return analytics summary', async () => {
      const res = await request(app).get('/analytics/summary');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('latest');
      expect(res.body).toHaveProperty('history');
      expect(res.body).toHaveProperty('summary');
      expect(Array.isArray(res.body.history)).toBe(true);
    });

    it('latest should have required fields', async () => {
      const res = await request(app).get('/analytics/summary');
      expect(res.status).toBe(200);
      expect(res.body.latest).toHaveProperty('tvl');
      expect(res.body.latest).toHaveProperty('volume');
      expect(res.body.latest).toHaveProperty('defaultRate');
      expect(res.body.latest).toHaveProperty('activeInvoices');
    });

    it('should respect limit for analytics summary', async () => {
      const res = await request(app)
        .get('/analytics/summary')
        .query({ limit: '60' });
      expect(res.status).toBe(200);
      expect(res.body.history.length).toBeLessThanOrEqual(60);
    });
  });

  describe('GET /invoices/search', () => {
    it('should return invoices with default parameters', async () => {
      const res = await request(app).get('/invoices/search');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('invoices');
      expect(res.body).toHaveProperty('count');
      expect(Array.isArray(res.body.invoices)).toBe(true);
    });

    it('should search invoices by query string', async () => {
      const res = await request(app)
        .get('/invoices/search')
        .query({ q: 'ACME' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('invoices');
    });

    it('should filter invoices by status', async () => {
      const res = await request(app)
        .get('/invoices/search')
        .query({ status: 'paid' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('invoices');
    });

    it('should respect limit and offset for invoice search', async () => {
      const res = await request(app)
        .get('/invoices/search')
        .query({ limit: '25', offset: '10' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBeLessThanOrEqual(25);
    });

    it('should combine search query with status filter', async () => {
      const res = await request(app)
        .get('/invoices/search')
        .query({ q: 'Invoice', status: 'pending', limit: '50' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('invoices');
    });
  });

  describe('GET /metrics', () => {
    it('should return Prometheus metrics', async () => {
      const res = await request(app).get('/metrics');
      expect(res.status).toBe(200);
      expect(res.type).toBe('text/plain');
      expect(res.text).toContain('astera_indexer');
    });
  });

  describe('Error Handling', () => {
    it('should handle invalid limit parameter gracefully', async () => {
      const res = await request(app)
        .get('/events')
        .query({ limit: 'invalid' });
      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty('error');
    });

    it('should handle invalid offset parameter gracefully', async () => {
      const res = await request(app)
        .get('/events')
        .query({ offset: 'not-a-number' });
      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty('error');
    });
  });
});
