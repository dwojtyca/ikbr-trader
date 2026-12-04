import { observePostgresPoolErrors } from "@ikbr/shared/diagnostics";
import { BrokerSessionRecovery, readCurrentBrokerAccounts } from './broker-session-recovery.js';
import { LifecycleNotificationCheckpoint } from "./lifecycle/notification-checkpoint.js";
import { brokerDiagnosticPrivacy, type BrokerPhaseDiagnostics } from "./reconciliation/phase-diagnostics.js";
import { readPeriodicProof } from "./reconciliation/periodic-proof.js";
import { registerResearchPrepareRoute, registerStartupResearchPrepareRoute } from './research-prepare-route.js';
import { PaperPolicyAuthority, PaperPolicyConflict } from "./paper-policy-authority.js";
import { registerPaperPolicyControl } from "./paper-policy-control.js";
import { registerStockMarketRoutes } from "./stock-market-routes.js";
import { registerExecuteTicketRoute, sendSubmissionOutcome } from "./submission-routes.js";
import { buildInstrumentSessionIdentity } from "@ikbr/shared";
import { evaluateRoundTrip } from "./lifecycle/round-trip-evidence.js";
import { registerDiagnosticRoutes } from "./diagnostics/routes.js";
import { createDiagnosticReadModel } from "./diagnostics/read-model.js";
import { registerResearchAuditRoute } from "./research-audit-routes.js";
import { createResearchEntryValidator, assertResearchResumeAllowed } from "./research-entry-guard.js";
import { loadResearchManifest, ResearchStore, captureResearchSourceError } from "@ikbr/shared/instrument-research";
import { EntryControlStore, EntryControlError, registerEntryControlRoutes } from "./entry-control.js";
import { LifecycleObserverRepository, pinLifecycleEntryPolicy, assertLifecycleEntryDeadline } from "./lifecycle/observer-repository.js";
import { LifecycleObserver } from "./lifecycle/observer.js";
import { LifecycleAlertStore, LifecycleAlertWorker, createTelegramLifecycleTransport } from "./lifecycle/lifecycle-alerts.js";
import { ResolvedAlertRecovery } from "./lifecycle/alert-recovery.js";
import { validateAlertRecoveryRuntime } from "./lifecycle/alert-recovery-runtime.js";
import type { CloseContext } from "./lifecycle/close-types.js";
import { registerResearchOrderContextRoute, readContextReconciliation, type FreshAiRiskReader } from "./research-order-context.js";
import { adoptPaperEntryBudget } from "./paper-entry-budget.js";
import { readPaperDailyLoss, assessPaperDailyLoss } from "./paper-daily-loss.js";
import { ConfigurationMetadataClient } from "./configuration-metadata-client.js";
import { registerConfigurationMetadataRoutes } from "./configuration-metadata-routes.js";
import { createSessionEntryGuard } from "./session-entry-guard.js";
import { readZeroDayRows, evaluateZeroDay } from "./daily-loss-evidence.js";
import { CompletedOrdersClient } from "./reconciliation/completed-orders-client.js";
import { registerGpwRoutes } from "./gpw-routes.js";
import { WseMetadataClient } from "./wse-metadata-client.js";
import { isWseBound } from "./wse-market-rules.js";
import { shouldInvalidateExecutionFill } from "./execution-fill-invalidation.js";
import { registerFullCloseRoutes } from "./lifecycle/close-routes.js";
import { CloseConflict, CloseRepository } from "./lifecycle/close-repository.js";
import { FullCloseService } from "./lifecycle/close-service.js";
import { evaluateCloseEvidence } from "./lifecycle/close-evidence.js";
import { assessCloseRisk, validatePersistedClosePrepared } from "./lifecycle/close-risk.js";
import type { PreparedBrokerOrder } from "./tws-execution-client.js";
import { registerLifecycleRoutes } from "./lifecycle/routes.js";
import { registerCancelProposedRoute } from "./lifecycle/cancel-route.js";
import Fastify from "fastify";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { ProposedOrder, ProposedOrderStatus, SignalTicket, getSupportedStockCapability, type BoundInstrument } from "@ikbr/shared";
import { computeClientOrderHash } from "@ikbr/shared/client-order-hash";
import { config, tradingConfiguration } from "./config.js";
import { createTradingConfigurationRuntime, TradingConfigurationStore, readOriginalStockManagementInstrument, stockMetadataFromObservation } from "@ikbr/shared/trading-config";
import {
  DecisionActor,
  ExecutionRepository,
  OrderDecisionMetadata,
  OrderListFilters,
  type PositionGuardContext,
} from "./repository.js";
import { AccountSnapshot, TwsExecutionClient } from "./tws-execution-client.js";
import { AlertService } from "./alerts.js";
import {
  AuthFailureBurstTracker,
  getExecutionAuthContext,
  registerExecutionAuth,
} from "./auth.js";
import {
  EnvironmentGuardConfig,
  EnvironmentGuardError,
  assertActiveAccountAllowed,
  assertEnvironmentAllowsWrite,
  whitelistForEnvironment,
} from "./env-guard.js";
import { isWriteGuardExempt } from "./write-guard-exemptions.js";
import {
  evaluateReadiness,
  type PositionSnapshotHealthInput,
} from "./readiness.js";
import { RefreshCoordinator } from "./refresh-coordinator.js";
import { planDirectTicketDispatch } from "./direct-ticket-guard.js";
import { ReconciliationRepository } from "./reconciliation/repository.js";
import { ReconciliationRunner, type RunnerContext } from "./reconciliation/runner.js";
import { ReconciliationScheduler } from "./reconciliation/scheduler.js";
import { registerReconciliationRoutes } from "./reconciliation/routes.js";
import { buildReconciliationSubmissionGate } from "./reconciliation/submission-gate.js";
import { assessAiEntryRisk } from "./ai-entry-risk.js";
import { buildSubmissionApplicationService } from "./reconciliation/submission-service.js";
import { loadDurableReadiness } from "./reconciliation/durable-readiness.js";
import { IbBrokerReconciliationAdapter } from "./reconciliation/ib-broker-adapter.js";

import { loadAccountingSettings } from "./accounting/config.js";
import { AccountingSourceStore } from "./accounting/source-store.js";
import { AccountingSourceRuntime } from "./accounting/source-runtime.js";
import { initializeWithDatabaseRetry, drainShutdown, isDatabaseUnavailable } from "./startup-recovery.js";
import { withRuntimeOwnerPermit } from "./runtime-owner-permit.js";
import { AccountingSourceService } from "./accounting/source-service.js";
import { AccountingClockRecoveryCoordinator } from "./accounting/clock-recovery-coordinator.js";
import { accountingHash } from "./accounting/types.js";
import { registerAccountingRoutes } from "./accounting/routes.js";

function startupCause(error: unknown) {
  return captureResearchSourceError(error, { accountIds: [...config.allowedPaperAccounts, ...config.allowedLiveAccounts],
    secrets: Object.entries(process.env).filter(([key]) => /TOKEN|SECRET|PASSWORD|API_KEY|POSTGRES_URL/.test(key)).map(([, value]) => value ?? "") });
}
const app = Fastify({ logger: { level: config.LOG_LEVEL } });
const pool = new Pool({ connectionString: config.POSTGRES_URL, connectionTimeoutMillis: 2000,
  statement_timeout: 10000, query_timeout: 12000 });
observePostgresPoolErrors(pool, error => app.log.error({ cause: startupCause(error) }, "Operational database connection unavailable"));
const startupAbort = new AbortController();
const entryControls = new EntryControlStore(pool);
const lifecycleAlerts:LifecycleAlertStore = new LifecycleAlertStore(pool, { eligible: (db,account,resolving)=>notificationCheckpoint.eligible(db,account,resolving), isCurrent:(account,proof)=>notificationCheckpoint.isCurrent(account,proof) });
let lifecycleLocallyHealthy = false;
const configurationStore = new TradingConfigurationStore(pool);
const loadedResearch = loadResearchManifest(process.env, tradingConfiguration.loaded);
const researchStore = new ResearchStore(pool);
const researchIdentity = () => loadedResearch ? { configHash: loadedResearch.manifest.configHash, manifestHash: loadedResearch.manifestHash } : null;
const configurationRuntime = createTradingConfigurationRuntime({
  service: "execution-engine", loaded: tradingConfiguration.loaded, store: configurationStore,
  legacyAuthority: tradingConfiguration.authority, tradingEnabled: process.env.TRADING_ENABLED === "true",
});
const repo = new ExecutionRepository(pool, config.gpwWindow, config.aaplWindow, createSessionEntryGuard(id => instrumentBindingAuthority.getBoundInstrument(id)),
  () => tradingConfiguration.loaded.mode === "bundle" ? tradingConfiguration.loaded.effectiveHash : undefined,
  { policy: config.paperRunPolicy, exitMarginMinutes: (config.paperRunPolicy?.exitBeforeCloseMinutes ?? config.EXECUTION_EXIT_BEFORE_CLOSE_MINUTES), context: paperDailyContext, resolveManagement: async (order, db) => order.strategyAttribution
    ? readOriginalStockManagementInstrument(db, order.strategyAttribution) : configurationRuntime.resolveManagementInstrument(order.instrumentId!) },
  createResearchEntryValidator({ store: researchStore, loadedIdentity: researchIdentity }), {
    permit: lifecycleEntryPermit,
    pin: async (db, order, accountId) => {
      const bound = order.strategyAttribution ? await readOriginalStockManagementInstrument(db, order.strategyAttribution)
        : await configurationRuntime.resolveManagementInstrument(order.instrumentId!);
      if (!bound) throw new Error("LIFECYCLE_ENTRY_BINDING_UNAVAILABLE");
      const time = await db.query(`SELECT COALESCE((SELECT attempted_at FROM paper_entry_attempts WHERE proposed_order_id=$1),clock_timestamp()) AS attempted_at`, [order.id]);
      await pinLifecycleEntryPolicy(db, order, bound, accountId, new Date(time.rows[0].attempted_at), (config.paperRunPolicy?.exitBeforeCloseMinutes ?? config.EXECUTION_EXIT_BEFORE_CLOSE_MINUTES));
    },
    deadline: assertLifecycleEntryDeadline,
  });
const alerts = new AlertService(repo, app.log);
const reconRepo = new ReconciliationRepository(pool);
// Per-process identity for the PR13 submission claim. Combines
// the host name (helps operators correlate the claim with a
// machine) with a boot-time random suffix. This is observability
// only — safety comes from the atomic fencing marker
// (`execution_attempted_at` set in the same UPDATE as the claim),
// which permanently prevents a second broker submission for the
// same row regardless of any owner state or wall-clock time.
const EXECUTION_PROCESS_OWNER_ID = `execution-engine:${hostname()}:${randomUUID().slice(0, 8)}`;
// PR15 — sessionStartedAt drives the reconciliation executions
// windowStart baseline. Wall-clock capture at boot; safe to reuse
// for the entire process lifetime.
const EXECUTION_SESSION_STARTED_AT = new Date();
const configurationMetadata = new ConfigurationMetadataClient({ host: config.IB_SOCKET_HOST,
  port: config.IB_SOCKET_PORT, clientId: config.IB_CONFIG_METADATA_CLIENT_ID });
const wseMetadata = new WseMetadataClient({ host: config.IB_SOCKET_HOST,
  port: config.IB_SOCKET_PORT, clientId: config.IB_METADATA_CLIENT_ID });
const loadedAccounting = loadAccountingSettings({ path: config.EXECUTION_ACCOUNTING_SOURCE_PATH, sha256: config.EXECUTION_ACCOUNTING_SOURCE_SHA256,
  environment: config.IBKR_ENVIRONMENT, host: config.IB_SOCKET_HOST, port: config.IB_SOCKET_PORT, accountId: config.IBKR_ACCOUNT_ID,
  allowedAccounts: config.allowedPaperAccounts, timeZone: config.EXECUTION_BROKER_TIME_ZONE,
  clientIds: [config.EXECUTION_CLIENT_ID, config.INGESTION_CLIENT_ID, config.BACKTEST_INGESTION_CLIENT_ID, config.IBKR_ES_ACQUISITION_CLIENT_ID,
    config.IB_METADATA_CLIENT_ID, config.IB_COMPLETED_ORDERS_CLIENT_ID, config.IB_CONFIG_METADATA_CLIENT_ID, config.SESSION_SCHEDULE_CLIENT_ID] });
