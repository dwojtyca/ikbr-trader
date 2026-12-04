import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";

// Clock notifications must leave the shared pool and account locks available for exits.
export async function boundedAlertTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>, beforeCommit?: () => void, prefix = "ACCOUNTING_CLOCK_RECOVERY_ALERT", budgetMs = 1750): Promise<T> {
  const budget = Math.min(1750, Math.floor(budgetMs));
  if (!Number.isFinite(budget) || budget <= 0) throw new Error(`${prefix}_TIMEOUT`);
  const deadline = performance.now() + budget;
  if (pool.idleCount === 0 && pool.totalCount >= (pool.options.max ?? 10)) throw new Error(`${prefix}_BUSY`);
  let client: PoolClient | undefined, expired = false, released = false, committing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = (destroy: boolean) => { if (client && !released) { released = true; client.release(destroy); } };
  const check = () => {
    const remaining = Math.floor(deadline - performance.now());
    if (expired || released || remaining <= 0) throw new Error(`${prefix}_TIMEOUT`);
    return remaining;
  };
  const operation = async () => {
    client = await pool.connect();
    if (expired || performance.now() >= deadline) { dispose(true); throw new Error(`${prefix}_TIMEOUT`); }
    const query = client.query.bind(client);
    const bounded = new Proxy(client, { get(target, key) {
      if (key !== 'query') return Reflect.get(target, key);
      return async (text: string, values?: unknown[]) => {
        let remaining = check();
        // Server cancellation bounds SQL work, not merely its response wait.
        if (text !== 'BEGIN') {
          const configure = { text: "SELECT set_config('statement_timeout',$1,true)", values: [String(Math.max(1, remaining - 25))], query_timeout: remaining };
          await query(configure); remaining = check();
        }
        const config = { text, values, query_timeout: remaining };
        const result = await query(config); check(); return result;
      };
    } });
    await bounded.query('BEGIN');
    await bounded.query("SELECT set_config('lock_timeout','100ms',true),set_config('idle_in_transaction_session_timeout',$1,true)", [String(check())]);
    const result = await work(bounded);
    // Execute deferred work while statement cancellation can still roll back the transaction.
    await bounded.query('SET CONSTRAINTS ALL IMMEDIATE');
    check(); beforeCommit?.(); check(); committing = true;
    await bounded.query('COMMIT'); check(); dispose(false); return result;
  };
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true; dispose(true); reject(new Error(`${prefix}_TIMEOUT`));
      }, budget);
    })]);
  } catch (error) {
    // Destroying the session rolls back unfinished work. A lost COMMIT response remains unknown.
    expired = true; dispose(true);
    if (committing && error instanceof Error) Object.assign(error, { commitUnknown: true });
    throw error;
  } finally { clearTimeout(timer); }
}

