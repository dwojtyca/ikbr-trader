import { it } from 'node:test';
import assert from 'node:assert/strict';
import { telegramRecoveryDestination } from './alert-recovery.js';
it('recovery destination binds numeric bot and canonical numeric recipient, never credential rotation', () => {
  assert.deepEqual(telegramRecoveryDestination('123:first', '-000456'), telegramRecoveryDestination('123:rotated', '-456'));
  assert.notDeepEqual(telegramRecoveryDestination('123:first', '-456'), telegramRecoveryDestination('124:first', '-456'));
  assert.notDeepEqual(telegramRecoveryDestination('123:first', '-456'), telegramRecoveryDestination('123:first', '456'));
  assert.match(telegramRecoveryDestination('123:private', '456')!.digest, /^[0-9a-f]{64}$/);
  for (const [token, recipient] of [[undefined, '123'], ['secret', '123'], ['123:secret', '@alias'], ['123:secret', '0'], ['123:secret', '1e3'], ['123:secret', '+123']]) assert.equal(telegramRecoveryDestination(token, recipient), null);
});

import type { Pool, PoolClient } from 'pg';
import { boundedAlertTransaction } from './alert-recovery-transaction.js';
it('late application continuation after deadline cannot issue another SQL statement or COMMIT', async () => {
  const queries: string[] = []; let destroyed = false, proceed!: () => void;
  const gate = new Promise<void>(resolve => { proceed = resolve; });
  const client = { query: async (config: { text: string }) => { queries.push(config.text); return { rows: [] }; }, release: (destroy: boolean) => { destroyed = destroy; } } as unknown as PoolClient;
  const pool = { idleCount: 1, totalCount: 1, options: { max: 1 }, connect: async () => client } as unknown as Pool;
  await assert.rejects(boundedAlertTransaction(pool, async db => { await gate; await db.query('SELECT late'); }, undefined, 'ALERT_RECOVERY'), /ALERT_RECOVERY_TIMEOUT/);
  assert.equal(destroyed, true); const before = [...queries]; proceed(); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(queries, before);
  assert.ok(!queries.includes('COMMIT')); assert.ok(!queries.includes('SELECT late'));
});
it('a late successful COMMIT response remains uncertain and cannot escape the bounded stage', async () => {
  let finish!: () => void, destroyed = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const client = { query: async (config: { text: string }) => { if (config.text === 'COMMIT') await gate; return { rows: [] }; }, release: (destroy: boolean) => { destroyed = destroy; } } as unknown as PoolClient;
  const pool = { idleCount: 1, totalCount: 1, options: { max: 1 }, connect: async () => client } as unknown as Pool;
  const started = performance.now();
  await assert.rejects(boundedAlertTransaction(pool, async () => 'must-not-return', undefined, 'ALERT_RECOVERY'), error => {
    assert.equal((error as { commitUnknown?: boolean }).commitUnknown, true); return true;
  });
  assert.ok(performance.now()-started < 2100); assert.equal(destroyed, true); finish(); await new Promise(resolve => setImmediate(resolve));
});
it('a shortened remaining turn budget bounds the final DB stage instead of granting another full stage', async () => {
  let release!: () => void, destroyed = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = { query: async () => ({ rows: [] }), release: (destroy: boolean) => { destroyed = destroy; } } as unknown as PoolClient;
  const pool = { idleCount: 1, totalCount: 1, options: { max: 1 }, connect: async () => client } as unknown as Pool;
  const start = performance.now();
  await assert.rejects(boundedAlertTransaction(pool, async db => { await gate; await db.query('SELECT late'); }, undefined, 'ALERT_RECOVERY', 50), /ALERT_RECOVERY_TIMEOUT/);
  assert.ok(performance.now()-start < 500); assert.equal(destroyed, true); release(); await new Promise(resolve => setImmediate(resolve));
});