let accountingSource: AccountingSourceRuntime | undefined;
let lastBrokerFillObservedAt = 0;
const tws = new TwsExecutionClient(
  {
    host: config.IB_SOCKET_HOST,
    port: config.IB_SOCKET_PORT,
    clientId: config.EXECUTION_CLIENT_ID,
    securityType: config.defaultSecurityType,
    exchange: config.IB_EXCHANGE,
    primaryExchange: config.IB_PRIMARY_EXCHANGE,
    currency: config.IB_CURRENCY,
    executionTimeZone: config.EXECUTION_BROKER_TIME_ZONE,
    orderTimeoutMs: config.EXECUTION_ORDER_TIMEOUT_MS,
    submittedAutoCancelMs: config.EXECUTION_SUBMITTED_AUTO_CANCEL_MS,
    retryAsMktOnCode110: config.executionRetryAsMktOnCode110,
    fractionalSymbols: config.fractionalSymbols,
    blockOutsideUsRth: config.blockOutsideUsRth,
    usRthOpenBufferMin: config.EXECUTION_US_RTH_OPEN_BUFFER_MIN,
    usRthCloseBufferMin: config.EXECUTION_US_RTH_CLOSE_BUFFER_MIN,
    contractFallbackByConid: config.contractFallbackByConid,
    environment: config.IBKR_ENVIRONMENT,
    allowDirectTicket: config.allowDirectTicket,
  },
  (line) => app.log.info(line),
  (update) => {
    // Round-8 invariant: any broker-side event that COULD change
    // exposure MUST invalidate the position snapshot BEFORE the
    // local `applyBrokerStatusUpdate` transitions the row to
    // FILLED. Otherwise a concurrent write path could observe
    //   1. our old flat snapshot (complete=true, quantity=0),
    //   2. no active-intent block (row already FILLED),
    // and submit a duplicate entry.
    //
    // Ordering (async but sequential):
    //   a. `invalidatePositionSnapshot(accountId)` — awaited;
    //      sets `broker_snapshot_syncs.complete=false` under the
    //      account lock. Write path fail-closes as `incomplete`
    //      from THIS moment.
    //   b. `applyBrokerStatusUpdate(update)` — awaited; flips
    //      the local row to FILLED (releases active-intent).
    //   c. `refreshBrokerPositionSnapshot(accountId)` — fire-
    //      and-forget; fetches broker state and (via generation
    //      fence) marks `complete=true` if it's still the
    //      newest refresh. Failure leaves `complete=false` and
    //      readiness at 503.
    //
    // For non-FILLED updates the invalidation is skipped (they
    // do not release exposure).
    //
    // Round-9 account identity: `BrokerOrderStatusUpdate` does
    // NOT carry `accountId` (TWS `orderStatus` events are per-
    // orderId, not per-account). We use `lastActiveAccountId`
    // which enforces the SINGLE-ACTIVE-ACCOUNT invariant:
    // execution-engine has exactly one active account at any
    // time (see `ensureBrokerSession` + env-guard whitelist).
    // A reconnect that changes the active account resets this
    // state before any callback can fire, so a stale event from
    // a previous account CANNOT invalidate a different account's
    // snapshot.
    const status = String(update.status ?? "").toUpperCase();
    if (status === "FILLED") {
      lastBrokerFillObservedAt = Date.now();
      accountingSource?.observeOrderStatus(update);
    }
    void (async () => {
      try {
        if (status === "FILLED" && lastActiveAccountId !== null) {
          const { generation } = await repo.invalidatePositionSnapshot({
            accountId: lastActiveAccountId,
            sessionId: EXECUTION_PROCESS_OWNER_ID,
            observedAt: new Date(),
          });
          markSnapshotInvalidated(lastActiveAccountId, generation);
        }
        await repo.applyBrokerStatusUpdate(update);
        if (status === "FILLED" && lastActiveAccountId !== null) {
          void refreshBrokerPositionSnapshot(lastActiveAccountId).catch(() => {
            /* logged inside refreshBrokerPositionSnapshot */
          });
        }
      } catch (err) {
        app.log.warn(
          { update, err },
          "failed to apply broker order status update",
        );
      }
    })();
    if (
      status === "REJECTED" ||
      status === "INACTIVE" ||
      status === "CANCELLED" ||
      status === "APICANCELLED"
    ) {
      void alerts.record({
        severity:
          status === "REJECTED" || status === "INACTIVE" ? "error" : "warn",
        kind: "order_rejected",
        message: `Broker order ${update.brokerOrderId} reached terminal status ${status}`,
        payload: {
          brokerOrderId: update.brokerOrderId,
          status,
          message: update.message,
        },
      }).catch(error => app.log.error({ cause: startupCause(error) }, "Alert persistence unavailable"));
    }
    if (status === "FILLED") {
      void (async () => {
        try {
          const order = await repo.getProposedOrderByBrokerOrderId(
            String(update.brokerOrderId),
          );
          const effect = order?.positionEffect ?? "UNKNOWN";
          const action = effect === "CLOSE_OR_REDUCE" ? "EXIT" : "ENTRY";
          const arrow =
            order?.side === "BUY" ? "🟢" : order?.side === "SELL" ? "🔴" : "⚪";
          const msg =
            `${arrow} ${action} FILLED: ${order?.side ?? "?"} ${order?.quantity ?? "?"} ${order?.instrument ?? "?"}` +
            (order?.entry !== undefined ? ` @ ${order.entry}` : "") +
            (order?.strategy ? ` [${order.strategy}]` : "");
          await alerts.record({
            severity: "info",
            kind: "order_filled",
            message: msg,
            payload: {
              brokerOrderId: update.brokerOrderId,
              proposedOrderId: order?.id,
              instrument: order?.instrument,
              side: order?.side,
              positionEffect: effect,
              quantity: order?.quantity,
              entry: order?.entry,
              stop: order?.stop,
              takeProfit: order?.takeProfit,
              strategy: order?.strategy,
            },
          });
        } catch (err) {
          app.log.warn(
            { err, brokerOrderId: update.brokerOrderId },
            "failed to emit order_filled alert",
          );
        }
      })();
    }
  },
  (fill) => {
    lastBrokerFillObservedAt = Date.now();
    // Round-8: partial fills / executionDetails events also
    // change broker-side exposure. Invalidate BEFORE persisting
    // the fill record (so a write path racing this callback can
    // never observe a stale flat snapshot).
    //
    // Round-9 account identity: `fill.accountId` (when provided
    // by executionDetails) is the authoritative source. Fall
    // back to `lastActiveAccountId` only when the fill does NOT
    // carry an account. If the fill DOES carry an account and
    // it does NOT match `lastActiveAccountId`, log and SKIP —
    // an event from a different (or previous) account MUST NOT
    // invalidate the current active account's snapshot.
    const persist = async () => {
      try {
        const eventAccount = fill.accountId ?? lastActiveAccountId;
        const shouldApply =
          eventAccount !== null && eventAccount === lastActiveAccountId;
        if (!shouldApply && eventAccount !== null) {
          app.log.warn(
            {
              fillAccount: fill.accountId,
              currentActive: lastActiveAccountId,
            },
            "fill callback: account mismatch — skipping snapshot invalidation for the current active account",
          );
        }
        // Historical reqExecutions repeats known fills. Only exact persisted exposure duplicates may keep the generation.
        const invalidatesExposure = shouldApply && await shouldInvalidateExecutionFill(pool, fill).catch(() => true);
        if (invalidatesExposure && lastActiveAccountId !== null) {
          const { generation } = await repo.invalidatePositionSnapshot({
            accountId: lastActiveAccountId,
            sessionId: EXECUTION_PROCESS_OWNER_ID,
            observedAt: new Date(),
          });
          markSnapshotInvalidated(lastActiveAccountId, generation);
        }
        await repo.upsertBrokerExecutionFill(fill);
        if (invalidatesExposure && lastActiveAccountId !== null) {
          void refreshBrokerPositionSnapshot(lastActiveAccountId).catch(() => {
            /* logged inside refreshBrokerPositionSnapshot */
          });
        }
      } catch (err) {
        app.log.warn({ fill, err }, "failed to persist broker execution fill");
        throw err;
      }
    };
    if (accountingSource) accountingSource.observeExecution(fill, persist);
    else void persist().catch(() => undefined);
  },
  (report) => {
    lastBrokerFillObservedAt = Date.now();
    const persist = () => repo.applyBrokerCommissionReport(report);
    if (accountingSource) accountingSource.observeCommission(report, persist);
    else void persist().catch(err => app.log.warn({ err }, "failed to persist broker commission report"));
  },
  { resolveBoundInstrument: id => instrumentBindingAuthority.getBoundInstrument(id),
    resolveManagementInstrument: resolveOriginalManagementInstrument,
    loadStockMetadata,
    assertEntryAllowed: assertNewEntryAllowed,
    assertCancelAllowed: async () => {
      const session = await ensureBrokerSession();
      assertActiveAccountAllowed(envGuardConfig(), session.accountId, { requireKnownAccount: true });
    },
    ...(loadedAccounting ? { captureRuntimeOwner: () => {
      if (shuttingDown) throw new Error("EXECUTION_STOPPING");
      if (!accountingSource) throw new Error("ACCOUNTING_SOURCE_UNCONFIGURED");
      return accountingSource.captureRuntimeOwner();
    },
    withRuntimeOwnerPermit: (owner, send) => withRuntimeOwnerPermit(pool, owner, send) } : {}),
    onAccountingIngressFailure: (kind, raw) => accountingSource?.observeIngressFailure(kind, raw),
    loadWseMetadata: (bound, accountId) => wseMetadata.load(bound, accountId) },
);

const brokerDiagnostics:BrokerPhaseDiagnostics = {
  emit: event=>app.log.info({brokerPhase:event}, 'broker phase observation'),
  privacy: ()=>brokerDiagnosticPrivacy(process.env,config,lastActiveAccountId),
};
const notificationCheckpoint:LifecycleNotificationCheckpoint = new LifecycleNotificationCheckpoint(pool,repo,()=>lastActiveAccountId?{
  accountId:lastActiveAccountId,sessionId:EXECUTION_PROCESS_OWNER_ID,generation:tws.getConnectionGeneration(),connected:tws.isConnected(),
}:null);

if (loadedAccounting) accountingSource = new AccountingSourceRuntime(loadedAccounting.settings, loadedAccounting.sha256,
  (sourceSessionId, onOwnerLost) => new AccountingSourceService(
    new AccountingSourceStore(pool, accountingHash({ account: loadedAccounting.settings.accountId, kind: "tws-accounting" }), sourceSessionId),
    loadedAccounting.settings, loadedAccounting.sha256, () => ({ connected: tws.isConnected(), accountId: lastActiveAccountId,
      sessionId: EXECUTION_PROCESS_OWNER_ID, generation: tws.getConnectionGeneration() }), undefined, brokerDiagnostics,
    { automaticSourceRecoveryEnabled: true, automaticClockRecoveryEnabled: config.EXECUTION_ACCOUNTING_AUTO_CLOCK_RECOVERY_ENABLED === "true", onOwnerLost }),
  { onOwnerLost: () => { lifecycleLocallyHealthy = false; tws.disconnect(); } });

// PR15 — production reconciliation wiring. Uses the REAL
// `IbBrokerReconciliationAdapter` backed by the same `tws`
// client the write path uses. Fake adapter is test-only.
const reconBrokerAdapter = new IbBrokerReconciliationAdapter(tws, new CompletedOrdersClient({
  host: config.IB_SOCKET_HOST, port: config.IB_SOCKET_PORT, clientId: config.IB_COMPLETED_ORDERS_CLIENT_ID,
}, { diagnostics:brokerDiagnostics }), accountingSource, { diagnostics:brokerDiagnostics,
  checkpoint:(snapshot,request,startedAt,sources)=>notificationCheckpoint.publish(snapshot,request,startedAt,sources),
});
const reconRunner = new ReconciliationRunner(
  pool,
  repo,
  reconRepo,
  reconBrokerAdapter,
  app.log,
  () => ({ approvals: config.EXECUTION_EXTERNAL_ORDERS_JSON, protectedConIds: [...new Set([
    ...instrumentBindingAuthority.listBoundInstruments().filter(b => b.instrument.trading.executionEnabled).map(b => String(b.conId)),
    ...configurationRuntime.diagnostics().retainedManagementConIds,
  ])] }),
);
const reconScheduler = new ReconciliationScheduler(
  reconRunner,
  {
    currentContext(): RunnerContext | null {
      if (!lastActiveAccountId) return null;
      return {
        accountId: lastActiveAccountId,
        sessionId: EXECUTION_PROCESS_OWNER_ID,
        sessionStartedAt: EXECUTION_SESSION_STARTED_AT,
      };
    },
  },
  {
    enabled: config.RECONCILIATION_LOOP_ENABLED === "true",
    intervalMs: config.RECONCILIATION_INTERVAL_MS,
    startupDelayMs: config.RECONCILIATION_STARTUP_DELAY_MS,
    minIntervalMs: config.RECONCILIATION_MIN_INTERVAL_MS,
    sourceTimeoutMs: config.RECONCILIATION_SOURCE_TIMEOUT_MS,
    runTimeoutMs: config.RECONCILIATION_RUN_TIMEOUT_MS,
    executionSafetyMarginMs: config.RECONCILIATION_EXECUTION_SAFETY_MARGIN_MS,
  },
  app.log,
  {
    diagnostics:brokerDiagnostics,
    currentIdentity:()=>({accountId:lastActiveAccountId,sessionId:EXECUTION_PROCESS_OWNER_ID,generation:tws.getConnectionGeneration(),connected:tws.isConnected()}),
    periodicProof:(context,runId)=>readPeriodicProof({db:pool,
      currentIdentity:()=>({accountId:lastActiveAccountId,sessionId:EXECUTION_PROCESS_OWNER_ID,generation:tws.getConnectionGeneration(),connected:tws.isConnected()}),
      accounting:()=>accountingSource},context,runId),
  },
);

