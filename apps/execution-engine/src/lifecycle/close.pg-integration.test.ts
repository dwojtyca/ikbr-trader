import { LifecycleObserverRepository, pinLifecycleEntryPolicy, assertLifecycleEntryDeadline } from './observer-repository.js';
import { LifecycleObserver } from './observer.js';
import { LegacyResearchCompatibilityRepository } from "../research-entry-guard.fixture.js";
import { focusedSubmissionTestSessionGuard } from "../session-entry-guard.fixture.js";
import { stockMetadataFixture } from "../stock-market-test-fixture.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { AccountingSourceService } from "../accounting/source-service.js";
import { AccountingSourceStore } from "../accounting/source-store.js";
import { Pool, type PoolClient } from "pg";
import {
  InstrumentBindingAuthority,
  InstrumentRegistry,
  type Instrument,
  type SignalTicket,
} from "@ikbr/shared";
import { computeClientOrderHash } from "@ikbr/shared/client-order-hash";
import { findAccountReservation } from "../ai-proposal-review.js";
import { runMigrations } from "../migrations.js";
import { ReconciliationRunner } from "../reconciliation/runner.js";
import { ReconciliationScheduler } from "../reconciliation/scheduler.js";
import { IbBrokerReconciliationAdapter } from "../reconciliation/ib-broker-adapter.js";
import { TwsExecutionClient, type PreparedBrokerOrder, type RuntimeOwnerGuard } from "../tws-execution-client.js";
import { AccountingSourceOwner, accountingOwnerLockKey } from "../accounting/source-owner.js";
import { accountingHash, type SourceSettingsV1 } from "../accounting/types.js";
import { withRuntimeOwnerPermit } from "../runtime-owner-permit.js";
import type { AccountingJoin } from "../accounting/types.js";
import { ReconciliationRepository } from "../reconciliation/repository.js";
import type { BrokerReconciliationSnapshot } from "../reconciliation/broker-adapter.js";
import { deriveParentOrderRef } from "../reconciliation/order-ref.js";
import { CloseRepository } from "./close-repository.js";
import { FullCloseService } from "./close-service.js";
import { evaluateCloseEvidence } from "./close-evidence.js";
import {
  assessCloseRisk,
  validatePersistedClosePrepared,
} from "./close-risk.js";
import type { CloseContext } from "./close-types.js";
const connection = process.env.TEST_POSTGRES_URL;
const accountId = "DU-CLOSE",
  sessionId = "close-session";
