/**
 * API route and metrics tests for the PostgreSQL-backed indexer using supertest.
 * Exercises the real Express apps (`createApiApp` and `createMetricsApp`) against
 * `MockPgPool` with zero SQLite dependency (#1872).
 */

import request from 'supertest';
import { Express } from 'express';
import { createApiApp, createMetricsApp } from './api';
import {
  runMigrations,
  storeEvents,
  upsertPoolHistory,
  upsertAnalyticsSummary,
} from './db';
import { MockPgPool } from './mock-pg-pool';
import { IndexedEvent } from './parser';

function makeEvent(overrides: Partial<IndexedEvent> = {}): IndexedEvent {
  return {
    id: 'evt-1',
    contractId: 'TEST_CONTRACT',
    contractType: 'invoice',
    eventType: 'created',
    topic: ['INVOICE', 'created'],
    value: ['INV-1000', 'GOWNER1', '5000', 'ipfs://meta', 1700000000, 'ACME Corp', 1705000000],
    actor: 'GOWNER1',
    ledgerSequence: 100,
    ledgerCloseAt: '2026-08-21T00:00:00Z',
    txHash: 'tx-1',
    createdAt: '2026-08-21T00:00:00Z',
    ...overrides,
  };
}

describe('Indexer API Routes (PostgreSQL)', () => {
  let mockPool: MockPgPool;
  let app: Express;
  let metricsApp: Express;

  beforeAll(async () => {
    mockPool = new MockPgPool();
    const pool = mockPool.asPool();

    await runMigrations(pool);
    await storeEvents(pool, [
      makeEvent({ id: 'evt-1', ledgerSequence: 100 }),
      makeEvent({
        id: 'evt-2',
        contractId: 'TEST_CONTRACT_123',
        eventType: 'paid',
        topic: ['INVOICE', 'paid'],
        value: ['INV-1000', 'GOWNER1', '5000', 'ipfs://meta', 1700000000, 'ACME Corp', 1705000000],
        ledgerSequence: 105,
      }),
      makeEvent({
        id: 'evt-3',
        contractId: 'POOL_CONTRACT',
        contractType: 'pool',
        eventType: 'lst_open',
        topic: ['pool', 'lst_open'],
        value: [7, 1000, 'GSELLER', 100, 500],
        ledgerSequence: 110,
      }),
    ]);
    await upsertPoolHistory(pool, 'USDC', {
      deposited: 100000,
      deployed: 75000,
      utilization: 75,
      defaultRate: 1.5,
    });
    await upsertAnalyticsSummary(pool, {
      tvl: 100000,
      volume: 50000,
      defaultRate: 1.5,
      activeInvoices: 4,
    });

    app = createApiApp(pool);
    metricsApp = createMetricsApp(pool);
  });

  describe('GET /health', () => {
    it('should return ok status with postgres backend', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.database).toBe('postgres');
      expect(res.body.timestamp).toBeDefined();
    });
  });

  describe('GET /events', () => {
    it('should return events with default limit and offset', async () => {
      const res = await request(app).get('/events');
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(3);
      expect(res.body.events[0].ledgerSequence).toBe(110);
    });

    it('should filter events by contract_id', async () => {
      const res = await request(app)
        .get('/events')
        .query({ contract_id: 'TEST_CONTRACT' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.events[0].contractId).toBe('TEST_CONTRACT');
    });

    it('should filter events by event_type', async () => {
      const res = await request(app)
        .get('/events')
        .query({ event_type: 'created' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.events[0].eventType).toBe('created');
    });

    it('should respect limit and offset query parameters', async () => {
      const res = await request(app)
        .get('/events')
        .query({ limit: '1', offset: '1' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.events[0].ledgerSequence).toBe(105);
    });
  });

  describe('GET /events/contract/:contractId', () => {
    it('should return events for specific contract', async () => {
      const res = await request(app).get('/events/contract/TEST_CONTRACT_123');
      expect(res.status).toBe(200);
      expect(res.body.contractId).toBe('TEST_CONTRACT_123');
      expect(res.body.count).toBe(1);
    });
  });

  describe('GET /events/type/:eventType', () => {
    it('should return events of specific type', async () => {
      const res = await request(app).get('/events/type/paid');
      expect(res.status).toBe(200);
      expect(res.body.eventType).toBe('paid');
      expect(res.body.count).toBe(1);
    });
  });

  describe('GET /ledger/latest', () => {
    it('should return latest ledger sequence from Postgres', async () => {
      const res = await request(app).get('/ledger/latest');
      expect(res.status).toBe(200);
      expect(res.body.latestLedger).toBe(110);
    });
  });

  describe('GET /pool/:token/utilization-history & rate-history', () => {
    it('should return utilization history for token', async () => {
      const res = await request(app).get('/pool/USDC/utilization-history');
      expect(res.status).toBe(200);
      expect(res.body.token).toBe('USDC');
      expect(res.body.history).toHaveLength(1);
      expect(res.body.history[0].utilization).toBe(75);
    });

    it('should return rate history for token', async () => {
      const res = await request(app).get('/pool/USDC/rate-history');
      expect(res.status).toBe(200);
      expect(res.body.token).toBe('USDC');
      expect(res.body.rateHistory[0].defaultRate).toBe(1.5);
    });
  });

  describe('GET /analytics/summary', () => {
    it('should return analytics summary from Postgres', async () => {
      const res = await request(app).get('/analytics/summary');
      expect(res.status).toBe(200);
      expect(res.body.latest.tvl).toBe(100000);
      expect(res.body.latest.volume).toBe(50000);
      expect(res.body.latest.defaultRate).toBe(1.5);
      expect(res.body.latest.activeInvoices).toBe(4);
    });
  });

  describe('GET /invoices/search', () => {
    it('should search indexed invoices by query string and status', async () => {
      const res = await request(app)
        .get('/invoices/search')
        .query({ q: 'ACME', status: 'paid' });
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.invoices[0].id).toBe('INV-1000');
      expect(res.body.invoices[0].status).toBe('Paid');
    });
  });

  describe('GET /secondary-market/listings/open & /metrics', () => {
    it('should return open listings from indexed events', async () => {
      const res = await request(app).get('/secondary-market/listings/open');
      expect(res.status).toBe(200);
      expect(res.body.listingIds).toEqual([7]);
    });

    it('should return Prometheus metrics backed by Postgres gauges', async () => {
      const res = await request(metricsApp).get('/metrics');
      expect(res.status).toBe(200);
      expect(res.text).toContain('astera_indexer_latest_ledger 110');
      expect(res.text).toContain('astera_indexer_events_total 3');
    });
  });

  describe('Error Handling', () => {
    it('should reject invalid limit parameter', async () => {
      const res = await request(app).get('/events').query({ limit: 'invalid' });
      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty('error');
    });

    it('should reject invalid offset parameter', async () => {
      const res = await request(app).get('/events').query({ offset: 'not-a-number' });
      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty('error');
    });
  });
});
