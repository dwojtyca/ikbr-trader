import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { LifecycleTransport } from './lifecycle-alerts.js';
import type { NotificationEligibility, NotificationProof } from './notification-checkpoint.js';
import { boundedAlertTransaction } from './alert-recovery-transaction.js';

export interface RecoveryDestination { version: 1; digest: string }
export function telegramRecoveryDestination(token?: string, recipient?: string): RecoveryDestination | null {
  const bot = token?.match(/^([1-9][0-9]*):[^\s:]+$/)?.[1];
  if (!bot || !recipient || !/^-?[0-9]+$/.test(recipient.trim())) return null;
  const chat = BigInt(recipient.trim()).toString();
  if (chat === '0') return null;
  return { version: 1, digest: hash(JSON.stringify({ version: 1, provider: 'telegram', bot: BigInt(bot).toString(), recipient: chat })) };
}
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function recoveryCoverageSql(outbox: string, fault: string): string {
  // Aliases are source constants, never user input. Current readiness remains an independent gate.
  return `EXISTS(SELECT 1 FROM lifecycle_alert_recovery_members rm
    JOIN lifecycle_alert_recovery_batches rb ON rb.id=rm.batch_id AND rb.account_id=rm.account_id
    JOIN lifecycle_alert_recovery_dispositions rd ON rd.batch_id=rb.id AND rd.manifest_hash=rb.manifest_hash AND rd.payload_hash=rb.payload_hash AND rd.destination_digest=rb.destination_digest
    WHERE rm.outbox_id=${outbox}.id AND rm.fault_id=${fault}.id AND rm.account_id=${outbox}.account_id AND rm.account_id=${fault}.account_id
    AND rm.fingerprint=lifecycle_alert_original_fingerprint(${outbox}.id)
    AND rb.status='COVERED' AND rb.acknowledged_at IS NOT NULL AND rb.provider_message_id IS NOT NULL
    AND NOT ${fault}.active AND ${fault}.original_proposal_id IS NULL AND ${fault}.code IN ('BROKER_STATE_STALE','SUPERVISOR_FAILURE')
    AND EXISTS(SELECT 1 FROM lifecycle_alert_recovery_attempts ra WHERE ra.batch_id=rb.id AND ra.status='DELIVERED' AND ra.provider_message_id=rb.provider_message_id AND ra.destination_digest=rb.destination_digest))`;
}
export interface AlertRecoveryStatus {
  pending: number; unknown: number; exhausted: number; acknowledged: number; covered: number; conflicts: number;
  batches: Array<{ batchId: string; status: string; memberCount: number; attempts: number; holdReason: string | null; nextAttemptAt: Date }>;
}
export const alertRecoveryTotalsSql = `SELECT
      COALESCE(sum(member_count) FILTER(WHERE status IN ('PENDING','SENDING','FAILED') AND (attempts<3 OR status='SENDING')),0)::int AS pending,
      COALESCE(sum(member_count) FILTER(WHERE status='UNKNOWN' AND attempts<3),0)::int AS unknown,
      COALESCE(sum(member_count) FILTER(WHERE status IN ('UNKNOWN','FAILED') AND attempts=3),0)::int AS exhausted,
      COALESCE(sum(member_count) FILTER(WHERE status='ACKNOWLEDGED_PENDING_VALIDATION'),0)::int AS acknowledged,
      (SELECT count(*)::int FROM lifecycle_alert_recovery_members cm JOIN lifecycle_alert_recovery_batches cb ON cb.id=cm.batch_id
        JOIN lifecycle_alert_outbox co ON co.id=cm.outbox_id JOIN lifecycle_faults cf ON cf.id=cm.fault_id
        WHERE cb.account_id=$1 AND cb.status='COVERED' AND ${recoveryCoverageSql('co', 'cf')}) AS covered,
      (SELECT count(*)::int FROM lifecycle_alert_recovery_members cm JOIN lifecycle_alert_recovery_batches cb ON cb.id=cm.batch_id
        JOIN lifecycle_alert_outbox co ON co.id=cm.outbox_id JOIN lifecycle_faults cf ON cf.id=cm.fault_id
        WHERE cb.account_id=$1 AND cb.status='COVERED' AND NOT (${recoveryCoverageSql('co', 'cf')})) AS conflicts
      FROM lifecycle_alert_recovery_batches WHERE account_id=$1`;
