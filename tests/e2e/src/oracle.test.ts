/**
 * The drawdown breaker is a control action, not a log line: the pause is
 * persisted before the decision is recorded, its failure is fatal, and a
 * failed decision insert can neither skip nor undo it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestEnv } from './helpers/env';
import { fakeHoldDelegate } from './helpers/fake-holds';
import { USDC, budget, fakeTraderEnv } from './helpers/fake-trader-env';

setupTestEnv();

const HOUR = 3_600_000;

async function policy() {
  const { DEFAULT_PARAMS, runTraderPolicy } = await import('../src/agents/trader-policy');
  return { params: DEFAULT_PARAMS, run: runTraderPolicy };
}

/** A 40 USDC loss on 1 000 USDC: 4%, past the 3% limit. */
const breached = () => fakeTraderEnv({ budget: async () => budget({ availableRaw: 1_000n * USDC }), closedPnl: [-40n * USDC] });

test('the pause is persisted before the decision is recorded', async () => {
  const { params, run } = await policy();
  const env = breached();
  const order: string[] = [];
  const { pause, recordDecision } = env;
  env.pause = async (d) => { order.push('pause'); await pause(d); };
  env.recordDecision = async (d) => { order.push(`decision:${d.kind}`); await recordDecision(d); };
  await run(env, params);
  assert.deepEqual(order, ['pause', 'decision:DRAWDOWN_PAUSE']);
  assert.equal(env.pauses[0].pauseUntil!.getTime(), env.clock.now().getTime() + 4 * HOUR);
  assert.equal(env.buys.length, 0);
});

test('a failed decision insert neither loses the pause nor fails the cycle', async () => {
  const { params, run } = await policy();
  const env = breached();
  env.recordDecision = async () => { throw new Error('enum value not migrated'); };
  await run(env, params);
  assert.equal(env.pauses.length, 1);
  assert.equal(env.buys.length, 0);
});

test('a pause that cannot be persisted fails the cycle closed', async () => {
  const { params, run } = await policy();
  const env = breached();
  env.pause = async () => { throw new Error('agent_controls unavailable'); };
  await assert.rejects(run(env, params), /agent_controls unavailable/);
  assert.equal(env.decisions.length, 0, 'no decision claims a pause that was not stored');
  assert.equal(env.buys.length, 0);
  assert.ok(!env.calls.includes('openPositions') && !env.calls.includes('candidateMarkets'), 'nothing runs after the breaker');
});

test('TREASURY_READ_FAILED warns even when the decision insert fails, and vice versa', async () => {
  const { params, run } = await policy();
  const noBudget = { budget: async () => { throw new Error('rpc unreachable'); } };

  const a = fakeTraderEnv(noBudget);
  a.recordDecision = async () => { throw new Error('lock timeout'); };
  await run(a, params);
  assert.equal(a.warnings[0].action, 'TREASURY_READ_FAILED');
  assert.match(String(a.warnings[0].data.error), /rpc unreachable/);

  const b = fakeTraderEnv(noBudget);
  b.warn = async () => { throw new Error('agent_logs down'); };
  await run(b, params);
  assert.equal(b.decisions[0].kind, 'TREASURY_READ_FAILED');
});

test('production: agent_controls is paused and listeners fire with the decision and log tables down', async () => {
  const { params, run } = await policy();
  const { prisma } = await import('../src/lib/prisma');
  const { prodTraderEnv } = await import('../src/agents/trader-env');
  const controls = await import('../src/services/agent-controls.service');
  const p = prisma as any;

  const row: any = { scope: 'TRADER', paused: false, reason: null, source: null, pausedUntil: null, pausedBy: null, version: 0 };
  const down = async () => { throw new Error('insert failed'); };
  p.agentControlHold = fakeHoldDelegate();
  p.agentControl = { findMany: async () => [{ ...row }] };
  p.agentDecision = { upsert: down };
  p.agentLog = { create: down };
  p.$transaction = async (fn: any) => fn({
    $queryRawUnsafe: async () => [{ ...row }],
    agentControl: { update: async ({ data: { version: _v, ...data } }: any) => { Object.assign(row, data); row.version++; } },
    agentControlEvent: { create: async () => ({}) },
  });

  const fired: string[] = [];
  const off = controls.onAgentPaused((scope, source) => fired.push(`${scope}:${source}`));
  try {
    const now = new Date();
    const env = breached();
    const prod = prodTraderEnv();
    env.clock = { now: () => now, startOfDay: () => now };
    env.pause = prod.pause;
    env.recordDecision = prod.recordDecision;
    await run(env, params);

    assert.equal(row.paused, true);
    assert.equal(row.source, 'drawdown');
    assert.equal(row.pausedUntil.getTime(), now.getTime() + 4 * HOUR);
    assert.deepEqual(fired, ['TRADER:drawdown']);
    await assert.rejects(controls.assertAgentActive('TRADER'), (e: any) => e.code === 'AGENT_PAUSED');
  } finally {
    off();
  }
});

test('production: recordDecision has no side effects', async () => {
  const { prisma } = await import('../src/lib/prisma');
  const { prodTraderEnv } = await import('../src/agents/trader-env');
  const p = prisma as any;
  const writes: string[] = [];
  p.agentDecision = { upsert: async () => { writes.push('decision'); } };
  p.agentLog = { create: async () => { writes.push('log'); } };
  p.$transaction = async () => { writes.push('transaction'); };
  await prodTraderEnv().recordDecision({
    cycleId: 'cyc_1', kind: 'DRAWDOWN_PAUSE', reasonCode: 'DRAWDOWN_LIMIT',
    data: { drawdownPct: 0.04, dailyLoss: 40, dailyLossRaw: '400000000', pauseUntil: new Date().toISOString() },
  });
  assert.deepEqual(writes, ['decision']);
});

test('backtest: a pause skips cycles for 4 h, across UTC midnight, like production', async () => {
  const { runBacktest } = await import('../src/backtest/engine');
  const { DEFAULT_PARAMS } = await import('../src/agents/trader-policy');
  const start = Date.UTC(2026, 9, 1, 21);
  const ran: number[] = [];
  const report = await runBacktest(
    { events: [], signals: [], forecasts: [] },
    {
      from: new Date(start).toISOString(), to: new Date(start + 6 * HOUR).toISOString(), stepMinutes: 60,
      bankrollRaw: 1_000n * USDC, maxTradeRaw: 500n * USDC, maxMarketRaw: 500n * USDC, maxDailyRaw: 500n * USDC,
      forecaster: 'prior', seed: 1, params: DEFAULT_PARAMS,
    } as any,
    {
      impacts: ['reset'],
      policy: async (env) => {
        const now = env.clock.now();
        ran.push((now.getTime() - start) / HOUR);
        if (ran.length === 2) { // 22:00: pause until 02:00
          await env.pause({ isPaused: true, drawdownPct: 0.04, dailyLoss: 40, dailyLossRaw: 40n * USDC, pauseUntil: new Date(now.getTime() + 4 * HOUR) });
        }
      },
    },
  );
  assert.deepEqual(ran, [0, 1, 5, 6], 'nothing runs at 23:00, 00:00 or 01:00; the cycle at 02:00 does');
  assert.equal(report.runs.reset!.summary.drawdownPauses, 1);
});