const ticketSchema = z.object({
  instrument: z.string().min(1),
  conid: z.string().optional(),
  side: z.enum(["BUY", "SELL", "HOLD"]),
  positionEffect: z.enum(["OPEN_OR_ADD", "CLOSE_OR_REDUCE"]).optional(),
  orderType: z.enum(["MKT", "LMT", "STP"]).default("MKT"),
  quantity: z.coerce.number().positive(),
  entry: z.coerce.number().optional(),
  stop: z.coerce.number().optional(),
  takeProfit: z.coerce.number().optional(),
  reason: z.string().default("manual execution ticket"),
  confidence: z.coerce.number().min(0).max(1).default(0.5),
  timestamp: z.string().default(() => new Date().toISOString()),
  riskCheckStatus: z.enum(["PASS", "REJECT"]).default("PASS"),
});

const decisionActorSchema = z.enum(["llm-agent", "user", "user_override"]);
const decisionMetadataSchema = z.object({
  actor: decisionActorSchema.optional(),
  decisionSource: z.enum(["signal", "llm", "user", "user_override"]).optional(),
  aiDecision: z.enum(["EXECUTE", "REJECT"]).optional(),
  aiReason: z.string().optional(),
  aiModel: z.string().optional(),
  aiDecisionConfidence: z.coerce.number().min(0).max(1).optional(),
  llmDecisionId: z.coerce.number().int().positive().optional(),
  sourceError: z.string().optional(),
});

// Round-7 blocker — the wire schema + server-side default for
// `allowCrossContractExposure` live in a separate module so
// schema-only tests can exercise them without booting Fastify.
import {
  SERVER_ALLOW_CROSS_CONTRACT_EXPOSURE,
  SERVER_ALLOW_MARKET_ORDER,
} from "./execute-ticket-schema.js";

const executeProposedBodySchema = decisionMetadataSchema.extend({
  overrideRejected: z.boolean().optional(),
});

const rejectProposedBodySchema = decisionMetadataSchema.extend({
  reason: z.string().min(1),
  actor: z.enum(["llm-agent", "user"]),
});

let accountSnapshotCache: {
  accountId: string;
  fetchedAtMs: number;
  snapshot: AccountSnapshot;
} | null = null;
let accountSnapshotInFlight: Promise<AccountSnapshot> | null = null;
let executionSyncCache: { accountId: string; syncedAtMs: number } | null = null;
let executionSyncInFlight: Promise<void> | null = null;

// TODO(reconciliation-sot): Target design in ADR-001 makes the reconciliation
// state table the source of truth for the active broker account and the last
// reconciliation timestamp, so both survive restarts and stay consistent
// across multiple execution-engine instances. For Phase 1 we keep them as
// mutable in-process state.
let lastActiveAccountId: string | null = null;
let lastConfirmedAccountGeneration: number | null = null;
let lastReconciliationAt: Date | null = null;

// -----------------------------------------------------------------------
// PR14 round-7 blocker — broker-driven position snapshot refresher.
//
// The write-path exposure guard reads `broker_position_snapshots` +
// `broker_snapshot_syncs`. A stale flat snapshot could otherwise be
// consulted by an exposure-increasing write AFTER the broker has
// already reported a fill. The refresher:
//
//   1. Serialises per-account so concurrent triggers do not race.
//   2. Uses the two-phase begin/complete pair on the repository —
//      readers see `complete=false` during the refresh window and
//      the guard fail-closes with `POSITION_STATE_UNAVAILABLE
//      (incomplete)`.
//   3. Publishes health to `snapshotHealthByAccount` so `/ready` can
//      surface an in-flight / failed refresh distinctly from
//      "broker socket up but write path fail-closed".
//
// Trigger points wired below:
//   - startup: on first `ensureBrokerSession` success
//   - fill event: after `executePersistedOrder` observes FILLED
//   - `/execution/account/summary`: awaits refresh before responding
//   - dedicated `POST /execution/refresh-position-snapshot`
//
// Reconnect / TWS position-callback push is out of scope for this
// PR (needs additional TWS wiring) — the fill + summary triggers
// provide sufficient coverage for PR14.
// -----------------------------------------------------------------------

type SnapshotHealth =
  | { readonly kind: "never" }
  | { readonly kind: "healthy"; readonly at: Date }
  | { readonly kind: "in_flight"; readonly startedAt: Date }
  | {
      readonly kind: "failed";
      readonly at: Date;
      readonly error: string;
    };
const snapshotHealthByAccount = new Map<string, SnapshotHealth>();

/**
 * PR14 round-9 blocker — generation-aware refresh coordinator.
 * See `refresh-coordinator.ts` for the full contract; the
 * inline coordinator was replaced with the extracted class so
 * `refresh-coordinator.test.ts` can exercise the
 * invalidate-during-refresh race deterministically.
 */
const refreshCoordinator = new RefreshCoordinator({
  sessionId: EXECUTION_PROCESS_OWNER_ID,
  now: () => new Date(),
  log: {
    info: (obj, msg) => app.log.info(obj, msg),
    warn: (obj, msg) => app.log.warn(obj, msg),
    error: (obj, msg) => app.log.error(obj, msg),
  },
  beginRefresh: (input) => repo.beginPositionSnapshotRefresh(input),
  fetchBrokerSnapshot: (accountId) => tws.getAccountSnapshot(accountId),
  completeRefresh: (input) => repo.completePositionSnapshotRefresh(input),
  getStatus: (accountId) => repo.getPositionSnapshotStatus(accountId),
});

/**
 * Round-8 helper — mark the local health tracker as
 * `in_flight` immediately after `invalidatePositionSnapshot`
 * committed. Ensures `/ready` observes the fail-closed window
 * even if the follow-up refresh has not yet started (or the
 * process crashes between).
 */
function markSnapshotInvalidated(accountId: string, generation: number): void {
  refreshCoordinator.markInvalidated(accountId, generation);
  const current = snapshotHealthByAccount.get(accountId);
  if (current?.kind === "in_flight") return;
  snapshotHealthByAccount.set(accountId, {
    kind: "in_flight",
    startedAt: new Date(),
  });
}

async function refreshBrokerPositionSnapshot(accountId: string): Promise<void> {
  await refreshCoordinator.refresh(accountId);
  // Reflect the coordinator's final health into the local map
  // consumed by `/ready` and by `/execution/account/summary`.
  snapshotHealthByAccount.set(accountId, refreshCoordinator.health(accountId));
}

function toReadinessSnapshotHealth(
  h: SnapshotHealth | undefined,
): PositionSnapshotHealthInput | undefined {
  if (h === undefined) return { kind: "never" };
  switch (h.kind) {
    case "never":
      return { kind: "never" };
    case "healthy":
      return { kind: "healthy" };
    case "in_flight":
      return { kind: "in_flight" };
    case "failed":
      return { kind: "failed", error: h.error };
  }
}

function envGuardConfig(): EnvironmentGuardConfig {
  return {
    environment: config.IBKR_ENVIRONMENT,
    tradingEnabled: config.tradingEnabled,
    allowedPaperAccounts: config.allowedPaperAccounts,
    allowedLiveAccounts: config.allowedLiveAccounts,
  };
}

function entryControlContext() {
  if (!lastActiveAccountId) throw new EntryControlError("ENTRY_CONTROL_ACCOUNT_UNAVAILABLE");
  return { accountId: lastActiveAccountId, sessionId: EXECUTION_PROCESS_OWNER_ID,
    entriesPaused: config.EXECUTION_ENTRIES_PAUSED === "true",
    automationEnabled: config.EXECUTION_LIFECYCLE_AUTOMATION_ENABLED === "true" };
}
function assertLifecycleManagement(context?: CloseContext) {
  assertEnvironmentAllowsWrite(envGuardConfig(), lastActiveAccountId);
  assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
  if (config.IBKR_ENVIRONMENT !== "paper" || !tws.isConnected() ||
    (context && (context.accountId !== lastActiveAccountId || context.sessionId !== EXECUTION_PROCESS_OWNER_ID ||
      context.generation !== tws.getConnectionGeneration() || context.clientId !== tws.getClientId())))
    throw new CloseConflict("close_management_context_unavailable");
}
function entryPermitDependencies(accountId: string) {
  const generation = tws.getConnectionGeneration();
  const owner = accountingSource?.captureRuntimeOwner();
  return {
    assertCurrent: () => {
      owner?.assertCurrent();
      assertLifecycleManagement();
      accountingSource?.assertCurrent();
      if (!lifecycleLocallyHealthy || accountId !== lastActiveAccountId || generation !== tws.getConnectionGeneration())
        throw new EntryControlError("LIFECYCLE_LOCAL_STATE_UNAVAILABLE");
    },
    alertFailure: (db: PoolClient, account: string, processId: string) => lifecycleAlerts.entryFailure(db, account, processId),
  };
}
async function lifecycleEntryPermit(db: PoolClient, accountId: string) {
  const context = entryControlContext();
  if (context.accountId !== accountId) throw new EntryControlError("ENTRY_CONTROL_ACCOUNT_CHANGED");
  const owner = accountingSource?.captureRuntimeOwner();
  const permit = await entryControls.permit(db, context, entryPermitDependencies(accountId));
  await owner?.assertInTransaction(db);
  return { ...permit, assertCurrent: () => { owner?.assertCurrent(); permit.assertCurrent(); } };
}
async function assertNewEntryAllowed() {
  await configurationRuntime.assertEntryAllowed();
  const context = entryControlContext();
  await entryControls.check(context, entryPermitDependencies(context.accountId));
  accountingSource?.assertCurrent();
}

const READY_AUDIT_CACHE_TTL_MS = 7_000;
let auditWriteHealthCache: { ok: boolean; checkedAtMs: number } | null = null;

async function probeAuditWriteAvailable(): Promise<boolean> {
  const now = Date.now();
  if (
    auditWriteHealthCache &&
    now - auditWriteHealthCache.checkedAtMs < READY_AUDIT_CACHE_TTL_MS
  ) {
    return auditWriteHealthCache.ok;
  }
  let ok = false;
  try {
    await pool.query("SELECT 1");
    ok = true;
  } catch (err) {
    app.log.warn({ err }, "audit write health probe failed");
  }
  auditWriteHealthCache = { ok, checkedAtMs: now };
  return ok;
}

async function syncRecentExecutions(accountId: string): Promise<void> {
  if (
    executionSyncCache &&
    executionSyncCache.accountId === accountId &&
    Date.now() - executionSyncCache.syncedAtMs < 5 * 60_000
  ) {
    return;
  }

  if (executionSyncInFlight) {
    await executionSyncInFlight;
    return;
  }

  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  executionSyncInFlight = (async () => {
    const count = await tws.syncExecutions(accountId, since);
    executionSyncCache = {
      accountId,
      syncedAtMs: Date.now(),
    };
    app.log.info(
      { accountId, count, since: since.toISOString() },
      "synced recent broker executions",
    );
  })();

  try {
    await executionSyncInFlight;
  } finally {
    executionSyncInFlight = null;
  }
}

function validateExecutableTicket(ticket: SignalTicket): string | null {
  if (ticket.riskCheckStatus !== "PASS") {
    return "riskCheckStatus must be PASS for execution";
  }

  if (ticket.side !== "BUY" && ticket.side !== "SELL") {
    return `unsupported side for execution: ${ticket.side}`;
  }

  if (!(ticket.quantity > 0)) {
    return "quantity must be greater than 0";
  }

  if (
    ticket.orderType === "LMT" &&
    (ticket.entry === undefined || !Number.isFinite(ticket.entry))
  ) {
    return "LMT order requires entry price";
  }

  return null;
}

function normalizeDecisionMetadata(
  raw: z.infer<typeof decisionMetadataSchema> | undefined,
  fallbackActor: DecisionActor,
): OrderDecisionMetadata {
  const actor = (raw?.actor as DecisionActor | undefined) ?? fallbackActor;

  const defaultDecisionSource =
    actor === "llm-agent"
      ? "llm"
      : actor === "user_override"
        ? "user_override"
        : "user";

  const out: OrderDecisionMetadata = {
    decisionActor: actor,
    decisionSource: raw?.decisionSource ?? defaultDecisionSource,
    aiDecision: raw?.aiDecision,
    aiReason: raw?.aiReason,
    aiModel: raw?.aiModel,
    aiDecisionConfidence: raw?.aiDecisionConfidence,
    llmDecisionId: raw?.llmDecisionId,
    sourceError: raw?.sourceError,
  };

  if (actor === "llm-agent" && !out.aiDecision) {
    out.aiDecision = "EXECUTE";
  }

  return out;
}

function buildSubmittedConflictMessage(
  symbol: string,
  existing: { id: number; brokerOrderId?: string; createdAt: Date },
): string {
  return `Execution blocked for ${symbol}: active SUBMITTED order already exists (id=${existing.id}, brokerOrderId=${existing.brokerOrderId ?? "n/a"}, createdAt=${existing.createdAt.toISOString()})`;
}

/**
 * Detect a Postgres unique-constraint violation. Matches by SQLSTATE
 * `23505`; the `pg` driver exposes it on the error's `code` property.
 * Used by /execution/execute-ticket to resolve the race between the
 * up-front duplicate check and the INSERT statement.
 */
function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "23505";
}

function startOfTodayUtc(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      0,
      0,
      0,
    ),
  );
}