export const alertRecoveryBatchesSql = `SELECT b.id,b.status,b.member_count,b.attempts,
      CASE WHEN b.status='COVERED' AND EXISTS(SELECT 1 FROM lifecycle_alert_recovery_members cm
        JOIN lifecycle_alert_outbox co ON co.id=cm.outbox_id JOIN lifecycle_faults cf ON cf.id=cm.fault_id
        WHERE cm.batch_id=b.id AND NOT (${recoveryCoverageSql('co', 'cf')})) THEN 'recovery_member_conflict' ELSE b.hold_reason END AS hold_reason,b.next_attempt_at
      FROM lifecycle_alert_recovery_batches b WHERE b.account_id=$1 ORDER BY (b.status<>'COVERED') DESC,b.created_at DESC,b.id LIMIT 50`;
export async function readAlertRecoveryStatus(pool: Pool, accountId: string): Promise<AlertRecoveryStatus> {
  return boundedAlertTransaction(pool, async db => {
    const totals = (await db.query(alertRecoveryTotalsSql, [accountId])).rows[0];
    const rows = await db.query(alertRecoveryBatchesSql, [accountId]);
    return { ...totals, batches: rows.rows.map(r => ({ batchId: r.id, status: r.status, memberCount: r.member_count, attempts: r.attempts, holdReason: r.hold_reason, nextAttemptAt: r.next_attempt_at })) };
  }, undefined, 'ALERT_RECOVERY');
}
export interface AlertRecoveryDependencies {
  notification: NotificationEligibility;
  processId: string;
  validateEvidence(db: PoolClient, accountId: string, proof: NotificationProof): Promise<{ assertCurrent(): void } | { holdReason: string }>;
  onSourceDrift(accountId: string): Promise<void>;
  captureCause(error: unknown): RecoveryEvidenceCause | null;
}
type Batch = { id: string; account_id: string; destination_digest: string; status: string; payload: string; payload_hash: string; manifest_hash: string; canonical_manifest: string; member_count: number; attempts: number; lease_token: string | null; due: boolean; expired: boolean };
type Member = { outbox_id: string; fault_id: string; fingerprint: string; resolved_at: Date; first_observed_at: Date };
type Claim = { accountId: string; batchId: string; token: string; payload: string; destination: string };
class RecoveryHold extends Error {}
export interface RecoveryEvidenceCause { name: string | null; code: string | number | null; message: string | null }
export class RecoveryEvidenceError extends RecoveryHold {
  constructor(readonly holdReason: string, readonly diagnosticCause: RecoveryEvidenceCause | null) { super(holdReason); }
}

