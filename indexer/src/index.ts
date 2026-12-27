#!/usr/bin/env node
/**
 * Astera Soroban Event Indexer
 *
 * Subscribes to Stellar Horizon event streams for Astera contract events,
 * parses them, and stores them in PostgreSQL (`DATABASE_URL`) for querying.
 */

import { Horizon } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { parseEvents } from './parser';
import {
  initDb,
  redactDatabaseUrl,
  storeEvents,
  getLatestLedger,
  upsertPoolHistory,
  upsertAnalyticsSummary,
  recomputeSmeRiskSignals,
} from './db';
import { startApiServer, startMetricsServer } from './api';
import { findReorgFrom, initReorgTables, rewindCursor, rollbackFrom } from './reorg';
import { runBackfill } from './backfill';

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
const CONTRACT_IDS = (process.env.CONTRACT_IDS || '').split(',').filter(Boolean);
const POLLING_INTERVAL_MS = parseInt(process.env.POLLING_INTERVAL_MS || '5000', 10);
const API_PORT = parseInt(process.env.API_PORT || '3001', 10);
const METRICS_PORT = parseInt(process.env.METRICS_PORT || '9091', 10);
const DATABASE_URL = process.env.DATABASE_URL || '';

function parseBackfillArgs(argv: string[]): { startLedger: number; endLedger: number | null } | null {
  const idx = argv.indexOf('--backfill');
  if (idx !== -1 && argv[idx + 1]) {
    const startLedger = parseInt(argv[idx + 1], 10);
    const toIdx = argv.indexOf('--to');
    const endLedger = toIdx !== -1 && argv[toIdx + 1] ? parseInt(argv[toIdx + 1], 10) : null;
    if (Number.isInteger(startLedger) && startLedger > 0) {
      return { startLedger, endLedger: endLedger && Number.isInteger(endLedger) ? endLedger : null };
    }
  }
  if (process.env.BACKFILL_START_LEDGER) {
    const startLedger = parseInt(process.env.BACKFILL_START_LEDGER, 10);
    const endLedger = process.env.BACKFILL_END_LEDGER
      ? parseInt(process.env.BACKFILL_END_LEDGER, 10)
      : null;
    if (Number.isInteger(startLedger) && startLedger > 0) {
      return { startLedger, endLedger: endLedger && Number.isInteger(endLedger) ? endLedger : null };
    }
  }
  return null;
}

async function main() {
  if (!DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  console.log('[Astera Indexer] Starting...');
  console.log(`[Astera Indexer] Horizon: ${HORIZON_URL}`);
  console.log(`[Astera Indexer] Contracts: ${CONTRACT_IDS.join(', ') || '(none)'}`);
  console.log(`[Astera Indexer] PostgreSQL: ${redactDatabaseUrl(DATABASE_URL)}`);

  // Initialize PostgreSQL pool and run SQL migrations
  const pool = await initDb(DATABASE_URL);
  await initReorgTables(pool);

  const shutdown = async () => {
    console.log('\n[Astera Indexer] Shutting down...');
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  const backfill = parseBackfillArgs(process.argv.slice(2));
  if (backfill) {
    try {
      await runBackfill(pool, {
        horizonUrl: HORIZON_URL,
        contractIds: CONTRACT_IDS,
        startLedger: backfill.startLedger,
        endLedger: backfill.endLedger,
      });
    } finally {
      await pool.end();
    }
    return;
  }

  // Start API server
  startApiServer(pool, API_PORT);
  // Start Metrics server
  startMetricsServer(pool, METRICS_PORT);

  // Start polling
  await pollLoop(pool);
}

async function pollLoop(pool: Pool) {
  let cursor = await getLatestLedger(pool);
  console.log(`[Astera Indexer] Starting from ledger: ${cursor || 'latest'}`);

  while (true) {
    try {
      const horizon = new Horizon.Server(HORIZON_URL);
      const response: any = await horizon
        .effects()
        .cursor(cursor || '')
        .order('asc')
        .call();

      const events = parseEvents(response.records || []).filter(
        (e) => CONTRACT_IDS.length === 0 || CONTRACT_IDS.includes(e.contractId),
      );

      // Verify the chain before storing anything from this page. A reorg rolls back the
      // affected ledgers and rewinds the cursor so they are indexed again from the canonical
      // chain (#1958).
      const reorgFrom = await findReorgFrom(
        pool,
        horizon,
        events.map((e) => e.ledgerSequence),
      );
      if (reorgFrom !== null) {
        await rollbackFrom(pool, reorgFrom);
        cursor = rewindCursor(reorgFrom);
        await new Promise((resolve) => setTimeout(resolve, POLLING_INTERVAL_MS));
        continue;
      }

      if (events.length > 0) {
        await storeEvents(pool, events);
        console.log(`[Astera Indexer] Stored ${events.length} events`);
        const lastEvent = events[events.length - 1];
        cursor = lastEvent.ledgerSequence?.toString() || cursor;

        if (events.some((event) => event.contractType === 'invoice')) {
          await recomputeSmeRiskSignals(pool, new Date().toISOString());
        }

        const numericValue = (event: any, keys: string[]): number => {
          if (!event?.value || typeof event.value !== 'object') return 0;
          for (const key of keys) {
            if (typeof event.value[key] === 'number') return event.value[key];
            if (typeof event.value[key] === 'string') {
              const parsed = Number(event.value[key]);
              if (Number.isFinite(parsed)) return parsed;
            }
          }
          return 0;
        };

        const deposited = events.reduce(
          (sum, event) => sum + numericValue(event, ['deposited', 'totalDeposited', 'tvl']),
          0,
        );
        const deployed = events.reduce(
          (sum, event) => sum + numericValue(event, ['deployed', 'totalDeployed']),
          0,
        );
        const utilization = deposited > 0 ? Math.min(100, (deployed / deposited) * 100) : 0;
        const defaultCount = events.filter((event) =>
          event.eventType.toLowerCase().includes('default'),
        ).length;
        const defaultRate = events.length > 0 ? (defaultCount / events.length) * 100 : 0;
        const activeInvoices = events.filter((event) =>
          /invoice|fund|verify|create/i.test(event.eventType),
        ).length;
        const volume = events.reduce(
          (sum, event) => sum + numericValue(event, ['amount', 'volume', 'value']),
          0,
        );

        if (CONTRACT_IDS.length > 0) {
          await upsertPoolHistory(pool, CONTRACT_IDS[0], {
            deposited,
            deployed,
            utilization,
            defaultRate,
          });
        }
        await upsertAnalyticsSummary(pool, { tvl: deposited, volume, defaultRate, activeInvoices });
      }

      // Check if there are more pages
      if (response.records && response.records.length > 0) {
        const lastRecord = response.records[response.records.length - 1];
        cursor = lastRecord.paging_token || cursor;
      }

      await new Promise((resolve) => setTimeout(resolve, POLLING_INTERVAL_MS));
    } catch (error) {
      console.error('[Astera Indexer] Error polling:', error);
      await new Promise((resolve) => setTimeout(resolve, POLLING_INTERVAL_MS * 2));
    }
  }
}

main().catch((err) => {
  console.error('[Astera Indexer] Fatal error:', err);
  process.exit(1);
});
