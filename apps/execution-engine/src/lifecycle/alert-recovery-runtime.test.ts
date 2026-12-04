import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { validateAlertRecoveryRuntime, type AlertRecoveryRuntime } from './alert-recovery-runtime.js';
import { RecoveryEvidenceError } from './alert-recovery.js';

const proof = { runId: 1, sessionId: 'process', generation: 4, validUntil: new Date(Date.now() + 10_000) };
const db = {} as PoolClient;
function fixture() {
  const context = { accountId: 'paper', configuredAccountId: 'paper', sessionId: 'process', generation: 4, connected: true, healthy: true };
  let validOwner = true, freshAccounting = true, currentProof = true, accountAllowed = true;
  let onTransaction = () => {};
  const owner = { assertCurrent: () => { if (!validOwner) throw new Error('SOURCE_OWNER_LOST'); },
    assertInTransaction: async (client: PoolClient) => { assert.equal(client, db); onTransaction(); } };
  const accounting = { captureRuntimeOwner: () => owner, assertCurrent: () => { if (!freshAccounting) throw new Error('EVIDENCE_STALE'); } };
  let source: typeof accounting | undefined = accounting;
  const runtime: AlertRecoveryRuntime = { context: () => context, accounting: () => source,
    captureCause: error => ({ name: error instanceof Error ? error.name : null, code: null, message: error instanceof Error ? error.message : null }),
    assertAccountAllowed: () => { if (!accountAllowed) throw new Error('ACCOUNT_NOT_ALLOWED'); },
    notification: { isCurrent: () => currentProof, eligible: async () => { throw new Error('must not fetch another proof'); } } };
  return { runtime, context, ownerLost: () => { validOwner = false; }, stale: () => { freshAccounting = false; },
    proofLost: () => { currentProof = false; }, accountDenied: () => { accountAllowed = false; },
    missing: () => { source = undefined; }, replacement: () => { source = { ...accounting }; },
    duringTransaction: (change: () => void) => { onTransaction = change; } };
}

test('recovery runtime requires current scoped accounting and rechecks after the owner transaction', async () => {
  const f = fixture();
  const permit = await validateAlertRecoveryRuntime(f.runtime, db, 'paper', proof);
  permit.assertCurrent();
  f.ownerLost();
  assert.throws(permit.assertCurrent, /recovery_accounting_owner_unavailable/);
  const raced = fixture();
  raced.duringTransaction(() => raced.context.generation++);
  await assert.rejects(validateAlertRecoveryRuntime(raced.runtime, db, 'paper', proof), /recovery_runtime_changed/);
});

test('recovery runtime never accepts missing, stale, replaced or mismatched evidence', async () => {
  const changes: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => f.missing(), f => f.stale(), f => f.ownerLost(), f => f.proofLost(), f => f.accountDenied(),
    f => { f.context.accountId = 'other'; }, f => { f.context.configuredAccountId = 'other'; },
    f => { f.context.sessionId = 'old'; }, f => { f.context.generation++; },
    f => { f.context.connected = false; }, f => { f.context.healthy = false; },
  ];
  for (const change of changes) {
    const f = fixture(); change(f);
    await assert.rejects(validateAlertRecoveryRuntime(f.runtime, db, 'paper', proof));
  }
  for (const change of [...changes, (f: ReturnType<typeof fixture>) => f.replacement()]) {
    const f = fixture();
    const permit = await validateAlertRecoveryRuntime(f.runtime, db, 'paper', proof);
    change(f);
    assert.throws(permit.assertCurrent);
  }
});

test('semantic evidence holds preserve the sanitized cause; database failures stay distinguishable', async () => {
  const f = fixture();
  f.runtime.captureCause = () => ({ name: 'Error', code: 'ORIGINAL_CODE', message: '[UKRYTO]' });
  f.stale();
  await assert.rejects(validateAlertRecoveryRuntime(f.runtime, db, 'paper', proof), error => {
    assert.ok(error instanceof RecoveryEvidenceError);
    assert.equal(error.message, 'recovery_accounting_evidence_unavailable');
    assert.deepEqual(error.diagnosticCause, { name: 'Error', code: 'ORIGINAL_CODE', message: '[UKRYTO]' });
    return true;
  });
  const database = fixture();
  const dbFailure = Object.assign(new Error('database connection lost'), { code: '08006' });
  database.duringTransaction(() => { throw dbFailure; });
  await assert.rejects(validateAlertRecoveryRuntime(database.runtime, db, 'paper', proof), error => error === dbFailure);
});