export class ResolvedAlertRecovery {
  private cursor = 0;
  private readonly uncertain = new Set<string>();
  private readonly reasons = new Map<string, string>();
  private readonly causes = new Map<string, RecoveryEvidenceCause | null>();
  constructor(private readonly pool: Pool, private readonly deps: AlertRecoveryDependencies) {}
  holdReason(accountId: string): string | null { return this.reasons.get(accountId) ?? null; }
  holdCause(accountId: string): RecoveryEvidenceCause | null { return this.causes.get(accountId) ?? null; }
  private destination(transport: LifecycleTransport): string {
    const d = transport.recoveryDestination;
    if (!transport.enabled) throw new RecoveryHold('recovery_transport_disabled');
    if (d?.version !== 1 || !/^[0-9a-f]{64}$/.test(d.digest)) throw new RecoveryHold('recovery_destination_unsupported');
    return d.digest;
  }
  private async evidence(db: PoolClient, accountId: string): Promise<{ proof: NotificationProof; assertCurrent(): void }> {
    const health = (await db.query(`SELECT
      EXISTS(SELECT 1 FROM lifecycle_faults WHERE account_id=$1 AND active) AS faults,
      EXISTS(SELECT 1 FROM reconciliation_holds WHERE account_id=$1 AND active) AS holds,
      EXISTS(SELECT 1 FROM lifecycle_alert_workers w JOIN lifecycle_alert_outbox o ON o.account_id=w.account_id AND o.probe_process_id=w.process_id
        WHERE w.account_id=$1 AND w.process_id=$2 AND w.transport_enabled AND w.heartbeat_at BETWEEN clock_timestamp()-interval '15 seconds' AND clock_timestamp() AND o.status='DELIVERED') AS worker`, [accountId, this.deps.processId])).rows[0];
    if (health.faults) throw new RecoveryHold('recovery_active_fault');
    if (health.holds) throw new RecoveryHold('recovery_reconciliation_hold');
    if (!health.worker) throw new RecoveryHold('recovery_worker_probe_unverified');
    const proof = await this.deps.notification.eligible(db, accountId, true);
    if (!proof || !this.deps.notification.isCurrent(accountId, proof)) throw new RecoveryHold('recovery_flat_checkpoint_unavailable');
    const extra = await this.deps.validateEvidence(db, accountId, proof);
    if ('holdReason' in extra) throw new RecoveryHold(extra.holdReason);
    return { proof, assertCurrent: () => {
      if (!this.deps.notification.isCurrent(accountId, proof)) throw new RecoveryHold('recovery_source_changed');
      extra.assertCurrent();
    } };
  }
  private async verifyMembers(db: PoolClient, b: Batch): Promise<void> {
    const conflict = await db.query(`SELECT 1 FROM lifecycle_alert_recovery_members m
      JOIN lifecycle_alert_outbox o ON o.id=m.outbox_id JOIN lifecycle_faults f ON f.id=m.fault_id
      WHERE m.batch_id=$1 AND (m.fingerprint IS DISTINCT FROM lifecycle_alert_original_fingerprint(o.id)
      OR o.fault_id<>f.id OR f.account_id<>m.account_id OR o.account_id<>m.account_id OR f.active OR f.resolved_at IS NULL
      OR f.original_proposal_id IS NOT NULL OR f.code NOT IN ('BROKER_STATE_STALE','SUPERVISOR_FAILURE')
      OR o.status NOT IN ('UNKNOWN','FAILED') OR o.attempts<>3 OR o.lease_token IS NOT NULL OR o.lease_expires_at IS NOT NULL) LIMIT 1`, [b.id]);
    if (conflict.rowCount) throw new RecoveryHold('recovery_member_conflict');
    if (hash(b.payload) !== b.payload_hash || hash(b.canonical_manifest) !== b.manifest_hash) throw new RecoveryHold('recovery_payload_conflict');
  }
  async runTurn(accountIds: readonly string[], transport: LifecycleTransport): Promise<void> {
    const turnDeadline = performance.now() + 8500;
    const accounts = [...new Set(accountIds)].sort();
    if (!accounts.length) return;
    const accountId = accounts[this.cursor++ % accounts.length];
    this.causes.delete(accountId);
    let destination: string;
    try { destination = this.destination(transport); }
    catch (error) { this.reasons.set(accountId, (error as Error).message); return; }
    let currentCheck: (() => void) | undefined;
    let postCommitCheck: (() => void) | undefined;
    let claim: Claim | null;
    try {
      claim = await boundedAlertTransaction(this.pool, async db => {
        if (!(await db.query('SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS acquired', [`snap:${accountId}`])).rows[0]?.acquired) throw new RecoveryHold('recovery_account_busy');
        // This account-serialized read is also the readback after an uncertain COMMIT.
        const rows = await db.query<Batch>(`SELECT *,next_attempt_at<=clock_timestamp() AS due,lease_expires_at<=clock_timestamp() AS expired
          FROM lifecycle_alert_recovery_batches WHERE account_id=$1 AND status<>'COVERED' ORDER BY created_at,id LIMIT 1 FOR UPDATE`, [accountId]);
        if (this.uncertain.has(accountId)) return null;
        let b = rows.rows[0];
        if (b && b.destination_digest !== destination) throw new RecoveryHold('recovery_destination_changed');
        if (b?.status === 'SENDING') {
          if (b.expired) {
            await db.query(`UPDATE lifecycle_alert_recovery_attempts SET status='UNKNOWN',ended_at=clock_timestamp(),error_code='lease_expired' WHERE batch_id=$1 AND lease_token=$2 AND status='SENDING'`, [b.id, b.lease_token]);
            await db.query(`UPDATE lifecycle_alert_recovery_batches SET status='UNKNOWN',lease_token=NULL,lease_expires_at=NULL,hold_reason='recovery_delivery_unknown',next_attempt_at=clock_timestamp()+($2::int*interval '1 second') WHERE id=$1`, [b.id, b.attempts === 1 ? 5 : 15]);
          }
          return null;
        }
        if (b && b.status !== 'ACKNOWLEDGED_PENDING_VALIDATION' && (b.attempts >= 3 || !b.due)) return null;
        await db.query('SAVEPOINT recovery_evidence');
        try {
          const evidence = await this.evidence(db, accountId);
          const proof = evidence.proof;
          currentCheck = () => { if (this.destination(transport) !== destination) throw new RecoveryHold('recovery_destination_changed'); evidence.assertCurrent(); };
          postCommitCheck = currentCheck;
          if (b) await this.verifyMembers(db, b);
          if (!b) {
            const members = await db.query<Member>(`SELECT o.id AS outbox_id,f.id AS fault_id,lifecycle_alert_original_fingerprint(o.id) AS fingerprint,f.resolved_at,f.first_observed_at
              FROM lifecycle_alert_outbox o JOIN lifecycle_faults f ON f.id=o.fault_id
              WHERE o.account_id=$1 AND f.account_id=$1 AND NOT f.active AND f.resolved_at IS NOT NULL AND f.original_proposal_id IS NULL
              AND f.code IN ('BROKER_STATE_STALE','SUPERVISOR_FAILURE') AND o.status IN ('UNKNOWN','FAILED') AND o.attempts=3
              AND o.lease_token IS NULL AND o.lease_expires_at IS NULL
              AND NOT EXISTS(SELECT 1 FROM lifecycle_alert_recovery_members m WHERE m.outbox_id=o.id)
              ORDER BY o.id LIMIT 50 FOR UPDATE OF o,f`, [accountId]);
            if (!members.rowCount) return null;
            const id = randomUUID(), items = members.rows;
            const from = new Date(Math.min(...items.map(m => m.first_observed_at.getTime()))).toISOString();
            const to = new Date(Math.max(...items.map(m => m.resolved_at.getTime()))).toISOString();
            const payload = `Odzyskiwanie powiadomień ${id}\nKonto ${accountId}. Rozwiązane incydenty: ${items.length}. Okres: ${from} – ${to}.\n${items.map(m => `LF-${m.fault_id}/O-${m.outbox_id}`).join(', ')}\nDostarczenie historycznych powiadomień pozostaje niepewne. To odzyskanie obowiązku powiadomienia, nie aktywacja handlu.`;
            const payloadHash = hash(payload);
            const manifest = JSON.stringify({ version: 1, batchId: id, accountId, destinationDigest: destination, payloadHash,
              processId: this.deps.processId, checkpointId: proof.runId, sessionId: proof.sessionId, generation: proof.generation,
              members: items.map(m => ({ outboxId: m.outbox_id, faultId: m.fault_id, fingerprint: m.fingerprint, resolvedAt: m.resolved_at.toISOString() })) });
            await db.query(`INSERT INTO lifecycle_alert_recovery_batches(id,account_id,version,destination_digest,canonical_manifest,manifest_hash,payload,payload_hash,creation_process_id,creation_checkpoint_id,creation_session_id,creation_generation,member_count)
              VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [id, accountId, destination, manifest, hash(manifest), payload, payloadHash, this.deps.processId, proof.runId, proof.sessionId, proof.generation, items.length]);
            await db.query(`INSERT INTO lifecycle_alert_recovery_members(batch_id,account_id,outbox_id,fault_id,fingerprint,resolved_at)
              SELECT $1,$2,x.outbox_id,x.fault_id,x.fingerprint,x.resolved_at FROM jsonb_to_recordset($3::jsonb) AS x(outbox_id bigint,fault_id bigint,fingerprint text,resolved_at timestamptz)`, [id, accountId, JSON.stringify(items)]);
            b = { id, account_id: accountId, destination_digest: destination, canonical_manifest: manifest, manifest_hash: hash(manifest), payload, payload_hash: payloadHash, member_count: items.length, attempts: 0, status: 'PENDING', lease_token: null, due: true, expired: false };
          }
          if (b.status === 'ACKNOWLEDGED_PENDING_VALIDATION') {
            await db.query(`INSERT INTO lifecycle_alert_recovery_dispositions(batch_id,manifest_hash,payload_hash,destination_digest,checkpoint_id,process_id,session_id,generation) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [b.id, b.manifest_hash, b.payload_hash, destination, proof.runId, this.deps.processId, proof.sessionId, proof.generation]);
            await db.query("UPDATE lifecycle_alert_recovery_batches SET status='COVERED',hold_reason=NULL WHERE id=$1", [b.id]);
            return null;
          }
          const token = randomUUID(), attempt = b.attempts + 1;
          await db.query(`UPDATE lifecycle_alert_recovery_batches SET status='SENDING',attempts=$2,lease_token=$3,lease_expires_at=clock_timestamp()+interval '15 seconds',hold_reason=NULL WHERE id=$1`, [b.id, attempt, token]);
          await db.query(`INSERT INTO lifecycle_alert_recovery_attempts(batch_id,attempt_number,lease_token,destination_digest,status) VALUES($1,$2,$3,$4,'SENDING')`, [b.id, attempt, token, destination]);
          return { accountId, batchId: b.id, token, payload: b.payload, destination };
        } catch (error) {
          if (!(error instanceof RecoveryHold)) throw error;
          currentCheck = undefined; postCommitCheck = undefined;
          await db.query('ROLLBACK TO SAVEPOINT recovery_evidence');
          this.reasons.set(accountId, error.message);
          if (error instanceof RecoveryEvidenceError) this.causes.set(accountId, error.diagnosticCause);
          if (rows.rows[0]) await db.query('UPDATE lifecycle_alert_recovery_batches SET hold_reason=$2 WHERE id=$1', [rows.rows[0].id, error.message]);
          return null;
        }
      }, () => currentCheck?.(), 'ALERT_RECOVERY');
      this.uncertain.delete(accountId);
      if (postCommitCheck) {
        try { postCommitCheck(); this.reasons.delete(accountId); this.causes.delete(accountId); }
        catch (error) {
          this.reasons.set(accountId, error instanceof RecoveryEvidenceError ? error.holdReason : 'recovery_source_changed');
          if (error instanceof RecoveryEvidenceError) this.causes.set(accountId, error.diagnosticCause);
          await this.deps.onSourceDrift(accountId).catch(() => undefined); return;
        }
      }
    } catch (error) {
      if ((error as { commitUnknown?: boolean }).commitUnknown) this.uncertain.add(accountId);
      this.reasons.set(accountId, error instanceof RecoveryHold ? error.message : 'recovery_database_unavailable');
      if (error instanceof RecoveryEvidenceError) this.causes.set(accountId, error.diagnosticCause);
      else if (!(error instanceof RecoveryHold)) this.causes.set(accountId, this.deps.captureCause(error));
      return;
    }
    if (!claim) return;
    // The durable claim is committed before the provider call. No late DB callback can send.
    let result: Awaited<ReturnType<LifecycleTransport['send']>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.destination(transport) !== claim.destination) return;
      result = await Promise.race([transport.send(claim.payload), new Promise<Awaited<ReturnType<LifecycleTransport['send']>>>(resolve => {
        timer = setTimeout(() => resolve({ status: 'UNKNOWN', errorCode: 'transport_timeout' }), Math.max(0, Math.min(5000, turnDeadline - performance.now())));
      })]);
    } catch { result = { status: 'UNKNOWN', errorCode: 'provider_request_uncertain' }; }
    finally { clearTimeout(timer); }
    if (result.status === 'DELIVERED' && (!/^[1-9][0-9]*$/.test(result.messageId) || !Number.isSafeInteger(Number(result.messageId)))) result = { status: 'UNKNOWN', errorCode: 'provider_invalid_ack' };
    try {
      await boundedAlertTransaction(this.pool, async db => {
        if (!(await db.query('SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS acquired', [`snap:${accountId}`])).rows[0]?.acquired) throw new RecoveryHold('recovery_account_busy');
        const row = (await db.query<{ attempts: number }>(`SELECT attempts FROM lifecycle_alert_recovery_batches WHERE id=$1 AND account_id=$2 AND status='SENDING' AND lease_token=$3 AND lease_expires_at>clock_timestamp() FOR UPDATE`, [claim!.batchId, accountId, claim!.token])).rows[0];
        if (!row) return;
        const message = result.status === 'DELIVERED' ? result.messageId : null;
        const error = result.status === 'DELIVERED' ? null : result.errorCode;
        await db.query(`UPDATE lifecycle_alert_recovery_attempts SET status=$3,ended_at=clock_timestamp(),provider_message_id=$4,error_code=$5 WHERE batch_id=$1 AND lease_token=$2 AND status='SENDING'`, [claim!.batchId, claim!.token, result.status, message, error]);
        // Destination drift does not erase the acknowledgement to the originally bound destination.
        const drift = transport.recoveryDestination?.digest !== claim!.destination;
        await db.query(`UPDATE lifecycle_alert_recovery_batches SET status=$2,lease_token=NULL,lease_expires_at=NULL,provider_message_id=$3,
          acknowledged_at=CASE WHEN $3::text IS NOT NULL THEN clock_timestamp() ELSE NULL END,hold_reason=$4,next_attempt_at=clock_timestamp()+($5::int*interval '1 second') WHERE id=$1`,
        [claim!.batchId, message ? 'ACKNOWLEDGED_PENDING_VALIDATION' : result.status, message, drift ? 'recovery_destination_changed' : message ? 'recovery_validation_pending' : error, row.attempts === 1 ? 5 : 15]);
      }, undefined, 'ALERT_RECOVERY', turnDeadline - performance.now());
    } catch (error) {
      if ((error as { commitUnknown?: boolean }).commitUnknown) this.uncertain.add(accountId);
      this.reasons.set(accountId, 'recovery_completion_unknown');
      if (!(error instanceof RecoveryHold)) this.causes.set(accountId, this.deps.captureCause(error));
    }
  }
}