interface KillSwitchStatus {
  enabled: boolean;
  triggered: boolean;
  reason?: string;
  dailyRealizedPnL: number;
  baseCurrency: string;
  since: string;
  thresholds: {
    maxDailyLossPct: number;
  };
  netLiquidation?: number;
  diagnostics: {
    missingFxRates: number;
    missingCommissionReports: number;
    complete: boolean;
    snapshotCacheAgeMs?: number;
    zeroDayEvidence?: { ok: boolean; reason: string; runId?: number };
  };
}

/**
 * Evaluates daily loss using cached account data and broker_execution_fills.
 * The empty-day path may refresh readonly reconciliation once after a position
 * refresh invalidates its generation; it never refreshes the account in a loop.
 * Reads fills
 * persisted by the execution-engine. Returns a structured status so the
 * same code path can answer GET /execution/kill-switch and gate
 * /execution/execute-* endpoints.
 *
 * Conservative behaviour:
 *   - if both USD and PCT thresholds are 0 -> disabled
 *   - if PCT threshold is set but no netLiquidation is known yet -> skip
 *     the PCT bound (USD bound still applies)
 *   - FX rates come from the last cached account snapshot; rows in a
 *     currency we cannot convert are skipped and flagged in diagnostics
 */
async function evaluateKillSwitch(): Promise<KillSwitchStatus> {
  const since = startOfTodayUtc();
  const fxToBaseByCurrency = accountSnapshotCache?.snapshot.fxToBaseByCurrency;
  const netLiquidation = accountSnapshotCache?.snapshot.metrics.netLiquidation;
  const snapshotCacheAgeMs = accountSnapshotCache
    ? Date.now() - accountSnapshotCache.fetchedAtMs
    : undefined;

  const summary = await repo.getRealizedPnLSince({
    baseCurrency: config.IB_CURRENCY,
    since,
    fxToBaseByCurrency,
  });

  let zeroDayEvidence: { ok: boolean; reason: string; runId?: number } | undefined;
  if (!summary.complete && summary.pnl === 0 && summary.missingCommissionReports === 0 && summary.missingFxRates === 0 && lastActiveAccountId && tws.isConnected()) {
    zeroDayEvidence = await evaluateZeroDay({
      read: (accountId, dayStart) => readZeroDayRows(pool, accountId, dayStart),
      refresh: async () => (await reconScheduler.triggerNow()) !== null,
      context: () => !lastActiveAccountId || !tws.isConnected() ? null : ({
        accountId: lastActiveAccountId, sessionId: EXECUTION_PROCESS_OWNER_ID,
        connectionGeneration: tws.getConnectionGeneration(), now: Date.now(), lastBrokerFillObservedAt,
        accountSnapshot: accountSnapshotCache?.snapshot ?? null,
      }),
    });
  }
  const enabled = config.EXECUTION_MAX_DAILY_LOSS_PCT > 0;

  const status: KillSwitchStatus = {
    enabled,
    triggered: false,
    dailyRealizedPnL: summary.pnl,
    baseCurrency: config.IB_CURRENCY,
    since: since.toISOString(),
    thresholds: {
      maxDailyLossPct: config.EXECUTION_MAX_DAILY_LOSS_PCT,
    },
    netLiquidation,
    diagnostics: {
      missingFxRates: summary.missingFxRates,
      missingCommissionReports: summary.missingCommissionReports,
      complete: summary.complete || zeroDayEvidence?.ok === true,
      zeroDayEvidence,
      snapshotCacheAgeMs,
    },
  };

  if (!enabled) {
    return status;
  }

  if (netLiquidation === undefined || netLiquidation <= 0) {
    // PCT bound cannot be evaluated without a positive netLiquidation
    // snapshot. Fail-open here (do not block) but flag in diagnostics by
    // leaving triggered=false; operators can monitor via the status
    // endpoint and force a snapshot refresh.
    return status;
  }

  const lossPct = (-summary.pnl / netLiquidation) * 100;
  if (lossPct >= config.EXECUTION_MAX_DAILY_LOSS_PCT) {
    status.triggered = true;
    status.reason = `daily realized PnL ${summary.pnl.toFixed(2)} ${config.IB_CURRENCY} = -${lossPct.toFixed(2)}% of netLiquidation (${netLiquidation.toFixed(2)}) >= ${config.EXECUTION_MAX_DAILY_LOSS_PCT}%`;
  }

  return status;
}

/**
 * Throws when the kill-switch is triggered and the order would open or
 * add to a position. CLOSE_OR_REDUCE orders always pass so the bot can
 * exit existing positions even after the daily loss limit was hit.
 */
async function assertKillSwitchOk(order: {
  positionEffect?: ProposedOrder["positionEffect"];
  instrument: string;
}): Promise<void> {
  const positionEffect = order.positionEffect ?? "OPEN_OR_ADD";
  if (positionEffect === "CLOSE_OR_REDUCE") return;

  const status = await evaluateKillSwitch();
  if (status.triggered) {
    app.log.warn(
      { instrument: order.instrument, status },
      "kill-switch blocked OPEN_OR_ADD order",
    );
    void alerts.record({
      severity: "error",
      kind: "kill_switch_triggered",
      message: `Kill-switch blocked OPEN_OR_ADD for ${order.instrument}: ${status.reason ?? "triggered"}`,
      payload: { instrument: order.instrument, status },
    }).catch(error => app.log.error({ cause: startupCause(error) }, "Alert persistence unavailable"));
    throw new Error(
      `Execution blocked for ${order.instrument}: daily loss kill-switch triggered (${status.reason}). Existing positions can still be closed.`,
    );
  }
}

export interface ReconciliationMismatch {
  symbol: string;
  expectedNetShares: number;
  brokerNetShares: number;
  difference: number;
  brokerAveragePrice?: number;
  brokerMarketValue?: number;
}

export interface ReconciliationReport {
  ranAt: string;
  accountId: string;
  expectedPositionsCount: number;
  brokerPositionsCount: number;
  matches: number;
  mismatches: ReconciliationMismatch[];
}

/**
 * Compares the per-symbol net position implied by our persisted broker
 * fills with what TWS reports via reqPositions. Any difference is
 * logged, recorded in system_alerts, and returned in the report. We do
 * not auto-resolve mismatches: those require operator review (the local
 * DB could be stale after a crash, or manual orders in TWS could exist).
 *
 * PR15 — the in-memory implementation was replaced by the
 * authoritative durable runner (`./reconciliation/runner.ts` +
 * scheduler). This function is a compatibility shim that
 * delegates to `reconScheduler.triggerNow()` and rebuilds the
 * legacy `ReconciliationReport` shape for the two remaining
 * call sites (`POST /execution/reconciliation` and the startup
 * fire-and-forget). New callers should use the scheduler / new
 * routes directly.
 */
async function runReconciliation(): Promise<ReconciliationReport> {
  const accountIdBefore = lastActiveAccountId;
  if (!accountIdBefore) {
    // Attempt to hydrate an active account so the scheduler has a
    // context to run under. Mirrors the pre-PR15 behaviour of
    // the legacy runner.
    try {
      await ensureBrokerSession();
    } catch {
      /* leave lastActiveAccountId null — scheduler will skip */
    }
  }
  const report = await reconScheduler.triggerNow();
  lastReconciliationAt = new Date();
  return {
    ranAt: lastReconciliationAt.toISOString(),
    accountId: lastActiveAccountId ?? "",
    expectedPositionsCount: 0,
    brokerPositionsCount: 0,
    matches: report?.matches ?? 0,
    mismatches: [],
  };
}

async function ensureBrokerSession(): Promise<{
  accountId: string;
  accounts: string[];
}> {
  const owner = accountingSource?.captureRuntimeOwner();
  const evidence = await readCurrentBrokerAccounts(tws, owner);
  const accounts = evidence.accounts;
  if (shuttingDown) throw Error('EXECUTION_STOPPING');

  const accountId = config.IBKR_ACCOUNT_ID ?? accounts[0];
  if (!accountId) {
    throw new Error(
      "No account available from TWS managed accounts for execution",
    );
  }

  if (config.IBKR_ACCOUNT_ID && !accounts.includes(config.IBKR_ACCOUNT_ID)) {
    throw new Error(
      `Configured IBKR_ACCOUNT_ID=${config.IBKR_ACCOUNT_ID} is not in managed accounts`,
    );
  }

  // Paper/Live environment guard on the resolved broker account. On
  // failure we emit a CRITICAL SAFETY alert (bypasses ALERT_MIN_SEVERITY)
  // and throw an EnvironmentGuardError that the Fastify error handler
  // translates into HTTP 423 Locked.
  const whitelist = whitelistForEnvironment(envGuardConfig());
  if (!whitelist.includes(accountId)) {
    const reason =
      config.IBKR_ENVIRONMENT === "live"
        ? "account_not_allowed_for_live"
        : "account_not_allowed_for_paper";
    const message = `SAFETY:ACCOUNT_ENVIRONMENT_MISMATCH — broker account ${accountId} is not in ALLOWED_${config.IBKR_ENVIRONMENT.toUpperCase()}_ACCOUNTS`;
    void alerts.record({
      severity: "CRITICAL",
      kind: "safety_account_environment_mismatch",
      message,
      payload: {
        accountId,
        environment: config.IBKR_ENVIRONMENT,
        whitelist: [...whitelist],
        managedAccounts: accounts,
      },
    }).catch(error => app.log.error({ cause: startupCause(error) }, "Alert persistence unavailable"));
    // Do NOT cache mismatched accountId. Force operators to fix config
    // before any state is retained.
    lastActiveAccountId = null;
    throw new EnvironmentGuardError(reason, message);
  }

  evidence.assertCurrent();
  lastActiveAccountId = accountId;
  lastConfirmedAccountGeneration = evidence.generation;
  // Round-7 blocker: kick off (or coalesce onto) a broker-driven
  // snapshot refresh whenever we (re-)confirm the active account.
  // Ensures the write-path guard has a fresh snapshot at startup
  // AND after any reconnect that goes through ensureBrokerSession.
  // Fire-and-forget — the refresher is serialised per-account and
  // publishes health for `/ready`.
  void refreshBrokerPositionSnapshot(accountId).catch(() => {
    /* logged inside refreshBrokerPositionSnapshot */
  });
  return { accountId, accounts };
}

const brokerSessionRecovery = new BrokerSessionRecovery({
  signal: startupAbort.signal,
  current: () => {
    if (!tws.isConnected() || !lastActiveAccountId || lastConfirmedAccountGeneration !== tws.getConnectionGeneration()) return false;
    try { accountingSource?.assertRuntimeOwnerCurrent(); return true; } catch { return false; }
  },
  hydrate: async () => { await ensureBrokerSession(); },
  cancel: () => tws.disconnect(),
  recovered: () => { void reconScheduler.triggerFresh().catch(error => app.log.warn({ cause: startupCause(error) }, 'Recovered session capture unavailable')); },
  failed: (error, retryMs) => app.log.warn({ cause: startupCause(error), retryMs }, 'Execution broker session will retry'),
});

/**
 * PR15.2 — server-side authority for logical `instrumentId` →
 * exact broker contract binding. Built ONCE at module load from
 * `INSTRUMENT_BINDINGS_JSON`; malformed input throws here so
 * the process refuses to serve traffic. Execution-engine
 * deliberately constructs its OWN authority — never trusts one
 * propagated by signal-engine.
 *
 * The raw configuration value is NEVER logged; only bound
 * counts / ids appear in the boot log.
 */
const instrumentBindingAuthority = tradingConfiguration.authority;
registerStartupResearchPrepareRoute(app, { store: researchStore, controls: entryControls, authorize: async () => {
  assertLifecycleManagement();
  const accountId = entryControlContext().accountId, generation = tws.getConnectionGeneration();
  const loaded = tradingConfiguration.loaded, identity = researchIdentity();
  if (loaded.mode !== 'bundle' || !identity || identity.configHash !== loaded.effectiveHash)
    throw new EntryControlError('ENTRY_START_RESEARCH_IDENTITY_INVALID');
  if (!loadedResearch?.manifest.refreshEnabled) throw new EntryControlError('RESEARCH_REFRESH_DISABLED');
  if (process.env.RESEARCH_BUDGET_ACCOUNT_ID?.trim() !== accountId)
    throw new EntryControlError('RESEARCH_PREPARATION_BUDGET_ACCOUNT_MISMATCH');
  const instruments = loaded.configuration.instruments.filter(instrument => instrument.entryEnabled).map(instrument => {
    const bound = instrumentBindingAuthority.getBoundInstrument(instrument.id);
    if (!bound || !getSupportedStockCapability(bound) || String(bound.conId) !== String(instrument.contract.conId))
      throw new EntryControlError('ENTRY_START_INSTRUMENT_UNSUPPORTED');
    return { accountId, ...identity, instrumentId: instrument.id };
  });
  if (!instruments.length) throw new EntryControlError('ENTRY_START_INSTRUMENTS_UNAVAILABLE');
  const assertConnectionCurrent = () => {
    assertLifecycleManagement();
    if (accountId !== lastActiveAccountId || generation !== tws.getConnectionGeneration())
      throw new EntryControlError('ENTRY_START_CONNECTION_CHANGED');
  };
  const assertCurrent = async () => {
    assertConnectionCurrent();
    try { await configurationRuntime.assertEntryAllowed(); }
    catch { throw new EntryControlError('ENTRY_START_CONFIGURATION_UNAVAILABLE'); }
    assertConnectionCurrent();
  };
  await assertCurrent();
  return { accountId, instruments, assertCurrent };
} });
registerResearchPrepareRoute(app, { store: researchStore, authorize: async input => {
  await assertNewEntryAllowed();
  const loaded = tradingConfiguration.loaded, identity = researchIdentity();
  const accountId = entryControlContext().accountId;
  assertActiveAccountAllowed(envGuardConfig(), accountId, { requireKnownAccount: true });
  const instrument = loaded.mode === 'bundle' ? loaded.configuration.instruments.find(i => i.id === input.instrumentId && i.entryEnabled) : undefined;
  const bound = instrumentBindingAuthority.getBoundInstrument(input.instrumentId);
  if (config.IBKR_ENVIRONMENT !== 'paper' || loaded.mode !== 'bundle' || !identity || identity.configHash !== loaded.effectiveHash ||
      input.effectiveConfigHash !== loaded.effectiveHash || !instrument || !bound || !getSupportedStockCapability(bound) ||
      String(bound.conId) !== input.conid || String(instrument.contract.conId) !== input.conid) throw new Error('RESEARCH_PREPARATION_IDENTITY_INVALID');
  if (loadedResearch?.manifest.refreshEnabled && process.env.RESEARCH_BUDGET_ACCOUNT_ID?.trim() !== accountId) throw new Error('RESEARCH_PREPARATION_BUDGET_ACCOUNT_MISMATCH');
  return { accountId, ...identity, instrumentId: input.instrumentId };
} });

