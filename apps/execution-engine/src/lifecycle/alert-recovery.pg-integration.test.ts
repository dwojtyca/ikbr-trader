import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { runMigrations } from '../migrations.js';
import { ExecutionRepository } from '../repository.js';
import { EntryControlStore } from '../entry-control.js';
import { validateAlertRecoveryRuntime } from './alert-recovery-runtime.js';
import { LifecycleNotificationCheckpoint, type NotificationContext } from './notification-checkpoint.js';
import { flatNotificationSnapshot } from './notification-checkpoint-test-fixture.js';
import { LifecycleAlertStore, LifecycleAlertWorker, type LifecycleTransport } from './lifecycle-alerts.js';
import { ResolvedAlertRecovery, telegramRecoveryDestination, readAlertRecoveryStatus } from './alert-recovery.js';

const connection = process.env.TEST_POSTGRES_URL;
async function fixture(count = 22) {
  const name = `recovery_${randomUUID().replaceAll('-', '')}`, url = new URL(connection!); url.pathname = '/postgres';
  const admin = new Pool({ connectionString: url.toString() }); await admin.query(`CREATE DATABASE ${name}`); url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString() }); await runMigrations(pool);
  let context: NotificationContext = { accountId: 'PAPER', sessionId: 'session', generation: 1, connected: true };
  let evidenceHold: string | null = null, drift = 0;
  const checkpoint = new LifecycleNotificationCheckpoint(pool, new ExecutionRepository(pool), () => context);
  const store = new LifecycleAlertStore(pool, checkpoint);
  const accounting = { captureRuntimeOwner: () => ({ assertCurrent() { if (evidenceHold === 'ACCOUNTING_SOURCE_OWNER_LOST') throw Error(evidenceHold); }, assertInTransaction: async (db: PoolClient) => { await db.query('SELECT 1'); } }),
    assertCurrent() { if (evidenceHold) throw Error(evidenceHold); } };
  const makeRecovery = (processId = 'p') => new ResolvedAlertRecovery(pool, { notification: checkpoint, processId,
    validateEvidence: (db, accountId, proof) => validateAlertRecoveryRuntime({
      notification: checkpoint, context: () => ({ ...context, configuredAccountId: 'PAPER', healthy: evidenceHold !== 'recovery_observer_unhealthy' }),
      accounting: () => evidenceHold === 'ACCOUNTING_SOURCE_UNCONFIGURED' ? undefined : accounting,
      assertAccountAllowed() { if (evidenceHold === 'recovery_account_unconfirmed') throw Error(evidenceHold); },
      captureCause: error => ({ name: error instanceof Error ? error.name : null, code: null, message: error instanceof Error ? error.message : null }),
    }, db, accountId, proof),
    onSourceDrift: async accountId => { drift++; await store.recordRecoveryDrift(accountId); },
    captureCause: error => ({ name: error instanceof Error ? error.name : null, code: error && typeof error === 'object' && 'code' in error ? String(error.code) : null, message: error instanceof Error ? error.message : null }) });
  const recovery = makeRecovery();
  const entryControls = new EntryControlStore(pool); await entryControls.adopt('PAPER', false);

  const sent: string[] = [];
  let send: LifecycleTransport['send'] = async () => ({ status: 'DELIVERED', messageId: '123' });
  const transport: LifecycleTransport & { recoveryDestination: ReturnType<typeof telegramRecoveryDestination> } = { enabled: true,
    recoveryDestination: telegramRecoveryDestination('123:secret', '-000456'), send: async text => { sent.push(text); return send(text); } };
  const worker = new LifecycleAlertWorker(store, transport, { accountIds: ['PAPER'], processId: 'p', recovery });
  async function seedProof() {
    const snapshot = flatNotificationSnapshot(context.accountId, context.sessionId, context.generation);
    await pool.query(`INSERT INTO broker_snapshot_syncs(account_id,session_id,observed_at,complete,generation) VALUES($1,$2,clock_timestamp(),true,1)
      ON CONFLICT(account_id) DO UPDATE SET session_id=EXCLUDED.session_id,observed_at=EXCLUDED.observed_at,complete=true,generation=1`, [context.accountId, context.sessionId]);
    const run = Number((await pool.query(`INSERT INTO reconciliation_runs(account_id,session_id,status,position_generation) VALUES($1,$2,'RUNNING',1) RETURNING id`, [context.accountId, context.sessionId])).rows[0].id);
    const sources = Object.fromEntries(['sessionBefore','positions','openOrders','executions','completedOrders','sessionAfter'].map(k => [k, snapshot.capturedAt.toISOString()]));
    await checkpoint.publish(snapshot, { accountId: context.accountId, sessionId: context.sessionId, sessionStartedAt: new Date(), safetyMarginMs: 100, sourceTimeoutMs: 8000, abortSignal: new AbortController().signal, reconciliationRunId: run, positionGeneration: 1 }, snapshot.capturedAt, sources);
    await pool.query(`UPDATE reconciliation_runs SET status='CLEAN',completed_at=clock_timestamp(),snapshot_complete=true,broker_snapshot=$2::jsonb,source_coverage=$3::jsonb WHERE id=$1`, [run, JSON.stringify(snapshot), JSON.stringify(snapshot.sourceCoverage)]);
  }
  for (let i = 0; i < count; i++) {
    const fault = (await pool.query(`INSERT INTO lifecycle_faults(account_id,code,active,resolved_at,first_observed_at,last_observed_at)
      VALUES('PAPER',$1,false,'2026-11-26T14:00:00Z','2026-11-25T10:00:00Z','2026-11-26T13:00:00Z') RETURNING id`, [i % 2 ? 'SUPERVISOR_FAILURE' : 'BROKER_STATE_STALE'])).rows[0].id;
    const outbox = (await pool.query(`INSERT INTO lifecycle_alert_outbox(account_id,fault_id,status,attempts,last_error_code)
      VALUES('PAPER',$1,'UNKNOWN',3,$2) RETURNING id`, [fault, i < 20 ? 'lease_expired' : 'provider_request_uncertain'])).rows[0].id;
    for (let a = 1; a <= 3; a++) await pool.query(`INSERT INTO lifecycle_alert_delivery_attempts(outbox_id,attempt_number,lease_token,status,ended_at,error_code) VALUES($1,$2,$3,'UNKNOWN',clock_timestamp(),$4)`, [outbox, a, randomUUID(), i < 20 ? 'lease_expired' : 'provider_request_uncertain']);
  }
  await seedProof(); await store.startWorkerSession('PAPER', 'p');
  await worker.triggerNow(); // Real production worker sends and confirms the current-process probe first.
  sent.length = 0;
  return { pool, store, recovery, checkpoint, transport, worker, sent, seedProof, makeRecovery, entryControls,
    get context() { return context; }, set context(v: NotificationContext) { context = v; },
    set evidenceHold(v: string | null) { evidenceHold = v; }, set send(v: LifecycleTransport['send']) { send = v; }, get drift() { return drift; },
    async debt() { const db = await pool.connect(); try { await db.query('BEGIN'); await db.query("SELECT pg_advisory_xact_lock(hashtext('snap:PAPER')::bigint)"); return await store.entryFailure(db, 'PAPER', 'p'); } finally { await db.query('ROLLBACK'); db.release(); } },
    async original() { return (await pool.query(`SELECT jsonb_build_object('f',(SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM lifecycle_faults f),'o',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM lifecycle_alert_outbox o WHERE fault_id IS NOT NULL),'a',(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM lifecycle_alert_delivery_attempts a JOIN lifecycle_alert_outbox o ON o.id=a.outbox_id WHERE o.fault_id IS NOT NULL))::text AS audit`)).rows[0].audit; },
    async batch() { return (await pool.query('SELECT * FROM lifecycle_alert_recovery_batches ORDER BY created_at,id')).rows; },
    async close() { await worker.stop(); await pool.end(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); } };
}

