import type { PoolClient } from 'pg';
import type { AccountingRuntimeOwner } from '../accounting/source-runtime.js';
import type { NotificationEligibility, NotificationProof } from './notification-checkpoint.js';
import { RecoveryEvidenceError } from './alert-recovery.js';

export interface AlertRecoveryRuntime {
  context(): { accountId: string | null; configuredAccountId: string | null; sessionId: string; generation: number; connected: boolean; healthy: boolean };
  assertAccountAllowed(): void;
  accounting(): { captureRuntimeOwner(): AccountingRuntimeOwner; assertCurrent(): void } | undefined;
  notification: NotificationEligibility;
  captureCause(error: unknown): { name: string | null; code: string | number | null; message: string | null } | null;
}

export async function validateAlertRecoveryRuntime(runtime: AlertRecoveryRuntime, db: PoolClient, accountId: string, proof: NotificationProof): Promise<{ assertCurrent(): void }> {
  const check = <T>(reason: string, operation: () => T): T => {
    try { return operation(); }
    catch (error) { throw new RecoveryEvidenceError(reason, runtime.captureCause(error)); }
  };
  const accounting = runtime.accounting();
  if (!accounting) throw new RecoveryEvidenceError('recovery_accounting_unavailable', null);
  const owner = check('recovery_accounting_owner_unavailable', () => accounting.captureRuntimeOwner());
  const assertCurrent = () => {
    check('recovery_account_not_allowed', () => runtime.assertAccountAllowed());
    const current = runtime.context();
    if (!current.connected || !current.healthy || current.accountId !== accountId || current.configuredAccountId !== accountId ||
      current.sessionId !== proof.sessionId || current.generation !== proof.generation || runtime.accounting() !== accounting ||
      !runtime.notification.isCurrent(accountId, proof)) throw new RecoveryEvidenceError('recovery_runtime_changed', null);
    check('recovery_accounting_owner_unavailable', () => owner.assertCurrent());
    check('recovery_accounting_evidence_unavailable', () => accounting.assertCurrent());
  };
  assertCurrent();
  try { await owner.assertInTransaction(db); }
  catch (error) {
    if (error instanceof Error && /^ACCOUNTING_[A-Z_]+$/.test(error.message))
      throw new RecoveryEvidenceError('recovery_accounting_owner_unavailable', runtime.captureCause(error));
    throw error;
  }
  assertCurrent();
  return { assertCurrent };
}