const instrument: Instrument = {
  id: "test",
  displayName: "Test",
  broker: "ibkr",
  brokerSymbol: "TEST",
  exchange: "SMART",
  assetClass: "stock",
  currency: "USD",
  metadata: { tags: [] },
  session: {
    useRegularTradingHours: true,
    timezone: "America/New_York",
    sessionTemplate: "us_stock_rth",
  },
  trading: {
    executionEnabled: true,
    signalGenerationEnabled: true,
    aiAnalysisEnabled: true,
    monitoringEnabled: true,
  },
  risk: {
    maxLeverage: 1,
    allowOvernight: false,
    quantityUnit: "shares",
    maxQuantity: 1,
    maxSpread: 1,
    maxSlippage: 1,
  },
  executionPolicy: {
    strategyId: "test",
    expectedDirection: "LONG",
    timeframe: "1m",
    quantity: 1,
    maxQuantity: 1,
    quantityUnit: "shares",
    allowedOrderTypes: ["LMT"],
    defaultOrderType: "LMT",
    timeInForce: "DAY",
    outsideRth: false,
    transmit: true,
    priceTickSize: 0.01,
    priceRoundingMode: "nearest",
  },
};
async function createFixture(currency: "USD" | "PLN", accounting?: AccountingJoin) {
  const exchange = currency === "PLN" ? "WSE" : "SMART";
  const selectedInstrument: Instrument = { ...instrument, currency, exchange, primaryExchange: currency === "PLN" ? "WSE" : "NASDAQ", conId: 123, localSymbol: "TEST", tradingClass: "TEST",
    session: currency === "PLN" ? { useRegularTradingHours: true, timezone: "Europe/Warsaw", sessionTemplate: "wse_stock_rth" } : instrument.session };
  const database = `close_${randomUUID().replaceAll("-", "")}`,
    url = new URL(connection!);
  url.pathname = "/postgres";
  const admin = new Pool({ connectionString: url.toString() });
  await admin.query(`CREATE DATABASE ${database}`);
  url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString() });
  await runMigrations(pool);
  const execution = new LegacyResearchCompatibilityRepository(pool,undefined,undefined,focusedSubmissionTestSessionGuard),
    repo = new CloseRepository(pool, execution),
    reconciliation = new ReconciliationRepository(pool);
  const authority = new InstrumentBindingAuthority(
    new InstrumentRegistry([selectedInstrument]),
    [
      {
        instrumentId: "test",
        conId: 123,
        localSymbol: "TEST",
        tradingClass: "TEST",
        exchange,
        currency,
        minTick: 0.01,
      },
    ],
  );
  const bound = authority.getBoundInstrument("test")!;
  const attempt = new Date(Date.now() - 3000),
    ticket: SignalTicket = {
      instrument: "TEST",
      instrumentId: "test",
      conid: "123",
      side: "BUY",
      orderType: "LMT",
      quantity: 1,
      entry: 100,
      stop: 99,
      takeProfit: 102,
      reason: "fixture",
      confidence: 1,
      riskCheckStatus: "PASS",
      timestamp: attempt.toISOString(),
    };
  const inserted = await pool.query(
    `INSERT INTO proposed_orders(instrument,instrument_id,conid,side,order_type,quantity,entry,stop,take_profit,reason,confidence,risk_check_status,status,strategy,execution_account_id,execution_attempted_at,client_order_hash,client_order_id) VALUES('TEST','test','123','BUY','LMT',1,100,99,102,'fixture',1,'PASS','FILLED','test',$1,$2,$3,'entry') RETURNING id`,
    [accountId, attempt, computeClientOrderHash(ticket)],
  );
  const id = Number(inserted.rows[0].id);
  await pool.query(
    `INSERT INTO proposal_ai_reviews(proposed_order_id,client_order_hash,instrument_id,conid,account_id,session_id,status,expires_at,decision_json,decided_at,delivery_started_at) VALUES($1,$2,'test','123',$3,$4,'APPROVED',$5,$6,$7,$7)`,
    [
      id,
      computeClientOrderHash(ticket),
      accountId,
      sessionId,
      new Date(attempt.getTime() + 120000),
      JSON.stringify({
        decision: "EXECUTE",
        reason: "approved",
        confidence: 1,
        model: "test",
        promptVersion: "1",
      }),
      new Date(attempt.getTime() - 100),
    ],
  );
  for (const [index, role] of ["PARENT", "TP", "SL"].entries())
    await pool.query(
      `INSERT INTO broker_order_links(proposed_order_id,account_id,role,role_ordinal,broker_order_id,perm_id,order_ref) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        accountId,
        role,
        index === 0 ? 0 : 1,
        String(101 + index),
        String(1001 + index),
        `entry-${role}`,
      ],
    );
  for (const role of ["PARENT", "TP", "SL"])
    await pool.query(
      "INSERT INTO broker_order_ref_map(broker_order_ref,client_order_id,proposed_order_id,role) VALUES($1,'entry',$2,$3)",
      [`entry-${role}`, id, role],
    );
  const state = {
    wseFailure: "" as string,
    generation: 1,
    working: ["TP", "SL"],
    position: 1,
    originalFilled: true,
    exitFilled: false,
    closeFilled: false,
    closeWorking: false,
    closeRef: "",
    closeId: "201",
    prepares: 0,
    dispatches: 0,
    cancels: [] as string[],
    alerts: [] as string[],
    failCancel: false,
    unknownDispatch: false,
    alterPrice: false,
    disconnectAfterPrepare: false,
    claimTamper: false,
    invalidRiskIdentity: false,
    expiredRisk: false,
    tpFillDuringCancel: false,
    fractionalFill: false,
    useRunner: false,
    extraPreparedLeg: false,
    wrongPreparedId: false,
    invalidateBeforeClaim: false,
    newerFlatBeforeClaim: false,
    refreshBarrierWaits: 0,
  };
  const context = (): CloseContext => ({
    accountId,
    sessionId,
    clientId: 7,
    generation: state.generation,
    nowMs: Date.now(),
    bound,
  });
  const refresh = async (options?: { barrierOffsetMs: number }) => {
    const deadline = performance.now() + 200;
    const barrierSample = options
      ? await pool.query<{ barrier_at: Date; now: Date }>(
        `UPDATE lifecycle_close_operations SET barrier_at=clock_timestamp()+($2::integer * interval '1 millisecond')
         WHERE original_proposal_id=$1 RETURNING barrier_at,clock_timestamp() AS now`, [id, options.barrierOffsetMs])
      : await pool.query<{ barrier_at: Date | null; now: Date }>(
        `SELECT (SELECT barrier_at FROM lifecycle_close_operations WHERE original_proposal_id=$1) AS barrier_at,
         clock_timestamp() AS now`, [id]);
    assert.equal(barrierSample.rowCount, 1, "fixture refresh barrier sample missing");
    const barrier = barrierSample.rows[0].barrier_at;
    if (barrier) {
      let dbNow = barrierSample.rows[0].now.getTime();
      const barrierMs = barrier.getTime();
      for (;;) {
        const diagnostics = `barrier=${barrier.toISOString()} dbNow=${new Date(dbNow).toISOString()}`;
        assert.ok(performance.now() <= deadline, `fixture barrier wait exceeded 200ms: ${diagnostics}`);
        assert.ok(Math.abs(dbNow - Date.now()) <= 100, `fixture DB/host clock skew exceeds 100ms: ${diagnostics}`);
        assert.ok(barrierMs - dbNow <= 100, `fixture barrier is more than 100ms ahead of DB clock: ${diagnostics}`);
        if (dbNow > barrierMs) break;
        state.refreshBarrierWaits++;
        await new Promise(resolve => setTimeout(resolve, Math.max(1, barrierMs - dbNow + 1)));
        dbNow = (await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now.getTime();
      }
    }
    const observedAt = (await pool.query<{ now: Date }>(
      "SELECT clock_timestamp() AS now",
    )).rows[0].now;
    const { generation } = await execution.beginPositionSnapshotRefresh({
      accountId,
      sessionId,
      observedAt,
    });
    await execution.completePositionSnapshotRefresh({
      accountId,
      sessionId,
      generation,
      observedAt,
      positions: state.position
        ? [{ instrument: "TEST", conid: "123", quantity: state.position }]
        : [],
    });
    const db = await pool.connect();
    try {
      const { runId } = await reconciliation.publishRunning(db, {
        accountId,
        sessionId,
        runTimeoutMs: 1000,
      });
      if (barrier) {
        const startedAt = (await db.query<{ started_at: Date }>(
          "SELECT started_at FROM reconciliation_runs WHERE id=$1", [runId],
        )).rows[0].started_at;
        assert.ok(startedAt.getTime() > barrier.getTime(),
          `fixture run must start after terminal barrier: started_at=${startedAt.toISOString()} barrier=${barrier.toISOString()}`);
      }
      const capture = (
        await db.query<{
          now: Date;
        }>("SELECT clock_timestamp() AS now")
      ).rows[0].now;
      const orders = state.working.map((role) => ({
        accountId,
        conId: "123",
        brokerOrderId: String(101 + ["PARENT", "TP", "SL"].indexOf(role)),
        permId: String(1001 + ["PARENT", "TP", "SL"].indexOf(role)),
        orderRef: `entry-${role}`,
        clientId: 7,
        status: "Submitted",
        remaining: 1,
        filled: 0,
        action: role === "PARENT" ? "BUY" : "SELL",
        observedAt: capture,
      }));
      for (const row of orders) Object.assign(row, { orderType: row.action === 'BUY' || row.orderRef.endsWith('TP') ? 'LMT' : 'STP',
        limitPrice: row.action === 'BUY' ? 100 : 102, stopPrice: 99, totalQuantity: 1, parentId: '101', ocaGroup: 'fixture-owned', ocaType: 2, tif: 'DAY' });
      if (state.closeWorking)
        orders.push({
          accountId,
          conId: "123",
          brokerOrderId: state.closeId,
          permId: "2001",
          orderRef: state.closeRef,
          clientId: 7,
          status: "Submitted",
          remaining: 1,
          filled: 0,
          action: "SELL",
          observedAt: capture,
        });
      const executions = state.originalFilled
        ? [
            {
              accountId,
              conId: "123",
              brokerOrderId: "101",
              permId: "1001",
              orderRef: "entry-PARENT",
              execId: "entry-fill",
              shares: state.fractionalFill ? 0.5 : 1,
              price: 100,
              side: "BOT",
              executedAt: new Date(attempt.getTime() + 50),
            },
          ]
        : [];
      if (state.exitFilled)
        executions.push({
          accountId,
          conId: "123",
          brokerOrderId: "102",
          permId: "1002",
          orderRef: "entry-TP",
          execId: "tp-fill",
          shares: 1,
          price: 100,
          side: "SLD",
          executedAt: new Date(attempt.getTime() + 100),
        });
      if (state.closeFilled)
        executions.push({
          accountId,
          conId: "123",
          brokerOrderId: state.closeId,
          permId: "2001",
          orderRef: state.closeRef,
          execId: "close-fill",
          shares: 1,
          price: 100,
          side: "SLD",
          executedAt: new Date(capture.getTime() - 1),
        });
      const positions = state.position
        ? [
            {
              accountId,
              conId: "123",
              symbol: "TEST",
              position: state.position,
            },
          ]
        : [];
      const source = (count: number) => ({
        available: true,
        boundedWindow: true,
        timedOut: false,
        count,
      });
      const snapshot: BrokerReconciliationSnapshot = {
        accountId,
        sessionId,
        capturedAt: capture,
        exposureComplete: true,
        recoveryComplete: false,
        positions,
        openOrders: orders,
        executions,
        completedOrders: [],
        sourceCoverage: {
          positions: source(positions.length),
          openOrders: source(orders.length),
          session: source(1),
          completedOrders: { ...source(0), available: false },
          executions: {
            available: true,
            timedOut: false,
            count: executions.length,
            window: {
              from: attempt.toISOString(),
              to: capture.toISOString(),
              exposureWindowComplete: true,
              recoveryWindowComplete: true,
            },
          },
        },
      };
      await reconciliation.publishResult(db, {
        runId,
        accountId,
        finalStatus: "CLEAN",
        snapshot,
        matches: 1,
        mismatchesCount: 0,
        expectedPositionsCount: positions.length,
        brokerPositionsCount: positions.length,
        report: {},
        error: null,
        holdInserts: [],
        holdResolves: [],
      });
      let completedRunId = runId;
      if (state.useRunner || accounting) {
        for (const fill of executions)
          await execution.upsertBrokerExecutionFill({
            execId: fill.execId,
            orderId: Number(fill.brokerOrderId),
            accountId,
            conid: "123",
            symbol: "TEST",
            currency,
            side: fill.side === "BOT" ? "BUY" : "SELL",
            shares: fill.shares,
            price: fill.price,
            executedAt: fill.executedAt.toISOString(),
          });
        const productionAdapter = accounting ? new IbBrokerReconciliationAdapter({
          isConnected: () => true, getConnectionGeneration: () => generation,
          getManagedAccounts: async () => [accountId],
          reqPositionsSnapshot: async () => ({ ok: true, rows: positions.map(p => ({ ...p, secType: "STK", currency, exchange })) }),
          reqAllOpenOrdersSnapshot: async () => ({ ok: true, rows: orders.map(o => ({ ...o, secType: "STK", currency, exchange })) }),
          reqExecutionsSnapshot: async () => ({ ok: true, endObserved: true,
            rows: executions.map(e => ({ ...e, secType: "STK", currency, exchange })) }),
        } as unknown as TwsExecutionClient, { load: async () => ({ ok: true, rows: [], endObserved: true }) }, accounting) : null;
        const runner = new ReconciliationRunner(
          pool,
          execution,
          reconciliation,
          productionAdapter ?? {
            capture: async () => {
              const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
              return {
                ...snapshot,
                capturedAt: now,
                openOrders: snapshot.openOrders.map((row) => ({
                  ...row,
                  observedAt: now,
                })),
                sourceCoverage: {
                  ...snapshot.sourceCoverage,
                  executions: {
                    ...snapshot.sourceCoverage.executions,
                    window: {
                      ...snapshot.sourceCoverage.executions.window!,
                      to: now.toISOString(),
                    },
                  },
                },
              };
            },
          },
          { info: () => {}, warn: () => {}, error: () => {} },
        );
        const scheduler = new ReconciliationScheduler(runner,
          { currentContext: () => ({ accountId, sessionId, sessionStartedAt: attempt }) },
          { enabled: false, intervalMs: 5000, startupDelayMs: 0, minIntervalMs: 0,
            runTimeoutMs: 1000, sourceTimeoutMs: 1000, executionSafetyMarginMs: 1000 },
          { info: () => {}, warn: () => {}, error: () => {} });
        const completedRun = accounting ? await scheduler.triggerFresh() : await runner.runOnce(
          { accountId, sessionId, sessionStartedAt: attempt },
          { runTimeoutMs: 1000, sourceTimeoutMs: 1000, executionSafetyMarginMs: 1000 });
        await scheduler.stop();
        assert.ok(completedRun, "fixture reconciliation must produce a run");
        completedRunId = completedRun.runId;
      }
      const completed = (await db.query<{ completed_at: Date }>(
        "SELECT completed_at FROM reconciliation_runs WHERE id=$1", [completedRunId],
      )).rows[0].completed_at.getTime();
      const waitMs = completed - Date.now();
      assert.ok(waitMs <= 100, "fixture DB completion is more than 100ms ahead of the host clock");
      const waitDeadline = performance.now() + 200;
      while (completed > Date.now() && performance.now() < waitDeadline) {
        await new Promise(resolve => setTimeout(resolve, Math.max(1, completed - Date.now())));
      }
      assert.ok(completed <= Date.now(), "fixture host clock has not reached the completed run");
    } finally {
      db.release();
    }
  };
  const service = new FullCloseService(repo, {
    context,
    refresh,
    evaluate: evaluateCloseEvidence,
    assessRisk: async (t, b, c) => {
      if (
        state.prepares > 0 &&
        (state.invalidateBeforeClaim || state.newerFlatBeforeClaim)
      ) {
        const { generation } = await execution.invalidatePositionSnapshot({
          accountId,
          sessionId,
          observedAt: new Date(),
        });
        if (state.newerFlatBeforeClaim)
          await execution.completePositionSnapshotRefresh({
            accountId,
            sessionId,
            generation,
            observedAt: new Date(),
            positions: [],
          });
      }
      const wallNow = c.nowMs;
      // Pure market validation uses an open-session fixture clock; only the risk
      // expiry duration crosses into the real DB/service clock in this fake adapter.
      const riskNow = currency === "PLN" ? Date.parse("2026-09-24T10:00:00Z") : wallNow;
      const metadata = stockMetadataFixture(b, c.accountId, riskNow);
      if (metadata && state.wseFailure === "closed") metadata.sessionEvidence.schedule!.sessions[0].end = new Date(riskNow - 1000).toISOString();
      if (metadata && state.wseFailure === "stale") metadata.requestStartedAtMs -= 60000;
      if (metadata && state.wseFailure === "band") metadata.priceIncrements = [{ lowEdge: 0, increment: 3 }];
      const risk = assessCloseRisk(t, b, { ...c, nowMs: riskNow }, {
        connected: true,
        watchlist: [
          {
            instrumentId: "test",
            conid: "123",
            subscribed: true,
            marketState: {
              conid: "123",
              marketDataType: 1,
              bid: 100,
              ask: 100.01,
              bidObservedAt: new Date(riskNow - 1).toISOString(),
              askObservedAt: new Date(riskNow - 1).toISOString(),
            },
          },
        ],
      }, metadata);
      if (risk.ok) {
        risk.expiresAt = new Date(Date.parse(risk.expiresAt) + wallNow - riskNow).toISOString();
        (risk.evidence as { expiresAt: string }).expiresAt = risk.expiresAt;
      }
      if (state.invalidRiskIdentity)
        (risk.evidence as { accountId: string }).accountId = "FOREIGN";
      if (state.expiredRisk) risk.expiresAt = new Date(0).toISOString();
      return risk;
    },
    prepare: async (t, clientOrderId) => {
      state.prepares++;
      if (state.disconnectAfterPrepare) state.generation++;
      if (state.claimTamper)
        await pool.query("UPDATE proposed_orders SET quantity=2 WHERE id=$1", [
          id,
        ]);
      const normalizedTicket = {
        ...t,
        ...(state.alterPrice ? { entry: 99 } : {}),
      };
      const leg = {
        role: "PARENT" as const,
        roleOrdinal: 0,
        brokerOrderId: state.closeId,
        orderRef: deriveParentOrderRef(clientOrderId),
      };
      const payload = {
        contract: {
          conId: 123,
          symbol: "TEST",
          secType: "STK",
          currency,
          exchange,
          primaryExch: selectedInstrument.primaryExchange,
        },
        normalizedTicket,
        legs: [leg],
        plan: {
          parentOrderId: Number(state.closeId),
          relatedOrderIds: new Set([Number(state.closeId)]),
          orders: [
            {
              orderId: Number(state.closeId),
              order: {
                orderRef: leg.orderRef,
                account: accountId,
                action: "SELL",
                totalQuantity: 1,
                orderType: "LMT",
                lmtPrice: t.entry,
                tif: "DAY",
                transmit: true,
              },
            },
          ],
        },
      };
      if (state.extraPreparedLeg)
        payload.plan.orders.push({ ...payload.plan.orders[0], orderId: 999 });
      if (state.wrongPreparedId) payload.plan.orders[0].orderId = 999;
      return {
        normalizedTicket,
        persistence: {
          clientOrderId,
          clientOrderHash: computeClientOrderHash(t),
          instrument: t.instrument,
          instrumentId: t.instrumentId,
          conid: t.conid!,
          legs: [leg],
        },
        payload,
      };
    },
    validatePrepared: (p, t, c) => {
      const error = validatePersistedClosePrepared(p, t, c);
      if (error) throw new Error(error);
    },
    cancel: async (leg, c) => {
      state.cancels.push(leg.role);
      if (state.tpFillDuringCancel && leg.role === "TP") {
        state.working = [];
        state.exitFilled = true;
        state.position = 0;
        throw new Error("filled_during_cancel");
      }
      const saved = await repo.get(id);
      assert.ok(saved?.cancelAttempts.some((v) => v.role === leg.role));
      if (state.failCancel) throw new Error("cancel_timeout");
      state.working = state.working.filter((v) => v !== leg.role);
      return {
        ...leg,
        status: "CANCELLED",
        confirmedAt: new Date().toISOString(),
        generation: c.generation,
        sessionId: c.sessionId,
      };
    },
    dispatch: async (p, op) => {
      assert.equal(p.payload && (p.payload as { contract: { currency: string; exchange: string } }).contract.currency, currency);
      assert.equal((p.payload as { contract: { exchange: string } }).contract.exchange, exchange);
      const riskRow = await pool.query("SELECT risk_evidence FROM lifecycle_close_operations WHERE id=$1", [op.id]);
      assert.equal(riskRow.rows[0].risk_evidence.quoteCurrency, currency);
      if (currency === "PLN") assert.equal(riskRow.rows[0].risk_evidence.stockMetadata.marketRuleId, 1);
      state.dispatches++;
      state.closeRef = p.persistence.legs[0].orderRef;
      state.closeWorking = true;
      const durable = await repo.get(id);
      assert.ok(durable?.submissionAttemptedAt);
      assert.equal(durable?.closeLink?.broker_order_id, state.closeId);
      assert.equal(durable?.closeProposalId, op.closeProposalId);
      if (state.unknownDispatch) throw new Error("lost_ack");
    },
    alert: async (_op, reason) => {
      state.alerts.push(reason);
    },
  });
  return {
    pool,
    execution,
    repo,
    service,
    state,
    id,
    ticket,
    context,
    refresh,
    close: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    },
  };
}
for (const currency of ["USD", "PLN"] as const) describe(
  `durable full close production service + PostgreSQL (${currency})`,
  { skip: !connection },
  () => {
    const fixture = () => createFixture(currency);
    it("refresh waits for DB milliseconds after a persisted future terminal barrier before publishing", async () => {
      const f = await fixture();
      try {
        const op = await f.service.request(f.id, randomUUID(), 100, "test");
        assert.equal(op.state, "SUBMITTED", JSON.stringify(op));
        const waits = f.state.refreshBarrierWaits;
        await f.refresh({ barrierOffsetMs: 50 });
        assert.ok(f.state.refreshBarrierWaits > waits, "future barrier must exercise the wait branch");
        const row = (await f.pool.query<{ barrier_at: Date; started_at: Date }>(
          `SELECT c.barrier_at,r.started_at FROM lifecycle_close_operations c
           CROSS JOIN LATERAL (SELECT started_at FROM reconciliation_runs ORDER BY id DESC LIMIT 1) r
           WHERE c.original_proposal_id=$1`, [f.id],
        )).rows[0];
        assert.ok(row.started_at.getTime() > row.barrier_at.getTime(), JSON.stringify(row));
      } finally { await f.close(); }
    });
    it("refresh rejects a distant future barrier before changing snapshot generation or run inventory", async () => {
      const f = await fixture();
      try {
        const op = await f.service.request(f.id, randomUUID(), 100, "test");
        assert.equal(op.state, "SUBMITTED", JSON.stringify(op));
        const inventory = async () => (await f.pool.query(
          `SELECT (SELECT row_to_json(s) FROM broker_snapshot_syncs s WHERE account_id=$1) AS snapshot,
           ARRAY(SELECT id FROM reconciliation_runs ORDER BY id) AS runs`, [accountId],
        )).rows;
        const before = await inventory();
        await assert.rejects(f.refresh({ barrierOffsetMs: 1000 }), /fixture barrier is more than 100ms ahead of DB clock/);
        assert.deepEqual(await inventory(), before);
      } finally { await f.close(); }
    });
    if (currency === "PLN") for (const failure of ["closed", "stale", "band"]) it(`WSE preflight ${failure} preserves protective orders`, async () => {
      const f = await fixture();
      try {
        f.state.wseFailure = failure;
        const op = await f.service.request(f.id, randomUUID(), 100, "test");
        assert.equal(op.state, "BLOCKED");
        assert.match(op.failureReason ?? "", failure === "closed" ? /^stock_session_closed$/ : /stock_/);
        assert.deepEqual(f.state.cancels, []);
        assert.equal(f.state.prepares, 0);
        assert.equal(f.state.dispatches, 0);
      } finally { await f.close(); }
    });
    it("persists cancellations then exact plan before one dispatch; replay is read-only; full fill completes", async () => {
      const f = await fixture();
      try {
        const key = randomUUID();
        const op = await f.service.request(f.id, key, 100, "test");
        assert.equal(op.state, "SUBMITTED", op.failureReason ?? "");
        assert.deepEqual(f.state.cancels, ["TP", "SL"]);
        assert.equal(f.state.dispatches, 1);
        await f.service.request(f.id, key, 100, "test");
        assert.equal(f.state.prepares, 1);
        assert.equal(f.state.dispatches, 1);
        await assert.rejects(
          f.service.request(f.id, key, 99, "test"),
          /conflict/,
        );
        f.state.closeWorking = false;
        f.state.closeFilled = true;
        f.state.position = 0;
        assert.equal((await f.service.reconcile(f.id)).state, "COMPLETED");
        const db = await f.pool.connect();
        try {
          assert.equal(await findAccountReservation(db, accountId), undefined);
        } finally {
          db.release();
        }
        assert.equal(
          (
            await f.pool.query(
              "SELECT status FROM proposed_orders WHERE id=$1",
              [op.closeProposalId],
            )
          ).rows[0].status,
          "FILLED",
        );
      } finally {
        await f.close();
      }
    });
    it("production reconciliation runner permits original FILLED -> close SUBMITTED -> flat without spurious holds", async () => {
      const f = await fixture();
      try {
        f.state.useRunner = true;
        const op = await f.service
          .request(f.id, randomUUID(), 100, "test")
          .catch(async (error) => {
            throw new Error(
              error.message +
                JSON.stringify(
                  (await f.pool.query("SELECT * FROM reconciliation_holds"))
                    .rows,
                ),
            );
          });
        assert.equal(op.state, "SUBMITTED", op.failureReason ?? "");
        f.state.closeWorking = false;
        f.state.closeFilled = true;
        f.state.position = 0;
        const done = await f.service.reconcile(f.id);
        assert.equal(done.state, "COMPLETED", JSON.stringify(done.observation));
        assert.equal(
          (
            await f.pool.query(
              "SELECT count(*) FROM reconciliation_holds WHERE active",
            )
          ).rows[0].count,
          "0",
        );
      } finally {
        await f.close();
      }
    });
    it("parallel same-key requests dispatch once", async () => {
      const f = await fixture();
      try {
        const key = randomUUID();
        const originalGet = f.repo.get.bind(f.repo);
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const firstLookup = new Promise<void>(resolve => { entered = resolve; });
        let holding = true;
        let initialLookups = 0;
        f.repo.get = async (id) => {
          if (holding) {
            initialLookups++;
            entered();
            await gate;
          }
          return originalGet(id);
        };
        const first = f.service.request(f.id, key, 100, "a");
        await firstLookup;
        const duplicate = f.service.request(f.id, key, 100, "b");
        const pending = Promise.allSettled([first, duplicate]);
        try {
          assert.equal(initialLookups, 1, "duplicate must not start another lookup/refresh");
          await assert.rejects(f.service.request(f.id, randomUUID(), 100, "c"), /close_request_conflict/);
          await assert.rejects(f.service.request(f.id, key, 99, "c"), /close_request_conflict/);
        } finally {
          holding = false;
          release();
          await pending;
        }
        const results = await pending;
        assert.ok(results.every(result => result.status === "fulfilled"), JSON.stringify(results));
        if (results[0].status === "fulfilled" && results[1].status === "fulfilled") {
          assert.equal(results[0].value.state, "SUBMITTED", JSON.stringify(results));
          assert.deepEqual(results[0].value, results[1].value);
        }
        assert.deepEqual(f.state.cancels, ["TP", "SL"]);
        assert.equal(f.state.dispatches, 1);
        assert.equal(f.state.prepares, 1);
        f.state.closeWorking = false; f.state.closeFilled = true; f.state.position = 0;
        await f.service.reconcile(f.id);
        assert.equal((await f.service.request(f.id, key, 100, "replay")).state, "COMPLETED");
        assert.equal(f.state.dispatches, 1);
      } finally {
        await f.close();
      }
    });
    it("failed initial refresh releases the in-flight request without persisting a close", async () => {
      const f = await fixture();
      try {
        const refresh = f.service.deps.refresh;
        f.service.deps.refresh = async () => { throw new Error("fixture_initial_refresh_failure"); };
        const key = randomUUID();
        const results = await Promise.allSettled([
          f.service.request(f.id, key, 100, "a"),
          f.service.request(f.id, key, 100, "b"),
        ]);
        assert.ok(results.every(result => result.status === "rejected" &&
          String(result.reason).includes("fixture_initial_refresh_failure")));
        assert.equal(await f.service.get(f.id), null);
        assert.equal(f.state.cancels.length, 0); assert.equal(f.state.dispatches, 0);
        f.service.deps.refresh = refresh;
        const retry = await f.service.request(f.id, key, 100, "retry_before_reservation");
        assert.equal(retry.state, "SUBMITTED", JSON.stringify(retry));
        assert.equal(f.state.dispatches, 1);
      } finally { await f.close(); }
    });
    it("flat original full round trip completes without cancellation or prepare", async () => {
      const f = await fixture();
      try {
        f.state.working = [];
        f.state.exitFilled = true;
        f.state.position = 0;
        assert.equal(
          (await f.service.request(f.id, randomUUID(), 100, "test")).state,
          "COMPLETED",
        );
        assert.equal(f.state.prepares, 0);
        assert.equal(f.state.cancels.length, 0);
      } finally {
        await f.close();
      }
    });
    it("pending parent cancels parent before children and completes without a SELL", async () => {
      const f = await fixture();
      try {
        f.state.originalFilled = false;
        f.state.position = 0;
        f.state.working = ["PARENT", "TP", "SL"];
        const op = await f.service.request(f.id, randomUUID(), 100, "test");
        assert.equal(op.state, "COMPLETED", op.failureReason ?? "");
        assert.deepEqual(f.state.cancels, ["PARENT", "TP", "SL"]);
        assert.equal(f.state.dispatches, 0);
      } finally {
        await f.close();
      }
    });
    it("TP full fill while cancelling completes flat without a new SELL", async () => {
      const f = await fixture();
      try {
        f.state.tpFillDuringCancel = true;
        const op = await f.service.request(f.id, randomUUID(), 100, "test");
        assert.equal(op.state, "COMPLETED", op.failureReason ?? "");
        assert.equal(f.state.dispatches, 0);
        assert.equal(f.state.prepares, 0);
      } finally {
        await f.close();
      }
    });
    it("fractional original entry blocks before removing any protection", async () => {
      const f = await fixture();
      try {
        f.state.fractionalFill = true;
        f.state.position = 0.5;
        await assert.rejects(
          f.service.request(f.id, randomUUID(), 100, "test"),
          /fractional/,
        );
        assert.deepEqual(f.state.cancels, []);
      } finally {
        await f.close();
      }
    });
    it("empty no-fill snapshot cannot release unknown parent", async () => {
      const f = await fixture();
      try {
        f.state.working = [];
        f.state.originalFilled = false;
        f.state.position = 0;
        await assert.rejects(
          f.service.request(f.id, randomUUID(), 100, "test"),
        );
        assert.equal(await f.repo.get(f.id), null);
        assert.equal(f.state.dispatches, 0);
      } finally {
        await f.close();
      }
    });
    for (const flag of [
      "failCancel",
      "alterPrice",
      "disconnectAfterPrepare",
      "claimTamper",
      "invalidRiskIdentity",
      "expiredRisk",
      "extraPreparedLeg",
      "wrongPreparedId",
      "invalidateBeforeClaim",
      "newerFlatBeforeClaim",
    ] as const)
      it(`${flag} leaves reserved operation and no dispatch; replay never writes`, async () => {
        const f = await fixture();
        try {
          f.state[flag] = true;
          const key = randomUUID(),
            op = await f.service.request(f.id, key, 100, "test");
          assert.ok(
            ["BLOCKED", "CANCEL_UNKNOWN"].includes(op.state),
            op.failureReason ?? "",
          );
          assert.equal(f.state.dispatches, 0);
          assert.equal(op.submissionAttemptedAt, null);
          assert.equal(op.closeProposalId, null);
          const before = [f.state.prepares, f.state.cancels.length];
          await f.service.request(f.id, key, 100, "test");
          assert.deepEqual([f.state.prepares, f.state.cancels.length], before);
          assert.equal(f.state.alerts.length, 1);
        } finally {
          await f.close();
        }
      });
    it("unknown dispatch never repeats and absence alone never completes", async () => {
      const f = await fixture();
      try {
        f.state.unknownDispatch = true;
        const key = randomUUID(),
          op = await f.service.request(f.id, key, 100, "test");
        assert.equal(op.state, "SUBMISSION_UNKNOWN");
        await f.service.request(f.id, key, 100, "test");
        f.state.closeWorking = false;
        f.state.position = 0;
        assert.notEqual((await f.service.reconcile(f.id)).state, "COMPLETED");
        assert.equal(f.state.dispatches, 1);
        f.state.closeFilled = true;
        assert.equal((await f.service.reconcile(f.id)).state, "COMPLETED");
      } finally {
        await f.close();
      }
    });
    for (const completeNewer of [false, true])
      it(`newer ${completeNewer ? "complete-flat" : "incomplete"} sync after reconciliation cannot release completion reservation`, async () => {
        const f = await fixture();
        try {
          const op = await f.service.request(f.id, randomUUID(), 100, "test");
          assert.equal(op.state, "SUBMITTED");
          f.state.closeWorking = false;
          f.state.closeFilled = true;
          f.state.position = 0;
          f.service.deps.refresh = async () => {
            await f.refresh();
            const { generation } = await f.execution.invalidatePositionSnapshot(
              { accountId, sessionId, observedAt: new Date() },
            );
            if (completeNewer)
              await f.execution.completePositionSnapshotRefresh({
                accountId,
                sessionId,
                generation,
                observedAt: new Date(),
                positions: [],
              });
          };
          const unresolved = await f.service.reconcile(f.id);
          assert.notEqual(unresolved.state, "COMPLETED");
          const db = await f.pool.connect();
          try {
            assert.ok(await findAccountReservation(db, accountId));
          } finally {
            db.release();
          }
          assert.equal(f.state.dispatches, 1);
          f.service.deps.refresh = f.refresh;
          assert.equal((await f.service.reconcile(f.id)).state, "COMPLETED");
        } finally {
          await f.close();
        }
      });
    it("changed immutable operation instrument cannot release a flat completion reservation", async () => {
      const f = await fixture();
      try {
        await f.service.request(f.id, randomUUID(), 100, "test");
        f.state.closeWorking = false;
        f.state.closeFilled = true;
        f.state.position = 0;
        await f.pool.query(
          "UPDATE lifecycle_close_operations SET instrument_id='tampered' WHERE original_proposal_id=$1",
          [f.id],
        );
        const unresolved = await f.service.reconcile(f.id);
        assert.notEqual(unresolved.state, "COMPLETED");
        assert.match(
          unresolved.failureReason ?? "",
          /operation_identity_changed/,
        );
      } finally {
        await f.close();
      }
    });
    it("later vanished close with residual long becomes unknown and alerts once without repeating writes", async () => {
      const f = await fixture();
      try {
        const key = randomUUID();
        assert.equal(
          (await f.service.request(f.id, key, 100, "test")).state,
          "SUBMITTED",
        );
        f.state.closeWorking = false;
        const observed = await f.service.reconcile(f.id);
        assert.equal(observed.state, "SUBMISSION_UNKNOWN");
        assert.equal(
          observed.failureReason,
          "close_order_missing_with_residual_position",
        );
        assert.deepEqual(f.state.alerts, [
          "close_order_missing_with_residual_position",
        ]);
        await f.service.reconcile(f.id);
        await f.service.request(f.id, key, 100, "test");
        assert.equal(f.state.alerts.length, 1);
        assert.equal(f.state.dispatches, 1);
        assert.equal(f.state.prepares, 1);
      } finally {
        await f.close();
      }
    });
    it("reserved full close fences entry creation and plan claims account-wide even with FILLED original", async () => {
      const f = await fixture();
      try {
        f.state.failCancel = true;
        await f.service.request(f.id, randomUUID(), 100, "test");
        const outcome = await f.execution.insertProposedFromTicket(
          {
            ...f.ticket,
            instrument: "OTHER",
            instrumentId: undefined,
            conid: "456",
          },
          "test",
          undefined,
          { kind: "available", accountId, sessionId, maxSnapshotAgeMs: 60000 },
        );
        assert.equal(outcome.kind, "active_intent_exists");
        const prepared = {
          clientOrderId: "other",
          clientOrderHash: computeClientOrderHash(f.ticket),
          instrument: "OTHER",
          conid: "456",
          legs: [
            {
              role: "PARENT" as const,
              roleOrdinal: 0,
              brokerOrderId: "301",
              orderRef: "other",
            },
          ],
        };
        const claim = await f.execution.tryStartSubmissionWithPlan({
          id: 999,
          owner: "test",
          instrument: "OTHER",
          conid: "456",
          allowCrossContractExposure: false,
          positionGuard: {
            kind: "available",
            accountId,
            sessionId,
            maxSnapshotAgeMs: 60000,
          },
          prepared,
          accountId,
        });
        assert.equal(claim.kind, "submission_identity_mismatch");
      } finally {
        await f.close();
      }
    });
  },
);


describe('PP5 durable observer with real FullCloseService and PostgreSQL', {skip:!connection},()=>{
  async function supervised(pending=false, accounting?: AccountingJoin) {
    const f=await createFixture('PLN',accounting); const store=new LifecycleObserverRepository(f.pool,f.execution);
    const now=Date.now();const metadata=stockMetadataFixture(f.context().bound!,accountId,now);
    metadata.sessionEvidence.schedule!.sessions[0].end=new Date(now+15*60000-100).toISOString();
    await f.pool.query(`INSERT INTO instrument_session_schedules(instrument_id,conid,use_rth,generation,status,evidence,updated_at) VALUES('test','123',true,1,'READY',$1,$2)`,[metadata.sessionEvidence.schedule,new Date(now)]);
    const order=(await f.execution.getProposedOrderById(f.id))!;
    await store.adopt(order,f.context().bound!,accountId,15);
    await f.pool.query(`INSERT INTO gpw_windows(run_id,account_id,trade_date,starts_at,ends_at,consumed_proposal_id,consumed_at) VALUES('pp5',$1,CURRENT_DATE,$2,$3,$4,$5)`,[accountId,new Date(now-60000),new Date(now+60000),f.id,order.executionAttemptedAt]);
    await f.pool.query(`INSERT INTO gpw_proposals(proposed_order_id,run_id) VALUES($1,'pp5')`,[f.id]);
    await f.pool.query(`UPDATE proposal_ai_reviews SET risk_evidence=$2 WHERE proposed_order_id=$1`,[f.id,{accountId,instrumentId:'test',conid:'123',sessionId,quoteCurrency:'PLN',assessedAtMs:new Date(order.executionAttemptedAt!).getTime()-100,validUntilMs:now+10000}]);
    if(pending){f.state.originalFilled=false;f.state.position=0;f.state.working=['PARENT','TP','SL'];}
    const times=new Map<string,string>();
    const refresh=async()=>{await f.refresh();const latest=(await f.pool.query('SELECT id,broker_snapshot FROM reconciliation_runs WHERE account_id=$1 ORDER BY id DESC LIMIT 1',[accountId])).rows[0];
      for(const row of latest.broker_snapshot.openOrders){row.secType='STK';row.currency='PLN';}
      for(const fill of latest.broker_snapshot.executions){fill.secType='STK';fill.currency='PLN';if(!times.has(fill.execId))times.set(fill.execId,fill.executedAt);fill.executedAt=times.get(fill.execId);
        await f.execution.upsertBrokerExecutionFill({execId:fill.execId,secType:'STK',orderId:Number(fill.brokerOrderId),accountId,conid:'123',symbol:'TEST',currency:'PLN',side:fill.side==='BOT'?'BUY':'SELL',shares:fill.shares,price:fill.price,executedAt:fill.executedAt});
        await f.pool.query('UPDATE broker_execution_fills SET commission=.5,commission_currency=$2 WHERE exec_id=$1',[fill.execId,'PLN']);}
      await f.pool.query('UPDATE reconciliation_runs SET broker_snapshot=$2 WHERE id=$1',[latest.id,latest.broker_snapshot]);};
    f.service.deps.refresh=refresh;
    const faults=new Set<string>();
    const observer=new LifecycleObserver(store,{currentContext:()=>({accountId,sessionId}),context:async()=>f.context(),refresh,close:f.service,
      faults:{recordFault:async x=>{faults.add(x.code);},resolveScope:async()=>{}},closePrice:async()=>100,assertManagementAllowed:()=>{},automationEnabled:true,adoptExisting:false,exitBeforeCloseMinutes:15,onHealth:()=>{},logCritical:()=>{}});
    return {...f,store,observer,faults};
  }
  it('deadline pending-entry cancellation completes all3 terminals with no SELL and restart reconstructs terminal proof',async()=>{
    const f=await supervised(true);try{
      await f.observer.triggerNow();assert.equal((await f.repo.get(f.id))?.state,'COMPLETED');assert.deepEqual(f.state.cancels,['PARENT','TP','SL']);assert.equal(f.state.dispatches,0);
      await f.observer.triggerNow();assert.equal((await f.store.get(f.id))?.status,'TERMINAL_UNFILLED',JSON.stringify([...f.faults]));assert.ok((await f.store.get(f.id))?.terminalProof);
      await f.observer.triggerNow();assert.equal(f.state.cancels.length,3);assert.equal(f.state.dispatches,0);
    }finally{await f.observer.stop();await f.close();}
  });
  it('owned share follows deadline close then independently verified flat and accounting without HTTP polling',async()=>{
    const f=await supervised();try{await f.observer.triggerNow();assert.equal(f.state.dispatches,1);assert.equal((await f.repo.get(f.id))?.state,'SUBMITTED');
      f.state.closeWorking=false;f.state.closeFilled=true;f.state.position=0;await f.observer.triggerNow();assert.equal((await f.repo.get(f.id))?.state,'COMPLETED');
      assert.equal((await f.store.get(f.id))?.status,'FLAT',JSON.stringify([...f.faults]));await f.observer.triggerNow();assert.equal(f.state.dispatches,1);assert.ok((await f.store.get(f.id))?.terminalProof);
    }finally{await f.observer.stop();await f.close();}
  });
  it("deadline close stays live during real automatic replay and concurrent SELL/fee keeps entry fenced", async () => {
    const f = await supervised(false, { join: (...args) => source.join(...args) });
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let sockets = 0;
    class Socket extends EventEmitter {
      serverVersion = 178;
      replacement = sockets++ > 0;
      connect() { this.emit("server",178,"test"); this.emit("nextValidId",1); }
      disconnect() { this.emit("disconnected"); this.emit("transportClosed"); }
      reqManagedAccts() { this.emit("managedAccounts",accountId); }
      reqCurrentTime() { this.emit("currentTime",Math.floor(Date.now()/1000)); }
      reqExecutions(id: number) {
        if (this.replacement) { release = () => this.emit("execDetailsEnd",id); entered(); }
        else this.emit("execDetailsEnd",id);
      }
    }
    const store = new AccountingSourceStore(f.pool,randomUUID(),sessionId);
    const source = new AccountingSourceService(store,{schemaVersion:1,sourceKind:"ibkr-tws-seven-day-v1",environment:"paper",accountId,
      endpoint:{host:"127.0.0.1",port:49837},sourceClientId:0,executionTimeZone:"UTC"},"a".repeat(64),
      () => ({connected:true,accountId,sessionId,generation:1}),() => new Socket(),undefined,{automaticClockRecoveryEnabled:true});
    try {
      await source.initialize(); source.start();
      const inspection = await source.inspect(), observedAt = new Date().toISOString();
      await source.qualify({schemaVersion:1,sourceKind:"ibkr-tws-seven-day-v1",settingsSha256:"a".repeat(64),inspectionId:inspection.id,
        operator:"test",observedAt,product:"TWS",productVersion:"test",productBuild:"test",tradeLogDays:7,masterClientId:0,executionTimeZone:"UTC",
        confirmations:{exactEndpointAndAccount:true,evidenceBelongsToCurrentHostSession:true,noSettingsChangeSinceEvidence:true,pauseAndRequalifyBeforeSettingsChange:true},
        artifacts:["tws-product-build","tws-trade-log-seven-days","tws-master-client-zero","execution-timezone"].map(kind=>({kind,relativePath:"test.txt",sha256:"b".repeat(64),observedAt}))});
      await store.gap(source.status().sourceGeneration,"ACCOUNTING_CLOCK_INVALID");
      const recovery = source.automaticRecovery(new AbortController().signal).then(value=>({value,error:null}),error=>({value:null,error}));
      await started;
      assert.throws(()=>source.assertCurrent());
      await f.observer.triggerNow();
      assert.equal(f.state.dispatches,1,JSON.stringify([...f.faults]));
      assert.equal((await f.repo.get(f.id))?.state,"SUBMITTED");
      const execId = randomUUID();
      source.observeExecution({execId,accountId,orderId:Number(f.state.closeId),conid:"123",symbol:"TEST",secType:"STK",currency:"PLN",exchange:"WSE",
        side:"SELL",shares:1,price:100,executedAt:new Date().toISOString()},async()=>{});
      source.observeCommission({execId,commission:0.5,currency:"PLN",realizedPnL:0},async()=>{});
      f.state.closeWorking=false; f.state.closeFilled=true; f.state.position=0;
      await f.observer.triggerNow();
      assert.equal((await f.repo.get(f.id))?.state,"COMPLETED",JSON.stringify([...f.faults]));
      assert.equal(f.state.dispatches,1);
      release();
      const result = await recovery;
      assert.ok(result.error,"replay missing concurrent execution must not clear accounting hold");
      assert.throws(()=>source.assertCurrent());
      const snapshot=(await f.pool.query("SELECT broker_snapshot FROM reconciliation_runs WHERE account_id=$1 ORDER BY id DESC LIMIT 1",[accountId])).rows[0].broker_snapshot;
      assert.equal(snapshot.accounting,undefined);
      assert.equal(source.status().automaticClockRecovery.attemptCount,1);
    } finally { release?.(); await f.observer.stop(); await source.close(); await f.close(); }
  });
  for (const reason of ["ACCOUNTING_SOURCE_BUSY", "ACCOUNTING_CLOCK_INVALID"]) {
    it(`deadline close preserves production exit reconciliation while ${reason} denies accounting`, async () => {
      let calls = 0;
      const f = await supervised(false, { join: async () => { calls++; throw new Error(reason); } });
      try {
        await f.observer.triggerNow();
        assert.ok(calls > 0, "production adapter invokes accounting join");
        assert.equal(f.state.dispatches, 1, JSON.stringify([...f.faults]));
        assert.equal((await f.repo.get(f.id))?.state, "SUBMITTED");
        const capture = (await f.pool.query("SELECT broker_snapshot FROM reconciliation_runs WHERE account_id=$1 ORDER BY id DESC LIMIT 1", [accountId])).rows[0].broker_snapshot;
        assert.equal(capture.accounting, undefined, "exit snapshot must never become accounting entry proof");
        assert.equal(capture.exposureComplete, true);
        f.state.closeWorking = false; f.state.closeFilled = true; f.state.position = 0;
        await f.observer.triggerNow();
        assert.equal((await f.repo.get(f.id))?.state, "COMPLETED", JSON.stringify([...f.faults]));
        await f.observer.triggerNow();
        assert.equal(f.state.dispatches, 1);
      } finally { await f.observer.stop(); await f.close(); }
    });
  }
  it('lost cancel acknowledgement remains reserved across observer cycles, no duplicate broker writes',async()=>{
    const f=await supervised();try{f.state.failCancel=true;await f.observer.triggerNow();assert.equal((await f.repo.get(f.id))?.state,'CANCEL_UNKNOWN');const before=f.state.cancels.length;
      await f.observer.triggerNow();assert.equal(f.state.cancels.length,before);assert.equal(f.state.dispatches,0);assert.ok(f.faults.has('PROTECTION_GAP'));
      assert.ok(await f.pool.query("SELECT id FROM lifecycle_close_operations WHERE account_id=$1 AND state<>'COMPLETED'",[accountId]).then(r=>r.rowCount===1));
    }finally{await f.observer.stop();await f.close();}
  });
  it('crash after durable auto intent cannot recreate close or resend, lease excludes second worker',async()=>{
    const f=await supervised();try{
      const policy=(await f.store.get(f.id))!;assert.ok(await f.store.claimAutomatic(policy,100));await f.observer.triggerNow();assert.equal(await f.repo.get(f.id),null);assert.equal(f.state.dispatches,0);assert.ok(f.faults.has('CLOSE_BLOCKED'));
      let release!:()=>void;let entered!:()=>void;const ready=new Promise<void>(r=>{entered=r;});const first=f.store.withAccountLease(accountId,async()=>{entered();await new Promise<void>(r=>{release=r;});});await ready;
      assert.equal(await f.store.withAccountLease(accountId,async()=>true),null);release();await first;
      await assert.rejects(f.pool.query('DELETE FROM lifecycle_supervision WHERE original_proposal_id=$1',[f.id]),/durable/);
      await assert.rejects(f.pool.query("UPDATE lifecycle_supervision SET exit_deadline=exit_deadline+interval '1 minute' WHERE original_proposal_id=$1",[f.id]),/immutable/);
    }finally{await f.observer.stop();await f.close();}
  });
  it('final dispatch calendar check tightens original60minute policy before observer polling and never extends it',async()=>{
    const f=await createFixture('PLN');const db=await f.pool.connect();try{
      const now=Date.now(),metadata=stockMetadataFixture(f.context().bound!,accountId,now);metadata.sessionEvidence.schedule!.sessions[0].end=new Date(now+120*60000).toISOString();
      await f.pool.query(`INSERT INTO instrument_session_schedules(instrument_id,conid,use_rth,generation,status,evidence,updated_at) VALUES('test','123',true,1,'READY',$1,$2)`,[metadata.sessionEvidence.schedule,new Date(now)]);
      const order=(await f.execution.getProposedOrderById(f.id))!;
      await db.query('BEGIN');await pinLifecycleEntryPolicy(db,order,f.context().bound!,accountId,new Date(order.executionAttemptedAt!),60);await db.query('COMMIT');
      const original=await assertLifecycleEntryDeadline(db,f.id,accountId);assert.equal(original,now+60*60000);
      metadata.sessionEvidence.schedule!.sessions[0].end=new Date(now+90*60000).toISOString();await f.pool.query('UPDATE instrument_session_schedules SET evidence=$1,generation=2',[metadata.sessionEvidence.schedule]);
      const earlier=await assertLifecycleEntryDeadline(db,f.id,accountId);assert.equal(earlier,now+30*60000);
      metadata.sessionEvidence.schedule!.sessions[0].end=new Date(now+150*60000).toISOString();await f.pool.query('UPDATE instrument_session_schedules SET evidence=$1,generation=3',[metadata.sessionEvidence.schedule]);
      assert.equal(await assertLifecycleEntryDeadline(db,f.id,accountId),earlier);
      metadata.sessionEvidence.schedule!.identity.currency='USD';await f.pool.query('UPDATE instrument_session_schedules SET evidence=$1',[metadata.sessionEvidence.schedule]);await assert.rejects(assertLifecycleEntryDeadline(db,f.id,accountId),/identity/);
      metadata.sessionEvidence.schedule!.identity.currency='PLN';metadata.sessionEvidence.schedule!.sessions[0].end=new Date(now+30*60000).toISOString();await f.pool.query('UPDATE instrument_session_schedules SET evidence=$1',[metadata.sessionEvidence.schedule]);await assert.rejects(assertLifecycleEntryDeadline(db,f.id,accountId),/deadline/);
      await f.pool.query("UPDATE instrument_session_schedules SET status='FAILED'");await assert.rejects(assertLifecycleEntryDeadline(db,f.id,accountId),/unavailable/);
    }finally{db.release();await f.close();}
  });
  it('reservation deadline admission rejects elapsed pinned policy while preserving attempted ownership',async()=>{
    const f=await supervised();const db=await f.pool.connect();try{await assert.rejects(assertLifecycleEntryDeadline(db,f.id,accountId),/deadline/);
      const order=(await f.execution.getProposedOrderById(f.id))!;await assert.rejects(pinLifecycleEntryPolicy(db,order,f.context().bound!,accountId,new Date(order.executionAttemptedAt!),15),/deadline/);
      assert.ok((await f.execution.getProposedOrderById(f.id))?.executionAttemptedAt);
    }finally{db.release();await f.observer.stop();await f.close();}
  });
});

describe('automatic owner recovery at the durable full-close send boundary', { skip: !connection }, () => {
  it('lost permit COMMIT after one real adapter send retains marker and successor reconciliation never replays', async () => {
    const f = await createFixture('USD');
    const settings: SourceSettingsV1 = { schemaVersion: 1, sourceKind: 'ibkr-tws-seven-day-v1', environment: 'paper', accountId,
      endpoint: { host: '127.0.0.1', port: 45672 }, sourceClientId: 0, executionTimeZone: 'UTC' };
    const makeOwner = () => new AccountingSourceOwner(f.pool, settings, undefined, { processSessionId: randomUUID(),
      settingsHash: 'a'.repeat(64), sourceId: accountingHash({ account: accountId, kind: 'tws-accounting' }) });
    const first = makeOwner(), successor = makeOwner(); let current = first, loseCommit = true;
    const capture = (): RuntimeOwnerGuard => { const owner = current; return {
      assertCurrent: () => owner.assertCurrent(), assertInTransaction: db => owner.assertInTransaction(db),
    }; };
    const uncertain = new Proxy(f.pool, { get(target, property) {
      if (property === 'connect') return async () => {
        const client = await f.pool.connect(), query = client.query.bind(client);
        client.query = (async (...args: unknown[]) => {
          const result = await (query as (...args: unknown[]) => Promise<unknown>)(...args);
          if (args[0] === 'COMMIT' && loseCommit) { loseCommit = false; throw Error('fixture permit COMMIT acknowledgement lost'); }
          return result;
        }) as PoolClient['query']; return client;
      }; return Reflect.get(target, property);
    } });
    class Socket extends EventEmitter {
      writes: number[] = [];
      connect() { queueMicrotask(() => this.emit('nextValidId', 201)); }
      disconnect() { this.emit('disconnected'); }
      placeOrder(id: number) { this.writes.push(id); queueMicrotask(() => this.emit('orderStatus', id, 'Submitted', 0, 1)); }
    }
    const socket = new Socket();
    const tws = new TwsExecutionClient({ host: 'unused', port: 0, clientId: 7, securityType: 'STK', exchange: 'SMART', currency: 'USD', orderTimeoutMs: 1000 },
      () => {}, undefined, undefined, undefined, { ib: socket, captureRuntimeOwner: capture,
        withRuntimeOwnerPermit: (owner, send) => withRuntimeOwnerPermit(uncertain, owner, send) });
    try {
      await first.acquire(); await tws.connect(); f.service.deps.captureRuntimeOwner = capture;
      f.service.deps.dispatch = async (prepared, op, _context, owner) => {
        const durable = await f.repo.get(f.id);
        assert.ok(durable?.submissionAttemptedAt); assert.equal(durable?.closeLink?.broker_order_id, '201');
        f.state.closeRef = prepared.persistence.legs[0].orderRef; f.state.closeWorking = true;
        await tws.dispatchPreparedClose(prepared.payload as PreparedBrokerOrder, tws.getConnectionGeneration(), Date.parse(op.riskExpiresAt!), owner);
      };
      const key = randomUUID(), op = await f.service.request(f.id, key, 100, 'fixture');
      assert.equal(op.state, 'SUBMISSION_UNKNOWN', op.failureReason ?? '');
      assert.match(op.failureReason ?? '', /COMMIT acknowledgement lost/); assert.deepEqual(socket.writes, [201]);
      const durableBefore = (await f.pool.query('SELECT submission_attempted_at,close_proposal_id FROM lifecycle_close_operations WHERE id=$1', [op.id])).rows[0];
      const lockKey = BigInt.asUintN(64, BigInt(accountingOwnerLockKey(first.fence().endpointKey)));
      await first.release();
      const releaseDeadline = performance.now()+3000;
      let held = true;
      while (held && performance.now() < releaseDeadline) {
        held = (await f.pool.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND classid=$1::oid AND objid=$2::oid AND objsubid=1) AS held", [(lockKey >> 32n).toString(), (lockKey & 0xffffffffn).toString()])).rows[0].held;
      }
      assert.equal(held, false, 'predecessor advisory lock must actually disappear before successor acquisition');
      await successor.acquire(); current = successor;
      const replacement = new FullCloseService(new CloseRepository(f.pool, f.execution), f.service.deps);
      await replacement.request(f.id, key, 100, 'fixture');
      f.state.closeWorking = false; f.state.position = 0;
      assert.notEqual((await replacement.reconcile(f.id)).state, 'COMPLETED');
      assert.deepEqual((await f.pool.query('SELECT submission_attempted_at,close_proposal_id FROM lifecycle_close_operations WHERE id=$1', [op.id])).rows[0], durableBefore);
      assert.deepEqual(socket.writes, [201]);
      f.state.closeFilled = true;
      assert.equal((await replacement.reconcile(f.id)).state, 'COMPLETED'); assert.deepEqual(socket.writes, [201]);
    } finally { tws.disconnect(); await first.release(); await successor.release(); await f.close(); }
  });
});