const configurationMetadataRoutes = registerConfigurationMetadataRoutes(app, {
  instruments: () => tradingConfiguration.loaded.mode === "bundle" ? tradingConfiguration.loaded.configuration.instruments : [],
  currentAccountId: () => lastActiveAccountId,
  assertAccountAllowed: accountId => assertActiveAccountAllowed(envGuardConfig(), accountId, { requireKnownAccount: true }),
  loadMetadata: (instrument, accountId) => configurationMetadata.load(instrument, accountId),
  readSessionEvidence: async instrument => {
    const { rows } = await pool.query(`SELECT generation,status,evidence,updated_at FROM instrument_session_schedules
      WHERE instrument_id=$1 AND conid=$2 AND use_rth=$3`, [instrument.id, String(instrument.contract.conId), instrument.session.useRTH]);
    const row = rows[0];
    return row ? { generation: Number(row.generation), status: row.status, schedule: row.evidence,
      updatedAt: new Date(row.updated_at).toISOString() } : null;
  },
  readWatchlist: async () => {
    const response = await fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("INGESTION_WATCHLIST_UNAVAILABLE");
    return response.json();
  },
});
app.get("/execution/configuration", async () => {
  await configurationRuntime.admission();
  return { ...configurationRuntime.diagnostics(configurationMetadataRoutes.evidence()), consumers: await configurationStore.readAdmissionState() };
});
app.get("/execution/paper-window", async () => repo.getPaperWindowStatus(lastActiveAccountId));
app.get('/execution/aapl-window', async () => repo.getAaplWindowStatus(lastActiveAccountId));
registerGpwRoutes(app, {
  currentAccountId: () => lastActiveAccountId,
  boundInstrument: id => instrumentBindingAuthority.getBoundInstrument(id),
  assertAccountAllowed: accountId => assertActiveAccountAllowed(envGuardConfig(), accountId, {requireKnownAccount:true}),
  loadMetadata: (bound,accountId) => wseMetadata.load(bound,accountId),
  windowStatus: accountId => repo.getGpwWindowStatus(accountId),
});
app.log.info(
  {
    component: "instrument-bindings",
    boundCount: instrumentBindingAuthority.toDiagnostics().boundCount,
    ids: instrumentBindingAuthority.toDiagnostics().ids,
  },
  "instrument bindings loaded",
);

/**
 * PR15 r7 §1 — single production submission service instance.
 * BOTH `/execution/execute-ticket` and
 * `/execution/execute-proposed/:id` delegate to this instance.
 * Tests use the SAME module by construction; only the injected
 * `BrokerOrderDispatcher` is fake in tests.
 */