describe('resolved alert recovery PostgreSQL', { skip: !connection }, () => {
  it('production checkpoint and worker cover exactly 22 preserved UNKNOWN incidents after one acknowledged summary and fresh validation', async () => {
    const f = await fixture(); try {
      const pause = await f.entryControls.read('PAPER');
      const original = await f.original(); assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
      await f.worker.triggerNow();
      assert.equal(f.sent.length, 1); assert.match(f.sent[0], /Rozwiązane incydenty: 22/); assert.match(f.sent[0], /nie aktywacja handlu/);
      assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION');
      assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
      await f.worker.triggerNow(); assert.equal(f.sent.length, 1); assert.equal(await f.debt(), null);
      assert.equal(await f.original(), original); assert.equal((await readAlertRecoveryStatus(f.pool, 'PAPER')).covered, 22);
      assert.deepEqual(await f.entryControls.read('PAPER'), pause);
      await assert.rejects(f.entryControls.check({ accountId: 'PAPER', sessionId: 'p', entriesPaused: false, automationEnabled: true }, { assertCurrent() {}, alertFailure: (db, account, process) => f.store.entryFailure(db, account, process) }), /EXECUTION_ENTRIES_PAUSED/);
      await f.worker.triggerNow(); assert.equal(f.sent.length, 1);
      await f.store.recordFault({ accountId: 'PAPER', proposalId: null, code: 'BROKER_STATE_STALE', evidence: {} });
      assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed'); assert.equal((await f.batch()).length, 1);
    } finally { await f.close(); }
  });
  it('retains destination-bound acknowledgement during source change and activates later without resending', async () => {
    const f = await fixture(1); try {
      f.send = async () => { f.context = { ...f.context, generation: 2 }; return { status: 'DELIVERED', messageId: '9' }; };
      await f.worker.triggerNow(); await f.worker.triggerNow();
      assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION'); assert.equal(f.sent.length, 1);
      await f.seedProof(); await f.worker.triggerNow(); assert.equal((await f.batch())[0].status, 'COVERED'); assert.equal(f.sent.length, 1);
    } finally { await f.close(); }
  });
  it('destination changes hold the same acknowledged batch, token rotation for the same bot does not', async () => {
    const f = await fixture(1); try {
      const original = f.transport.recoveryDestination;
      f.send = async () => { f.transport.recoveryDestination = telegramRecoveryDestination('321:other', '-456'); return { status: 'DELIVERED', messageId: '9' }; };
      await f.worker.triggerNow(); await f.worker.triggerNow(); assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION');
      assert.equal(f.recovery.holdReason('PAPER'), 'recovery_destination_changed'); assert.equal(f.sent.length, 1);
      f.transport.recoveryDestination = telegramRecoveryDestination('123:rotated', '-456'); assert.deepEqual(f.transport.recoveryDestination, original);
      await f.worker.triggerNow(); assert.equal((await f.batch())[0].status, 'COVERED'); assert.equal(f.sent.length, 1);
    } finally { await f.close(); }
  });
  it('active/new faults, altered members and failed accounting ownership stop activation while preserving acknowledgement', async () => {
    for (const kind of ['fault', 'member', 'owner']) {
      const f = await fixture(1); try {
        f.send = async () => {
          if (kind === 'fault') await f.store.recordFault({ accountId: 'PAPER', proposalId: null, code: 'BROKER_STATE_STALE', evidence: {} });
          if (kind === 'member') await f.pool.query("UPDATE lifecycle_alert_outbox SET last_error_code='changed' WHERE fault_id IS NOT NULL");
          if (kind === 'owner') f.evidenceHold = 'ACCOUNTING_SOURCE_OWNER_LOST';
          return { status: 'DELIVERED', messageId: '9' };
        };
        await f.worker.triggerNow(); await f.recovery.runTurn(['PAPER'], f.transport);
        assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION'); assert.equal(f.sent.length, 1);
        assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
        assert.equal((await f.pool.query('SELECT * FROM lifecycle_alert_recovery_dispositions')).rowCount, 0);
      } finally { await f.close(); }
    }
  });
  it('rejects stale/future/incomplete/nonflat evidence and missing accounting before creating a batch', async () => {
    const f = await fixture(1); try {
      const corruptions = [
        "UPDATE lifecycle_notification_checkpoints SET acquisition_started_at=clock_timestamp()-interval '11 seconds'",
        "UPDATE lifecycle_notification_checkpoints SET captured_at=clock_timestamp()+interval '1 second'",
        "UPDATE lifecycle_notification_checkpoints SET snapshot=jsonb_set(snapshot,'{sourceCoverage}','{}')",
        "UPDATE lifecycle_notification_checkpoints SET snapshot=jsonb_set(snapshot,'{positions}','[{\"accountId\":\"PAPER\",\"conId\":\"1\",\"secType\":\"STK\",\"position\":1}]')",
        "UPDATE reconciliation_runs SET status='RUNNING'",
        "UPDATE lifecycle_alert_outbox SET status='FAILED' WHERE probe_process_id='p'",
      ];
      for (const sql of corruptions) {
        await f.pool.query(sql); await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch()).length, 0, sql);
        await f.pool.query("UPDATE lifecycle_alert_outbox SET status='DELIVERED' WHERE probe_process_id='p'"); await f.seedProof();
      }
      for (const code of ['ACCOUNTING_SOURCE_UNCONFIGURED', 'ACCOUNTING_EVIDENCE_STALE', 'ACCOUNTING_SOURCE_OWNER_LOST', 'recovery_observer_unhealthy', 'recovery_account_unconfirmed']) {
        f.evidenceHold = code; await f.recovery.runTurn(['PAPER'], f.transport); assert.ok(f.recovery.holdReason('PAPER')); assert.equal((await f.batch()).length, 0);
        if (code === 'ACCOUNTING_SOURCE_OWNER_LOST') { assert.equal(f.recovery.holdReason('PAPER'), 'recovery_accounting_owner_unavailable'); assert.equal(f.recovery.holdCause('PAPER')?.message, code); }
      }
      f.evidenceHold = null; f.context = { ...f.context, accountId: 'OTHER' }; await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch()).length, 0);
      assert.equal(f.sent.length, 0);
    } finally { await f.close(); }
  });
  it('excludes proposal-scoped, other-code and unexhausted faults from exact membership and admission coverage', async () => {
    const f = await fixture(4); try {
      const rows = (await f.pool.query('SELECT id FROM lifecycle_faults ORDER BY id')).rows;
      await f.pool.query('UPDATE lifecycle_faults SET original_proposal_id=123 WHERE id=$1', [rows[1].id]);
      await f.pool.query("UPDATE lifecycle_faults SET code='PROTECTION_GAP' WHERE id=$1", [rows[2].id]);
      await f.pool.query("UPDATE lifecycle_alert_outbox SET status='DELIVERED' WHERE fault_id=$1", [rows[3].id]);
      await f.recovery.runTurn(['PAPER'], f.transport); await f.recovery.runTurn(['PAPER'], f.transport);
      assert.equal((await f.batch())[0].member_count, 1); assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
      assert.equal((await readAlertRecoveryStatus(f.pool, 'PAPER')).covered, 1);
    } finally { await f.close(); }
  });
  it('concurrent workers retain one batch, exact immutable membership and one charged attempt', async () => {
    const f = await fixture(22); try {
      await Promise.all([f.recovery.runTurn(['PAPER'], f.transport), f.recovery.runTurn(['PAPER'], f.transport)]);
      assert.equal(f.sent.length, 1); assert.equal((await f.batch()).length, 1); assert.equal((await f.batch())[0].attempts, 1);
      const batch = (await f.batch())[0];
      await assert.rejects(f.pool.query("UPDATE lifecycle_alert_recovery_batches SET payload='tampered' WHERE id=$1", [batch.id]), /immutable|identity/);
      await assert.rejects(f.pool.query("UPDATE lifecycle_alert_recovery_members SET fingerprint=repeat('0',64) WHERE batch_id=$1", [batch.id]), /immutable/);
      await assert.rejects(f.pool.query('DELETE FROM lifecycle_alert_recovery_attempts WHERE batch_id=$1', [batch.id]), /immutable/);
    } finally { await f.close(); }
  });
  it('bounds chunks at 50 and never appends later members to a frozen batch', async () => {
    const f = await fixture(51); try {
      await f.worker.triggerNow(); let batches = await f.batch(); assert.equal(batches[0].member_count, 50);
      const manifest = batches[0].canonical_manifest;
      await f.worker.triggerNow(); await f.worker.triggerNow(); await f.worker.triggerNow();
      batches = await f.batch(); assert.deepEqual(batches.map(b => b.member_count), [50, 1]); assert.equal(batches[0].canonical_manifest, manifest);
      assert.equal(f.sent.length, 2); assert.equal(await f.debt(), null);
      f.transport.recoveryDestination = telegramRecoveryDestination('999:rotated', '-999'); assert.equal(await f.debt(), null);
      await f.pool.query("UPDATE lifecycle_alert_outbox SET last_error_code='changed-after-coverage' WHERE fault_id=(SELECT min(id) FROM lifecycle_faults)");
      assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
      const status = await readAlertRecoveryStatus(f.pool, 'PAPER');
      assert.equal(status.covered, 50); assert.equal(status.conflicts, 1);
      assert.equal(status.batches.find(b => b.batchId === batches[0].id)?.holdReason, 'recovery_member_conflict');
    } finally { await f.close(); }
  });
  it('unknown and failed sends consume exactly three attempts, delays persist, restart cannot replenish the budget', async () => {
    const f = await fixture(1); try {
      f.send = async () => ({ status: 'UNKNOWN', errorCode: 'provider_request_uncertain' });
      for (let attempt = 1; attempt <= 3; attempt++) {
        await f.worker.triggerNow(); const b = (await f.batch())[0]; assert.equal(b.attempts, attempt); assert.equal(b.status, 'UNKNOWN');
        const delay = b.next_attempt_at.getTime() - Date.now(); assert.ok(delay > (attempt === 1 ? 4000 : 14000));
        await f.worker.triggerNow(); assert.equal(f.sent.length, attempt);
        await f.pool.query("UPDATE lifecycle_alert_recovery_batches SET next_attempt_at=clock_timestamp()-interval '1 second'");
      }
      const restart = new LifecycleAlertWorker(f.store, f.transport, { accountIds: ['PAPER'], processId: 'p', recovery: f.makeRecovery() });
      await restart.start(); await restart.stop(); assert.equal(f.sent.length, 3); assert.equal((await f.batch()).length, 1);
      assert.equal((await readAlertRecoveryStatus(f.pool, 'PAPER')).exhausted, 1); assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
    } finally { await f.close(); }
  });
  it('ordinary due alerts and probes have priority over recovery', async () => {
    const f = await fixture(1); try {
      await f.store.recordFault({ accountId: 'PAPER', proposalId: 7, code: 'PROTECTION_GAP', evidence: {} });
      await f.worker.triggerNow(); assert.equal(f.sent.length, 1); assert.match(f.sent[0], /Lifecycle fault/); assert.equal((await f.batch()).length, 0);
    } finally { await f.close(); }
  });
  it('bounds contested locks, slow SQL and late pool acquisition without a send or durable mutation', async t => {
    const f = await fixture(1), held = await f.pool.connect(); try {
      await held.query('BEGIN'); await held.query("SELECT pg_advisory_xact_lock(hashtext('snap:PAPER')::bigint)");
      let start = performance.now(); await f.recovery.runTurn(['PAPER'], f.transport); assert.ok(performance.now() - start < 1000);
      await held.query('ROLLBACK');
      await f.pool.query(`CREATE FUNCTION slow_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5); RETURN NEW; END $$;
        CREATE TRIGGER slow_recovery BEFORE INSERT ON lifecycle_alert_recovery_batches FOR EACH ROW EXECUTE FUNCTION slow_recovery()`);
      start = performance.now(); await f.recovery.runTurn(['PAPER'], f.transport); assert.ok(performance.now() - start < 2100); assert.equal((await f.batch()).length, 0);
      await f.pool.query('DROP TRIGGER slow_recovery ON lifecycle_alert_recovery_batches');
      const connect = f.pool.connect.bind(f.pool) as () => Promise<PoolClient>; let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const mocked = t.mock.method(f.pool, 'connect', async () => { const client = await connect(); await gate; return client; });
      start = performance.now(); await f.recovery.runTurn(['PAPER'], f.transport); assert.ok(performance.now() - start < 2100);
      mocked.mock.restore(); release(); await new Promise(resolve => setImmediate(resolve));
      assert.equal((await f.batch()).length, 0); assert.equal(f.sent.length, 0); assert.equal(f.pool.waitingCount, 0);
    } finally { await held.query('ROLLBACK'); held.release(); await f.close(); }
  });
  it('lost activation COMMIT acknowledgement performs durable readback and preserves committed coverage without another send', async t => {
    const f = await fixture(1); try {
      await f.worker.triggerNow(); const connect = f.pool.connect.bind(f.pool) as () => Promise<PoolClient>;
      let lost = false;
      const mocked = t.mock.method(f.pool, 'connect', async () => {
        const client = await connect(), query = client.query.bind(client);
        return new Proxy(client, { get(target, key) { if (key !== 'query') return Reflect.get(target, key);
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(query, client, args);
            const arg = args[0] as string | { text: string };
            if ((typeof arg === 'string' ? arg : arg.text) === 'COMMIT' && !lost) { lost = true; throw Error('lost_commit_ack'); }
            return result;
          };
        } });
      });
      await f.recovery.runTurn(['PAPER'], f.transport); mocked.mock.restore();
      assert.equal(lost, true); assert.equal((await f.batch())[0].status, 'COVERED');
      assert.equal(f.recovery.holdReason('PAPER'), 'recovery_database_unavailable');
      assert.deepEqual(f.recovery.holdCause('PAPER'), { name: 'Error', code: null, message: 'lost_commit_ack' });
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal(f.sent.length, 1); assert.equal(await f.debt(), null);
      assert.equal((await f.pool.query('SELECT * FROM lifecycle_alert_recovery_dispositions')).rowCount, 1);
    } finally { await f.close(); }
  });
  it('a restart activates an existing acknowledgement without changing identity or sending again', async () => {
    const f = await fixture(1); try {
      await f.worker.triggerNow(); const before = (await f.batch())[0];
      f.context = { ...f.context, sessionId: 'restarted-session', generation: 2 }; await f.seedProof();
      const restart = new LifecycleAlertWorker(f.store, f.transport, { accountIds: ['PAPER'], processId: 'p2', recovery: f.makeRecovery('p2') });
      await restart.start(); assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION');
      await restart.triggerNow(); await restart.stop(); const after = (await f.batch())[0];
      assert.equal(after.status, 'COVERED'); assert.equal(after.id, before.id); assert.equal(after.canonical_manifest, before.canonical_manifest);
      assert.equal(after.attempts, 1); assert.equal(f.sent.filter(text => text.startsWith('Odzyskiwanie')).length, 1);
      assert.equal(f.sent.filter(text => text.includes('transport check')).length, 1);
    } finally { await f.close(); }
  });
  it('uncertain claim COMMIT charges the original batch without sending, expiry is fenced and subsequent retries retain identity', async t => {
    const f = await fixture(1); try {
      const connect = f.pool.connect.bind(f.pool) as () => Promise<PoolClient>; let dropped = false;
      const mocked = t.mock.method(f.pool, 'connect', async () => {
        const client = await connect(), query = client.query.bind(client);
        return new Proxy(client, { get(target, key) { if (key !== 'query') return Reflect.get(target, key);
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(query, client, args), arg = args[0] as string | { text: string };
            if ((typeof arg === 'string' ? arg : arg.text) === 'COMMIT' && !dropped) { dropped = true; throw Error('claim_commit_unknown'); }
            return result;
          };
        } });
      });
      await f.recovery.runTurn(['PAPER'], f.transport); mocked.mock.restore();
      const first = (await f.batch())[0]; assert.equal(first.status, 'SENDING'); assert.equal(first.attempts, 1); assert.equal(f.sent.length, 0);
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch())[0].status, 'SENDING');
      await f.pool.query("UPDATE lifecycle_alert_recovery_batches SET lease_expires_at=clock_timestamp()-interval '1 second'");
      const restart = f.makeRecovery(); await restart.runTurn(['PAPER'], f.transport);
      assert.equal((await f.batch())[0].status, 'UNKNOWN'); assert.equal(f.sent.length, 0);
      await f.pool.query("UPDATE lifecycle_alert_recovery_batches SET next_attempt_at=clock_timestamp()-interval '1 second'");
      await restart.runTurn(['PAPER'], f.transport); const after = (await f.batch())[0];
      assert.equal(after.id, first.id); assert.equal(after.attempts, 2); assert.equal(f.sent.length, 1);
      assert.deepEqual((await f.pool.query('SELECT status FROM lifecycle_alert_recovery_attempts ORDER BY attempt_number')).rows.map(r => r.status), ['UNKNOWN', 'DELIVERED']);
    } finally { await f.close(); }
  });
  it('late provider acknowledgement cannot complete an expired lease or activate coverage', async () => {
    const f = await fixture(1); try {
      f.send = async () => { await f.pool.query("UPDATE lifecycle_alert_recovery_batches SET lease_expires_at=clock_timestamp()-interval '1 second'"); return { status: 'DELIVERED', messageId: '8' }; };
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch())[0].status, 'SENDING');
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch())[0].status, 'UNKNOWN');
      assert.equal((await f.batch())[0].provider_message_id, null); assert.equal(await f.debt(), 'lifecycle_critical_delivery_unconfirmed');
    } finally { await f.close(); }
  });
  it('lost completion COMMIT retains its acknowledgement through bounded readback and does not resend', async t => {
    const f = await fixture(1); try {
      const connect = f.pool.connect.bind(f.pool) as () => Promise<PoolClient>; let commits = 0;
      const mocked = t.mock.method(f.pool, 'connect', async () => {
        const client = await connect(), query = client.query.bind(client);
        return new Proxy(client, { get(target, key) { if (key !== 'query') return Reflect.get(target, key);
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(query, client, args), arg = args[0] as string | { text: string };
            if ((typeof arg === 'string' ? arg : arg.text) === 'COMMIT' && ++commits === 2) throw Error('completion_commit_unknown');
            return result;
          };
        } });
      });
      await f.recovery.runTurn(['PAPER'], f.transport); mocked.mock.restore();
      assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION');
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch())[0].status, 'ACKNOWLEDGED_PENDING_VALIDATION');
      await f.recovery.runTurn(['PAPER'], f.transport); assert.equal((await f.batch())[0].status, 'COVERED'); assert.equal(f.sent.length, 1);
    } finally { await f.close(); }
  });
  it('deferred constraints time out before COMMIT without a late batch or send; bounded drift cannot retain account locks', async () => {
    const f = await fixture(1), held = await f.pool.connect(); try {
      await f.pool.query(`CREATE FUNCTION slow_deferred_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5); RETURN NEW; END $$;
        CREATE CONSTRAINT TRIGGER slow_deferred_recovery AFTER INSERT ON lifecycle_alert_recovery_batches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_deferred_recovery()`);
      let started = performance.now(); await f.recovery.runTurn(['PAPER'], f.transport); assert.ok(performance.now()-started < 2100);
      await f.pool.query('DROP TRIGGER slow_deferred_recovery ON lifecycle_alert_recovery_batches'); assert.equal((await f.batch()).length, 0); assert.equal(f.sent.length, 0);
      await held.query('BEGIN'); await held.query("SELECT pg_advisory_xact_lock(hashtext('snap:PAPER')::bigint)");
      started = performance.now(); await assert.rejects(f.store.recordRecoveryDrift('PAPER'), error => (error as {code?:string}).code === '55P03');
      assert.ok(performance.now()-started < 1000); await held.query('ROLLBACK');
      assert.equal((await f.store.readStatus('PAPER')).faults.filter(r => r.active).length, 0);
    } finally { await held.query('ROLLBACK'); held.release(); await f.close(); }
  });

});