const readFreshAiRisk: FreshAiRiskReader = async (order, bound, accountId, sessionId) => {
    const [snapshot, response, metadata] = await Promise.all([
      tws.getAccountSnapshot(accountId),
      fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`,
        { signal: AbortSignal.timeout(5000) }),
      order.strategyAttribution ? loadStockMetadata(bound, accountId) : isWseBound(bound) ? wseMetadata.load(bound, accountId) : Promise.resolve(undefined),
    ]);
    if (!response.ok) return { ok: false, reason: "ingestion_unavailable" };
    let dailyLossEvidence;
    let quoteCurrency;
    if (order.strategyAttribution) {
      const policy = config.paperRunPolicy;
      const capability = getSupportedStockCapability(bound);
      const instrument = tradingConfiguration.loaded.mode === "bundle" ? tradingConfiguration.loaded.configuration.instruments.find(row => row.id === bound.instrumentId) : undefined;
      const riskPolicy = instrument && tradingConfiguration.loaded.mode === "bundle" ? tradingConfiguration.loaded.configuration.riskPolicies.find(row => row.id === instrument.riskPolicyId) : undefined;
      const caps = capability ? policy?.currencyCaps[capability.quoteCurrency] : undefined;
      const context = paperDailyContext();
      if (!policy || !caps || !riskPolicy || !capability || !context || context.accountId !== accountId || context.sessionId !== sessionId)
        return { ok: false, reason: "paper_risk_policy_unavailable" };
      const day = await readPaperDailyLoss(pool, context);
      if (!day.ok) return day;
      for (const [currency, limit] of Object.entries(policy.currencyCaps)) {
        const checked = assessPaperDailyLoss(day.evidence, { ...context, quoteCurrency: currency as "USD" | "PLN", maxDailyLoss: limit.maxDailyLoss });
        if (!checked.ok) return checked;
      }
      dailyLossEvidence = day.evidence;
      quoteCurrency = { ...caps, currency: capability.quoteCurrency, maxNotional: Math.min(caps.maxNotional, riskPolicy.maxEntryNotional.amount) };
    }
    const assessed = assessAiEntryRisk({ order, bound, accountId, sessionId, snapshot,
      ...(order.strategyAttribution ? { stockMetadata: metadata, dailyLossEvidence } : { wseMetadata: metadata }),
      effectiveConfigHash: tradingConfiguration.loaded.mode === "bundle" ? tradingConfiguration.loaded.effectiveHash : undefined,
      watchlist: await response.json(), nowMs: Date.now(), limits: {
        quoteCurrency,
        maxNotionalPct: config.EXECUTION_AI_MAX_NOTIONAL_PCT,
        maxStopRiskPct: config.EXECUTION_AI_MAX_STOP_RISK_PCT,
        maxExposurePct: config.EXECUTION_AI_MAX_EXPOSURE_PCT,
        aaplUsd: {
          maxNotional: config.EXECUTION_AI_AAPL_MAX_NOTIONAL_USD,
          maxStopRisk: config.EXECUTION_AI_AAPL_MAX_STOP_RISK_USD,
          feeReserve: config.EXECUTION_AI_AAPL_FEE_RESERVE_USD,
        },
        pln: {
          maxNotional: config.EXECUTION_AI_MAX_NOTIONAL_PLN,
          maxStopRisk: config.EXECUTION_AI_MAX_STOP_RISK_PLN,
          feeReserve: config.EXECUTION_AI_FEE_RESERVE_PLN,
        },
      } });
    if (assessed.ok) accountingSource?.assertCurrent(assessed.evidence.dailyLossEvidence?.accounting);
    return assessed.ok ? { ...assessed, snapshot } : assessed;
};

registerResearchOrderContextRoute(app, { repo, prepare: async order => {
  if (tradingConfiguration.loaded.mode !== "bundle" || !order.instrumentId || !order.strategyAttribution) throw new Error("RESEARCH_CONTEXT_CONFIGURATION_UNAVAILABLE");
  const accountId = lastActiveAccountId;
  if (!accountId || !tws.isConnected()) throw new Error("RESEARCH_CONTEXT_ACCOUNT_UNAVAILABLE");
  assertActiveAccountAllowed(envGuardConfig(), accountId, { requireKnownAccount: true });
  const generation = tws.getConnectionGeneration();
  const bound = instrumentBindingAuthority.getBoundInstrument(order.instrumentId);
  if (!bound) throw new Error("RESEARCH_CONTEXT_BINDING_UNAVAILABLE");
  const assessed = await readFreshAiRisk(order, bound, accountId, EXECUTION_PROCESS_OWNER_ID);
  if (!assessed.ok) throw new Error(assessed.reason);
  const reconciliation = await readContextReconciliation(pool, accountId);
  if (!tws.isConnected() || generation !== tws.getConnectionGeneration() || lastActiveAccountId !== accountId) throw new Error("RESEARCH_CONTEXT_SESSION_CHANGED");
  accountingSource?.assertCurrent(assessed.evidence.dailyLossEvidence?.accounting);
  if (!assessed.evidence.dailyLossEvidence || (!accountingSource && lastBrokerFillObservedAt >= Date.parse(assessed.evidence.dailyLossEvidence.coveredThrough))) throw new Error("RESEARCH_CONTEXT_BROKER_FILL_CHANGED");
  return { effectiveConfigHash: tradingConfiguration.loaded.effectiveHash, accountId, sessionId: EXECUTION_PROCESS_OWNER_ID,
    connectionGeneration: generation, snapshot: assessed.snapshot, risk: assessed.evidence, reconciliation };
} });

const submissionService = buildSubmissionApplicationService({
  assertEntryAllowed: assertNewEntryAllowed,
  strategyPreflight: async ticket => {
    if (tradingConfiguration.loaded.mode !== "bundle") throw new Error("STRATEGY_CONFIGURATION_UNAVAILABLE");
    const response = await fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("STRATEGY_PRICE_UNAVAILABLE");
    const body = await response.json() as { connected?: boolean; watchlist?: Array<{ instrumentId?: string; conid?: string; subscribed?: boolean;
      marketState?: { conid?: string; marketDataType?: number; ts?: string } }> };
    const matches = Array.isArray(body.watchlist) ? body.watchlist.filter(row => row.instrumentId === ticket.instrumentId) : [];
    const row = matches[0];
    if (body.connected !== true || matches.length !== 1 || row.subscribed !== true || row.conid !== ticket.conid ||
        !row.marketState || row.marketState.conid !== ticket.conid || row.marketState.marketDataType !== 1 || typeof row.marketState.ts !== "string")
      throw new Error("STRATEGY_PRICE_UNAVAILABLE");
    return { effectiveConfigHash: tradingConfiguration.loaded.effectiveHash, observedAt: row.marketState.ts };
  },
  repo,
  assessAiRisk: readFreshAiRisk,
  ensureBrokerSession: async () => {
    const { accountId } = await ensureBrokerSession();
    return { accountId };
  },
  buildPositionGuard: () =>
    lastActiveAccountId !== null
      ? {
          kind: "available",
          accountId: lastActiveAccountId,
          sessionId: EXECUTION_PROCESS_OWNER_ID,
          maxSnapshotAgeMs:
            config.EXECUTION_POSITION_GUARD_MAX_AGE_S * 1000,
        }
      : { kind: "unavailable", reason: "no_active_account" },
  reconciliationGate: () =>
    buildReconciliationSubmissionGate({
      maxAgeSeconds: config.EXECUTION_READY_RECONCILIATION_MAX_AGE_S,
    }),
  prepareBrokerPlan: async ({ order, accountId, clientOrderId }) =>
    tws.prepareBrokerOrderPlan(order, accountId, config.EXECUTION_DEFAULT_TIF, {
      proposedOrderId: order.id ?? null,
      clientOrderId,
    }),
  dispatcher: {
    dispatch: async ({ prepared, windowDeadlineMs, sendWithEntryPermit }) => tws.dispatchPreparedOrder(prepared, windowDeadlineMs, sendWithEntryPermit),
  },
  assertKillSwitchOk: async (input) => {
    await assertKillSwitchOk({
      instrument: input.instrument,
      positionEffect:
        (input.positionEffect ?? undefined) as
          | "OPEN_OR_ADD"
          | "CLOSE_OR_REDUCE"
          | undefined,
    });
  },
  recordAlert: async (input) => {
    await alerts.record(input);
  },
  triggerReconciliation: () => reconScheduler.triggerNow(),
  ownerId: EXECUTION_PROCESS_OWNER_ID,
  allowMarketOrder: SERVER_ALLOW_MARKET_ORDER,
  allowCrossContractExposure: SERVER_ALLOW_CROSS_CONTRACT_EXPOSURE,
  bindingAuthority: instrumentBindingAuthority,
  defaultTif: config.EXECUTION_DEFAULT_TIF,
  onSnapshotInvalidated: markSnapshotInvalidated,
  refreshBrokerSnapshot: refreshBrokerPositionSnapshot,
});

app.get("/health", async () => ({ ok: true, twsConnected: tws.isConnected() }));


app.get("/ready", async (request, reply) => {
  const auditWriteAvailable = await probeAuditWriteAvailable();

  const guardCfg = envGuardConfig();
  const whitelist = whitelistForEnvironment(guardCfg);
  const accountAllowed =
    lastActiveAccountId !== null && whitelist.includes(lastActiveAccountId);

  const durable = await loadDurableReadiness({
    repository: reconRepo, sessionId: EXECUTION_PROCESS_OWNER_ID, now: () => new Date(),
    current: () => ({ accountId: lastActiveAccountId, generation: tws.getConnectionGeneration(), connected: tws.isConnected() }),
  });

  const result = evaluateReadiness({
    now: new Date(),
    environment: config.IBKR_ENVIRONMENT,
    tradingEnabled: config.tradingEnabled,
    brokerSocketUp: tws.isConnected(),
    activeAccountId: lastActiveAccountId,
    accountAllowedByEnvironment: accountAllowed,
    auditWriteAvailable,
    lastReconciliationAt: durable.lastReconciliationAt,
    reconciliationMaxAgeSeconds:
      config.EXECUTION_READY_RECONCILIATION_MAX_AGE_S,
    // Round-7 blocker: surface broker-driven snapshot refresher
    // health so a stale / in-flight / failed refresh flips
    // `/ready` to 503. The write path is fail-closed either way,
    // but operators must see the difference between "broker
    // socket up but write path fail-closed" and "everything OK".
    positionSnapshotHealth:
      lastActiveAccountId !== null
        ? toReadinessSnapshotHealth(
            snapshotHealthByAccount.get(lastActiveAccountId),
          )
        : undefined,
    reconciliationRunHealth: durable.reconciliationRunHealth,
  });

  const admission = await configurationRuntime.admission();
  return reply.code(admission.allowed ? result.statusCode : 503).send({ ...result.body,
    ready: result.body.ready && admission.allowed,
    reasons: [...result.body.reasons, ...admission.reasons],
    configuration: configurationRuntime.diagnostics(configurationMetadataRoutes.evidence()),
  });
});

app.setErrorHandler((error, request, reply) => {
  if (error instanceof EnvironmentGuardError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      reason: error.reason,
    });
  }
  if (isDatabaseUnavailable(error)) return reply.code(503).send({ error: "DATABASE_UNAVAILABLE" });
  reply.send(error);
});

app.get("/execution/kill-switch", async () => {
  return evaluateKillSwitch();
});

app.post("/execution/reconciliation", async (_request, _reply) => {
  // PR15 — legacy compat alias. Delegates to the new
  // authoritative runner via the scheduler. Retained ONLY so
  // pre-PR15 operator scripts keep working; new callers should
  // use `POST /execution/reconciliation/run`.
  const report = await reconScheduler.triggerNow();
  return { report };
});

app.get("/execution/alerts", async (request) => {
  const query = z
    .object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
    .parse(request.query ?? {});
  const rows = await repo.listSystemAlerts(query.limit);
  return { alerts: rows };
});

app.post("/execution/alerts/test", async (request) => {
  const body = z
    .object({
      severity: z.enum(["info", "warn", "error", "CRITICAL"]).default("warn"),
      message: z.string().default("Test alert from /execution/alerts/test"),
    })
    .parse(request.body ?? {});
  await alerts.record({
    severity: body.severity,
    kind: "system",
    message: body.message,
    payload: { triggeredAt: new Date().toISOString() },
  });
  return { ok: true };
});

app.post("/execution/bootstrap", async () => {
  const { accountId, accounts } = await ensureBrokerSession();
  return {
    socket: {
      host: config.IB_SOCKET_HOST,
      port: config.IB_SOCKET_PORT,
      clientId: config.EXECUTION_CLIENT_ID,
    },
    accountId,
    accounts,
  };
});

// Round-7 blocker: explicit trigger for the broker-driven
// position snapshot refresh. Used by operators (post-manual-
// trade / after external reconciliation) and by internal
// callers that observed a broker-side change outside the fill
// event path. Coalesced per-account; response reflects the
// outcome of the (possibly in-flight) refresh.
app.post("/execution/refresh-position-snapshot", async (_request, reply) => {
  const { accountId } = await ensureBrokerSession();
  await refreshBrokerPositionSnapshot(accountId);
  const health = snapshotHealthByAccount.get(accountId);
  if (!health || health.kind === "healthy") {
    return { accountId, status: health?.kind ?? "never" };
  }
  return reply.code(503).send({
    accountId,
    status: health.kind,
    ...(health.kind === "failed" ? { error: health.error } : {}),
  });
});

app.get("/execution/account/summary", async (request, reply) => {
  const query = z
    .object({
      force: z.coerce.boolean().default(false),
    })
    .parse(request.query ?? {});

  const { accountId, accounts } = await ensureBrokerSession();
  await syncRecentExecutions(accountId);

  if (
    !query.force &&
    accountSnapshotCache &&
    accountSnapshotCache.accountId === accountId &&
    Date.now() - accountSnapshotCache.fetchedAtMs < 10_000
  ) {
    const cumulative = await repo.getCumulativeRealizedPnL({
      baseCurrency: config.IB_CURRENCY,
      fxToBaseByCurrency: accountSnapshotCache.snapshot.fxToBaseByCurrency,
    });
    return {
      source: "cache",
      accounts,
      ...accountSnapshotCache.snapshot,
      totals: {
        ...accountSnapshotCache.snapshot.totals,
        dailyRealizedPnL: accountSnapshotCache.snapshot.totals.realizedPnL,
        cumulativeRealizedPnL: cumulative.pnl,
      },
      diagnostics: {
        cumulativeRealizedPnLComplete: cumulative.complete,
        cumulativeRealizedPnLMissingCommissionReports:
          cumulative.missingCommissionReports,
        cumulativeRealizedPnLMissingFxRates: cumulative.missingFxRates,
      },
    };
  }

  if (!accountSnapshotInFlight) {
    accountSnapshotInFlight = tws.getAccountSnapshot(accountId).finally(() => {
      accountSnapshotInFlight = null;
    });
  }

  const snapshot = await accountSnapshotInFlight;
  const cumulative = await repo.getCumulativeRealizedPnL({
    baseCurrency: config.IB_CURRENCY,
    fxToBaseByCurrency: snapshot.fxToBaseByCurrency,
  });
  accountSnapshotCache = {
    accountId,
    fetchedAtMs: Date.now(),
    snapshot,
  };

  // PR14 round-7 blocker — snapshot persistence is NO LONGER
  // fire-and-forget. Await the broker-driven refresher so:
  //   - the write-path guard consulted immediately after this
  //     HTTP response is guaranteed to see either the freshly
  //     persisted snapshot (success) or `complete=false`
  //     (in-flight / failed) — never a stale flat snapshot;
  //   - `/ready` observes the failure state via
  //     `snapshotHealthByAccount` and reports the write path
  //     as not ready.
  // The refresher itself performs a second `getAccountSnapshot`
  // — the small extra cost is acceptable given this endpoint is
  // low-frequency (UI cache TTL 10 s). Coalesced when concurrent
  // requests arrive.
  await refreshBrokerPositionSnapshot(accountId);
  const snapshotHealth = snapshotHealthByAccount.get(accountId);
  if (snapshotHealth && snapshotHealth.kind === "failed") {
    // Round-8 blocker fix: snapshot persistence failed. The
    // display response is NOT returned as 200 with a live
    // snapshot — that would tempt callers to trust it. Return
    // 503 with the failure reason. The write path is
    // fail-closed and readiness is 503; the endpoint MUST NOT
    // paper over the failure with a happy 200.
    app.log.warn(
      { accountId, error: snapshotHealth.error },
      "account-summary: snapshot persistence failed — returning 503",
    );
    return reply.code(503).send({
      error: "position_snapshot_persistence_failed",
      accountId,
      reason: snapshotHealth.error,
      positionSnapshotPersistence: {
        status: "failed",
        error: snapshotHealth.error,
      },
    });
  }

  return {
    source: "live",
    accounts,
    ...snapshot,
    totals: {
      ...snapshot.totals,
      dailyRealizedPnL: snapshot.totals.realizedPnL,
      cumulativeRealizedPnL: cumulative.pnl,
    },
    diagnostics: {
      cumulativeRealizedPnLComplete: cumulative.complete,
      cumulativeRealizedPnLMissingCommissionReports:
        cumulative.missingCommissionReports,
      cumulativeRealizedPnLMissingFxRates: cumulative.missingFxRates,
    },
  };
});

registerResearchAuditRoute(app, { pool, store: researchStore });

app.get("/execution/orders", async (request) => {
  const query = z
    .object({
      limit: z.coerce.number().int().min(1).max(500).default(50),
      instrument: z.string().trim().optional(),
      side: z.enum(["BUY", "SELL", "HOLD"]).optional(),
      type: z.enum(["MKT", "LMT", "STP"]).optional(),
      qty: z.string().trim().optional(),
      status: z
        .enum([
          "PROPOSED",
          "REJECTED",
          "SUBMITTED",
          "FILLED",
          "CANCELLED",
          "SUPERSEDED",
          "EXPIRED",
        ])
        .optional(),
      risk: z.enum(["PASS", "REJECT"]).optional(),
      decisionSource: z
        .enum(["signal", "llm", "user", "user_override"])
        .optional(),
      aiDecision: z.enum(["EXECUTE", "REJECT"]).optional(),
    })
    .parse(request.query ?? {});

  let qty: number | undefined;
  if (query.qty) {
    const parsed = Number(query.qty);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid qty filter: ${query.qty}`);
    }
    qty = parsed;
  }

  const filters: OrderListFilters = {
    instrument: query.instrument || undefined,
    side: query.side,
    orderType: query.type,
    qty,
    status: query.status as ProposedOrderStatus | undefined,
    riskCheckStatus: query.risk,
    decisionSource: query.decisionSource,
    aiDecision: query.aiDecision,
  };

  return repo.listOrders(query.limit, filters);
});

app.get("/execution/trades", async (request) => {
  const query = z
    .object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
    })
    .parse(request.query ?? {});
  const trades = await repo.listTrades(query.limit);
  return { trades };
});

app.post("/execution/execute-proposed/:id", async (request, reply) => {
  const params = z
    .object({ id: z.coerce.number().int().positive() })
    .parse(request.params ?? {});
  const body = executeProposedBodySchema.parse(request.body ?? {});

  // Pre-lookup the order ONLY to read `.instrument` for the HTTP
  // mapper's message strings + to derive the actor. Every state
  // decision is made inside the service.
  const preview = await repo.getProposedOrderById(params.id);
  const fallbackActor: DecisionActor = body.overrideRejected
    ? "user_override"
    : ((body.actor as DecisionActor | undefined) ?? "user");
  const metadata = normalizeDecisionMetadata(body, fallbackActor);
  const outcome = await submissionService.executeProposed({
    proposedOrderId: params.id,
    overrideRejected: body.overrideRejected === true,
    decisionMetadata: metadata,
  });
  return sendSubmissionOutcome(reply, outcome, preview?.instrument ?? "");
});

app.post("/execution/reject-proposed/:id", async (request, reply) => {
  const params = z
    .object({ id: z.coerce.number().int().positive() })
    .parse(request.params ?? {});
  const body = rejectProposedBodySchema.parse(request.body ?? {});

  const order = await repo.getProposedOrderById(params.id);
  if (!order) {
    return reply
      .code(404)
      .send({ error: `proposed order id=${params.id} not found` });
  }

  if (order.status !== "PROPOSED") {
    return reply.code(409).send({
      error: `order id=${params.id} cannot be rejected (current=${order.status})`,
    });
  }

  const metadata = normalizeDecisionMetadata(body, body.actor ?? "user");
  metadata.aiDecision = "REJECT";
  if (!await repo.rejectPendingProposal(params.id, body.reason, metadata))
    return reply.code(409).send({ error: "proposal_no_longer_rejectable" });
  const fresh = await repo.getProposedOrderById(params.id);
  return { order: fresh };
});

registerCancelProposedRoute(app, {
  repository: repo, broker: tws,
  requestReconciliation: () => reconScheduler.triggerNow(),
});

function paperDailyContext() {
  return lastActiveAccountId && tws.isConnected() ? { accountId: lastActiveAccountId, sessionId: EXECUTION_PROCESS_OWNER_ID,
    connectionGeneration: tws.getConnectionGeneration(), nowMs: Date.now(), lastBrokerFillObservedAt,
    ...(accountingSource ? { accounting: accountingSource } : {}) } : null;
}
async function resolveOriginalManagementInstrument(id: string, originalProposalId?: number): Promise<BoundInstrument | undefined> {
  if (originalProposalId !== undefined) {
    const order = await repo.getProposedOrderById(originalProposalId);
    if (!order || order.instrumentId !== id) return undefined;
    if (order.strategyAttribution) return readOriginalStockManagementInstrument(pool, order.strategyAttribution);
  }
  return configurationRuntime.resolveManagementInstrument(id);
}
async function loadStockMetadata(bound: BoundInstrument, accountId: string) {
  const capability = getSupportedStockCapability(bound);
  if (!capability || accountId !== lastActiveAccountId || !tws.isConnected()) throw new Error("stock_metadata_account_unavailable");
  const generation = tws.getConnectionGeneration();
  const [observation, result] = await Promise.all([
    configurationMetadata.load({ contract: { broker: "ibkr", symbol: bound.brokerSymbol, conId: bound.conId,
      exchange: capability.exchange, primaryExchange: capability.primaryExchange, currency: capability.quoteCurrency,
      localSymbol: bound.localSymbol!, tradingClass: bound.tradingClass!, expectedMinTick: bound.minTick } }, accountId),
    pool.query(`SELECT generation,status,evidence,updated_at FROM instrument_session_schedules
      WHERE instrument_id=$1 AND conid=$2 AND use_rth=true`, [bound.instrumentId, String(bound.conId)]),
  ]);
  if (generation !== tws.getConnectionGeneration() || accountId !== lastActiveAccountId || !tws.isConnected()) throw new Error("stock_metadata_session_changed");
  const row = result.rows[0];
  return stockMetadataFromObservation(bound, accountId, { ...observation, sessionEvidence: row ? {
    generation: Number(row.generation), status: row.status, schedule: row.evidence, updatedAt: new Date(row.updated_at).toISOString(),
  } : null });
}

const accountingClockRecovery = accountingSource ? new AccountingClockRecoveryCoordinator({
  source: accountingSource,
  requestFreshCapture: () => reconScheduler.triggerFresh(),
  onState: async state => {
    const source = accountingSource!;
    app.log.info({ accountingClockRecovery: state }, "Stan automatycznego odzyskiwania rozliczeń zegara");
    if (state.state === "OPERATOR_REQUIRED" || state.state === "OUTCOME_UNKNOWN") {
      await lifecycleAlerts.recordFault({ accountId: source.settings.accountId, proposalId: null,
        code: "ACCOUNTING_CLOCK_RECOVERY_REQUIRED", evidence: { episodeId: state.episodeId, attemptCount: state.attemptCount } });
    } else if (state.state === "RECOVERED") {
      await lifecycleAlerts.resolveClockRecovery(source.settings.accountId, () => source.assertCurrent());
    }
  },
}) : undefined;

const fullCloseService = new FullCloseService(new CloseRepository(pool, repo), {
  durableFaults: true,
  ...(loadedAccounting ? { captureRuntimeOwner: () => { if (!accountingSource) throw new Error("ACCOUNTING_SOURCE_UNCONFIGURED"); return accountingSource.captureRuntimeOwner(); } } : {}),
  assertManagementAllowed: assertLifecycleManagement,
  context: async (instrumentId, originalProposalId) => {
    const accountId = lastActiveAccountId, generation = tws.getConnectionGeneration();
    if (!accountId || !tws.isConnected()) return null;
    const bound = await resolveOriginalManagementInstrument(instrumentId, originalProposalId);
    if (accountId !== lastActiveAccountId || generation !== tws.getConnectionGeneration() || !tws.isConnected()) return null;
    return { accountId, sessionId: EXECUTION_PROCESS_OWNER_ID, clientId: tws.getClientId(), generation, nowMs: Date.now(), bound: bound ?? null };
  },
  refresh: async () => {
    if (!lastActiveAccountId) throw new CloseConflict("close_account_unavailable");
    await refreshBrokerPositionSnapshot(lastActiveAccountId);
    if (!await reconScheduler.triggerFresh()) throw new CloseConflict("close_fresh_capture_unavailable");
  },
  evaluate: evaluateCloseEvidence,
  assessRisk: async (ticket, bound, context) => {
    const response = await fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`,
      { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new CloseConflict("close_quote_unavailable");
    const metadata = getSupportedStockCapability(bound) ? await loadStockMetadata(bound, context.accountId) : isWseBound(bound) ? await wseMetadata.load(bound, context.accountId) : undefined;
    return assessCloseRisk(ticket, bound, { ...context, nowMs: Date.now() }, await response.json(), metadata);
  },
  prepare: async (ticket, clientOrderId, originalProposalId) => {
    // Preparation is read-only at IBKR; the close proposal and marker commit before dispatch.
    const prepared = await tws.prepareBrokerOrderPlan(ticket, lastActiveAccountId!, "DAY",
      { proposedOrderId: originalProposalId, clientOrderId });
    return { normalizedTicket: prepared.normalizedTicket, payload: prepared,
      persistence: { clientOrderId, clientOrderHash: computeClientOrderHash(ticket), instrument: ticket.instrument,
        instrumentId: ticket.instrumentId, conid: ticket.conid ?? null, legs: prepared.legs } };
  },
  validatePrepared: (prepared, ticket, context) => {
    const failure = validatePersistedClosePrepared(prepared, ticket, context);
    if (failure) throw new CloseConflict(failure);
  },
  cancel: async (leg, context, owner) => {
    if (!leg.permId) throw new CloseConflict("close_cancel_perm_missing");
    const terminal = await tws.cancelOwnedOrder({ ...leg, conid: Number(leg.conid), permId: leg.permId,
      expectedGeneration: context.generation, observedAt: leg.observedAt }, owner);
    return { ...leg, status: "CANCELLED", confirmedAt: terminal.confirmedAt,
      generation: terminal.connectionGeneration, sessionId: context.sessionId };
  },
  dispatch: async (prepared, operation, context, owner) => {
    await tws.dispatchPreparedClose(prepared.payload as PreparedBrokerOrder, context.generation, Date.parse(operation.riskExpiresAt ?? ""), owner);
  },
  alert: async (operation, reason) => {
    await lifecycleAlerts.recordFault({ accountId: operation.accountId, proposalId: operation.originalProposalId,
      code: operation.state === "CANCEL_UNKNOWN" ? "CANCEL_UNKNOWN" : operation.state === "SUBMISSION_UNKNOWN" ? "SUBMISSION_UNKNOWN" : "CLOSE_BLOCKED",
      evidence: { operationId: operation.id, state: operation.state, reason } });
  },
});
tws.setCloseWriteGuard(() => assertLifecycleManagement());
const lifecycleStore = new LifecycleObserverRepository(pool, repo);
const lifecycleObserver = new LifecycleObserver(lifecycleStore, {
  currentContext: () => lastActiveAccountId ? { accountId: lastActiveAccountId, sessionId: EXECUTION_PROCESS_OWNER_ID } : null,
  context: async proposalId => {
    const order = await repo.getProposedOrderById(proposalId);
    return order?.instrumentId ? fullCloseService.deps.context(order.instrumentId, proposalId) : null;
  },
  refresh: () => fullCloseService.deps.refresh(),
  close: fullCloseService,
  faults: lifecycleAlerts,
  closePrice: async (bound, context) => {
    const response = await fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new CloseConflict("close_quote_unavailable");
    const body = await response.json() as { connected?: boolean; watchlist?: Array<{ instrumentId?: string; marketState?: { bid?: number } }> };
    const matches = body.watchlist?.filter(row => row.instrumentId === bound.instrumentId);
    const bid = matches?.length === 1 ? matches[0].marketState?.bid : undefined;
    if (body.connected !== true || typeof bid !== "number" || !Number.isFinite(bid) || bid <= 0)
      throw new CloseConflict("close_quote_unavailable");
    const ticket: SignalTicket = { instrument: bound.brokerSymbol, instrumentId: bound.instrumentId, conid: String(bound.conId),
      side: "SELL", positionEffect: "CLOSE_OR_REDUCE", orderType: "LMT", quantity: 1, entry: bid,
      reason: "Session deadline close", confidence: 1, riskCheckStatus: "PASS", timestamp: new Date().toISOString() };
    const metadata = await loadStockMetadata(bound, context.accountId);
    const risk = assessCloseRisk(ticket, bound, { ...context, nowMs: Date.now() }, body, metadata);
    if (!risk.ok) throw new CloseConflict(risk.reasons.join(","));
    return bid;
  },
  assertManagementAllowed: assertLifecycleManagement,
  automationEnabled: config.EXECUTION_LIFECYCLE_AUTOMATION_ENABLED === "true",
  adoptExisting: config.EXECUTION_LIFECYCLE_ADOPT_EXISTING === "true",
  exitBeforeCloseMinutes: (config.paperRunPolicy?.exitBeforeCloseMinutes ?? config.EXECUTION_EXIT_BEFORE_CLOSE_MINUTES),
  onHealth: healthy => { lifecycleLocallyHealthy = healthy; },
  logCritical: reason => app.log.error({ reason }, "Lifecycle supervision requires attention"),
});
const resolvedAlertRecovery = new ResolvedAlertRecovery(pool, {
  captureCause: startupCause,
  processId: EXECUTION_PROCESS_OWNER_ID,
  notification: notificationCheckpoint,
  validateEvidence: (db, accountId, proof) => validateAlertRecoveryRuntime({
    context: () => ({ accountId: lastActiveAccountId, configuredAccountId: loadedAccounting?.settings.accountId ?? null,
      sessionId: EXECUTION_PROCESS_OWNER_ID, generation: tws.getConnectionGeneration(), connected: tws.isConnected(), healthy: lifecycleLocallyHealthy }),
    assertAccountAllowed: () => assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true }),
    accounting: () => accountingSource,
    notification: notificationCheckpoint,
    captureCause: startupCause,
  }, db, accountId, proof),
  onSourceDrift: accountId => lifecycleAlerts.recordRecoveryDrift(accountId),
});
const lifecycleAlertWorker = new LifecycleAlertWorker(lifecycleAlerts, createTelegramLifecycleTransport({
  botToken: config.ALERT_TELEGRAM_BOT_TOKEN, chatId: config.ALERT_TELEGRAM_CHAT_ID,
}), { accountIds: config.allowedPaperAccounts, processId: EXECUTION_PROCESS_OWNER_ID, recovery: resolvedAlertRecovery });
registerEntryControlRoutes(app, {
  store: entryControls,
  context: entryControlContext,
  assertAccount: () => assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true }),
  resumeGate: async db => {
    await configurationRuntime.assertEntryAllowed();
    const identity = researchIdentity();
    if (!identity || !loadedResearch || tradingConfiguration.loaded.mode !== "bundle") throw new EntryControlError("RESEARCH_UNAVAILABLE");
    const context = entryControlContext();
    const deadline = await assertResearchResumeAllowed({ db, store: researchStore, identity,
      manifest: loadedResearch.manifest, accountId: context.accountId,
      instrumentIds: tradingConfiguration.loaded.configuration.instruments.filter(item => item.entryEnabled).map(item => item.id) });
    const permit = await entryControls.permit(db, context, entryPermitDependencies(context.accountId), { resuming: true });
    return { ...permit, validUntilMs: Math.min(deadline, permit.validUntilMs) };
  },
});
const policyAuthority = new PaperPolicyAuthority(pool, {
  policy: () => config.paperRunPolicy,
  assertDisabledPaused: async (db, accountId) => {
    assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
    if (config.IBKR_ENVIRONMENT !== "paper" || config.tradingEnabled || config.EXECUTION_ENTRIES_PAUSED !== "true" || accountId !== lastActiveAccountId)
      throw new PaperPolicyConflict("PAPER_POLICY_DISABLED_PAUSED_REQUIRED");
    const row = (await db.query("SELECT paused FROM execution_entry_controls WHERE account_id=$1", [accountId])).rows[0];
    if (row?.paused !== true) throw new PaperPolicyConflict("PAPER_POLICY_DURABLE_PAUSE_REQUIRED");
  },
  readiness: async (db, accountId) => {
    const generation = tws.getConnectionGeneration();
    const assertCurrent = () => {
      assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
      if (config.IBKR_ENVIRONMENT !== "paper" || config.tradingEnabled || config.EXECUTION_ENTRIES_PAUSED !== "true" ||
        config.EXECUTION_LIFECYCLE_AUTOMATION_ENABLED !== "true" || accountId !== lastActiveAccountId ||
        !tws.isConnected() || generation !== tws.getConnectionGeneration() || !lifecycleLocallyHealthy)
        throw new PaperPolicyConflict("PAPER_POLICY_OBSERVATION_UNAVAILABLE");
    };
    const permit = await entryControls.observationPermit(db, { accountId, sessionId: EXECUTION_PROCESS_OWNER_ID }, {
      assertCurrent, alertFailure: (client, account, processId) => lifecycleAlerts.entryFailure(client, account, processId),
    });
    const flat = await repo.assertPaperPolicyFlat(db, accountId, EXECUTION_PROCESS_OWNER_ID, generation);
    return { ...permit, validUntilMs: Math.min(permit.validUntilMs, Date.parse(String(flat.positionObservedAt)) + 10000, Date.parse(String(flat.snapshotCapturedAt)) + 10000),
      evidence: { ...flat, connectionGeneration: generation, sessionId: EXECUTION_PROCESS_OWNER_ID } };
  },
});
registerPaperPolicyControl(app, { authority: policyAuthority, account: () => {
  assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
  if (!lastActiveAccountId) throw new PaperPolicyConflict("PAPER_POLICY_ACCOUNT_UNAVAILABLE");
  return lastActiveAccountId;
} });
app.get("/execution/lifecycle/supervision", async () => {
  assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
  const rows = await pool.query("SELECT * FROM lifecycle_supervision WHERE account_id=$1 ORDER BY original_proposal_id DESC LIMIT 100", [lastActiveAccountId]);
  return { observer: lifecycleObserver.status(), automationEnabled: config.EXECUTION_LIFECYCLE_AUTOMATION_ENABLED === "true",
    tradingEnabled: config.tradingEnabled, accounting: accountingSource?.status() ?? null, positions: rows.rows,
    alertRecoveryHoldReason: resolvedAlertRecovery.holdReason(lastActiveAccountId!),
    alertRecoveryHoldCause: resolvedAlertRecovery.holdCause(lastActiveAccountId!), alerts: await lifecycleAlerts.readStatus(lastActiveAccountId!, EXECUTION_PROCESS_OWNER_ID) };
});
const diagnosticPool = new Pool({ connectionString: config.POSTGRES_URL, max: 2, connectionTimeoutMillis: 2000, query_timeout: 3000, statement_timeout: 2500 });
observePostgresPoolErrors(diagnosticPool, error => app.log.error({ cause: startupCause(error) }, "Diagnostic database connection unavailable"));
const diagnosticRepository = new ExecutionRepository(diagnosticPool);
const diagnosticReadModel = createDiagnosticReadModel({
  pool: diagnosticPool, currentAccountId: () => lastActiveAccountId, currentSessionId: () => EXECUTION_PROCESS_OWNER_ID,
  readWshRefreshState: identity => researchStore.readWshRefreshState(identity, diagnosticPool),
  runtimeControls: () => ({ tradingEnabled: config.tradingEnabled, entriesPaused: config.EXECUTION_ENTRIES_PAUSED === "true", automationEnabled: config.EXECUTION_LIFECYCLE_AUTOMATION_ENABLED === "true" }),
  configuration: () => {
    const loaded = tradingConfiguration.loaded;
    return { configHash: loaded.mode === "bundle" ? loaded.effectiveHash : null,
      instruments: instrumentBindingAuthority.listBoundInstruments().map(bound => {
        const configured = loaded.mode === "bundle" ? loaded.configuration.instruments.find(i => i.id === bound.instrumentId) : null;
        const instances = loaded.mode === "bundle" ? loaded.configuration.strategyInstances.filter(i => configured?.strategySelection.instanceIds.includes(i.id)) : [];
        return { id: bound.instrumentId, symbol: bound.brokerSymbol, listing: bound.exchange, conId: String(bound.conId),
          sessionIdentity: buildInstrumentSessionIdentity(bound.instrument, bound),
          entryEnabled: configured?.entryEnabled, monitoringEnabled: configured?.monitoringEnabled,
          implementationId: instances.length === 1 ? instances[0].implementationId : null,
          instanceId: instances.length === 1 ? instances[0].id : null, revision: instances.length === 1 ? instances[0].revision : null,
          instances: instances.map(i => ({ implementationId: i.implementationId, instanceId: i.id, revision: i.revision, enabled: i.enabled })) };
      }) };
  },
  readWatchlist: async () => {
    const response = await fetch(`${config.EXECUTION_INGESTION_BASE_URL.replace(/\/$/, "")}/watchlist`, { signal: AbortSignal.timeout(3000), redirect: "error" });
    if (!response.ok) throw Error("DIAGNOSTIC_QUOTES_UNAVAILABLE");
    return response.json();
  },
  roundTrip: async proposalId => {
    const accountId = lastActiveAccountId, sessionId = EXECUTION_PROCESS_OWNER_ID;
    if (!accountId) return null;
    const evidence = await diagnosticRepository.getRoundTripEvidence(proposalId, accountId);
    if (!evidence || evidence.lifecycle.order.executionAccountId !== accountId) return null;
    const order = evidence.lifecycle.order;
    const bound = order.strategyAttribution
      ? await readOriginalStockManagementInstrument(diagnosticPool, order.strategyAttribution)
      : order.instrumentId ? await configurationRuntime.resolveManagementInstrument(order.instrumentId) : null;
    return evaluateRoundTrip(evidence, { accountId: lastActiveAccountId === accountId ? accountId : null, sessionId, nowMs: Date.now(), bound: bound ?? null });
  },
});
registerDiagnosticRoutes(app, { token: config.EXECUTION_API_TOKEN ?? "", read: query => diagnosticReadModel.read(query),
  privacy: () => ({ accountIds: [...config.allowedPaperAccounts, ...config.allowedLiveAccounts],
    secrets: Object.entries(process.env).filter(([key]) => /TOKEN|SECRET|PASSWORD|API_KEY|CHAT_ID/.test(key)).map(([, value]) => value ?? "") }) });
registerFullCloseRoutes(app, fullCloseService);

registerLifecycleRoutes(app, {
  repository: repo,
  currentAccountId: () => lastActiveAccountId,
  currentSessionId: () => EXECUTION_PROCESS_OWNER_ID,
  boundInstrument: async (id, order) => (await resolveOriginalManagementInstrument(id, order?.id)) ?? null,
});

registerExecuteTicketRoute(app, { service: submissionService, directTicketRefused: ticket => {
  void alerts.record({ severity: "warn", kind: "direct_ticket_migrated",
    message: `direct-ticket path refused (persist=false) — reconciliation requires durable intent. Instrument=${ticket.instrument}`,
    payload: { instrument: ticket.instrument, side: ticket.side, quantity: ticket.quantity } }).catch(() => undefined);
} });
registerStockMarketRoutes(app, { currentAccountId: () => lastActiveAccountId,
  boundInstrument: id => instrumentBindingAuthority.getBoundInstrument(id),
  assertAccountAllowed: accountId => assertActiveAccountAllowed(envGuardConfig(), accountId, { requireKnownAccount: true }),
  loadMetadata: loadStockMetadata,
});


async function main(): Promise<void> {
  // Validate the schema before HTTP or broker work; only availability failures retry.
  await initializeWithDatabaseRetry(async () => {
    await repo.init();
    for (const accountId of config.allowedPaperAccounts) await entryControls.adopt(accountId, config.tradingEnabled);
    await configurationRuntime.initialize();
    if (loadedResearch && tradingConfiguration.loaded.mode === "bundle") {
      await researchStore.registerManifest({ manifest: loadedResearch.manifest, configuration: tradingConfiguration.loaded.configuration,
        tradingEnabled: config.TRADING_ENABLED === "true", adopt: process.env.RESEARCH_ADOPT_MANIFEST === "true" });
      await researchStore.observe({ ...researchIdentity()!, service: "execution-engine",
        processId: configurationRuntime.processId, tradingEnabled: config.TRADING_ENABLED === "true" });
    }
    if (config.paperRunPolicy) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const adoption = await adoptPaperEntryBudget(client, config.paperRunPolicy, { tradingEnabled: config.TRADING_ENABLED === "true" });
        await client.query("COMMIT");
        if (!adoption.ok) throw new Error(adoption.reason);
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }
    configurationRuntime.startHeartbeat(error => app.log.error({ err: error }, "configuration heartbeat failed"));
    app.log.info("database migrations up to date");
  }, { signal: startupAbort.signal, onRetry: (error, retryMs) => {
    app.log.warn({ cause: startupCause(error), startupState: "WAITING_DATABASE", retryMs }, "Database startup will retry");
  } });
  if (loadedResearch && tradingConfiguration.loaded.mode === "bundle") {
      const observeResearch = () => researchStore.observe({ ...researchIdentity()!, service: "execution-engine",
        processId: configurationRuntime.processId, tradingEnabled: config.TRADING_ENABLED === "true" });
      const heartbeat = setInterval(() => { void observeResearch().catch(error => app.log.error({ err: error }, "research observation failed")); }, 10_000);
      heartbeat.unref();
      app.addHook("onClose", async () => { clearInterval(heartbeat); });
  }

  // Phase 1 / PR2: enforce Bearer auth on every non-public route,
  // stamp x-correlation-id on every response, and write one audit row
  // per request in onResponse. Registered AFTER repo.init() so the
  // execution_audit_log table exists before the first insert.
  const burstTracker = new AuthFailureBurstTracker((burst) => {
    void alerts.record({
      severity: "warn",
      kind: "auth_failure_burst",
      message: `Auth failure burst: ${burst.count} 401s from ip=${burst.ip ?? "unknown"} within ${burst.windowMs}ms`,
      payload: {
        ip: burst.ip,
        count: burst.count,
        windowMs: burst.windowMs,
      },
    }).catch(error => app.log.error({ cause: startupCause(error) }, "Alert persistence unavailable"));
  });
  const expectedToken = config.EXECUTION_API_TOKEN ?? "";
  if (!expectedToken) {
    app.log.warn(
      "EXECUTION_API_TOKEN is empty; every /execution/* request will be denied. " +
        "Set EXECUTION_API_TOKEN in .env (openssl rand -hex 32) to allow clients through.",
    );
  }
  registerExecutionAuth(app, {
    token: expectedToken,
    publicPaths: new Set(["/health"]),
    burstTracker,
    writeAudit: (row) => repo.insertExecutionAuditLog(row),
    logger: app.log,
  });

  // Environment guard for every mutating /execution/* request.
  // Registered after auth so unauthenticated callers still receive 401
  // instead of 423. Rejections throw EnvironmentGuardError which the
  // global error handler translates into HTTP 423 Locked.
  app.addHook("preHandler", async (request) => {
    if (
      request.method !== "POST" &&
      request.method !== "PUT" &&
      request.method !== "PATCH" &&
      request.method !== "DELETE"
    ) {
      return;
    }
    if (!request.url.startsWith("/execution/")) return;
    const cfg = envGuardConfig();
    if (
      isWriteGuardExempt(
        request.method,
        request.routeOptions.url ?? request.url,
      )
    ) {
      // PR15.3 r4 hostile-review Finding 1 — exempt / risk-reducing
      // endpoints (cancel-proposed, reconciliation operator surface)
      // BYPASS ONLY the administrative write kill switch. Environment,
      // account allowlist, and known-account requirement STILL apply.
      // Bearer + audit (registered earlier) STILL run. This prevents a
      // pre-r4 shape where `isWriteGuardExempt(...) → return` let a
      // cancel-proposed request through with no account check at all.
      assertActiveAccountAllowed(cfg, lastActiveAccountId, {
        requireKnownAccount: true,
      });
      return;
    }
    assertEnvironmentAllowsWrite(cfg, lastActiveAccountId);
  });

  registerAccountingRoutes(app, { source: accountingSource, recoveryEnvironment: () => envGuardConfig(), assertAccount: () => {
    assertActiveAccountAllowed(envGuardConfig(), lastActiveAccountId, { requireKnownAccount: true });
    if (accountingSource && lastActiveAccountId !== accountingSource.settings.accountId) throw new Error("ACCOUNTING_IDENTITY_INVALID");
  }, entriesPaused: async () => config.EXECUTION_ENTRIES_PAUSED === "true" || Boolean(lastActiveAccountId && (await entryControls.read(lastActiveAccountId)).control?.paused) });

  // PR15 — register reconciliation routes.
  registerReconciliationRoutes(app, {
    reconRepo,
    scheduler: reconScheduler,
    resolveTokenProvider: () =>
      config.EXECUTION_RECONCILIATION_RESOLVE_TOKEN?.length
        ? config.EXECUTION_RECONCILIATION_RESOLVE_TOKEN
        : null,
    currentSessionId: () => EXECUTION_PROCESS_OWNER_ID,
    currentAccountId: () => lastActiveAccountId,
    maxAgeSeconds: config.EXECUTION_READY_RECONCILIATION_MAX_AGE_S,
    snapshotMaxAgeSeconds: () =>
      config.EXECUTION_READY_RECONCILIATION_MAX_AGE_S,
  });

  const address = await app.listen({
    port: config.EXECUTION_PORT,
    host: config.EXECUTION_BIND_HOST,
  });
  app.log.info(`execution-engine listening on ${address}`);
  accountingSource?.start();
  void accountingSource?.initialize().catch(error => app.log.error({ err: error }, "Accounting runtime startup unavailable"));

  // PR15 — start the reconciliation scheduler. It ticks based on
  // config.RECONCILIATION_* env vars; the runner acquires a
  // session-scoped `recon:<account>` advisory lock and publishes
  // RUNNING → final status via two short `snap:<account>` xact
  // locks around Phase B broker reads.
  reconScheduler.start();
  accountingClockRecovery?.start();
  lifecycleObserver.start();
  brokerSessionRecovery.start();
  void lifecycleAlertWorker.start().catch(() => {
    lifecycleLocallyHealthy = false;
    app.log.error("Lifecycle alert worker failed to start; entries remain blocked");
  });


}

let shuttingDown = false;
async function shutdown(exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  startupAbort.abort();
  configurationRuntime.stopHeartbeat();
  let disconnected = true;
  try { tws.disconnect(); } catch (error) { disconnected = false; app.log.error({ cause: startupCause(error) }, "Execution transport shutdown failed"); }
  const healthy = await drainShutdown([
    { name: "broker-session", close: () => brokerSessionRecovery.stop() },
    { name: "accounting-clock", close: () => accountingClockRecovery?.stop() },
    { name: "accounting-source", close: () => accountingSource?.close() },
    { name: "lifecycle-observer", close: () => lifecycleObserver.stop() },
    { name: "lifecycle-alerts", close: () => lifecycleAlertWorker.stop() },
    { name: "reconciliation", close: () => reconScheduler.stop() },
    { name: "http", close: () => app.close() },
    { name: "diagnostic-pool", close: () => diagnosticPool.end() },
    { name: "operational-pool", close: () => pool.end() },
  ], (step, error) => app.log.error({ step, cause: startupCause(error) }, "Shutdown step failed"));
  process.exit(healthy && disconnected ? exitCode : 1);
}

main().catch(err => {
  if (shuttingDown) return;
  app.log.error({ cause: startupCause(err), startupState: "CONFIGURATION_HOLD" }, "Execution startup failed");
  void shutdown(1);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void shutdown(0); });
