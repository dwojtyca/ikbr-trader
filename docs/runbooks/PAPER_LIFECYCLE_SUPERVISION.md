# PP5 Paper lifecycle supervision

This is the configuration and recovery contract for the
[PP5 implementation](../implementation/phase3/PP5_IMPLEMENTATION_PLAN.md).
It does not authorize deploying these settings, Paper entries, notification probes
or broker actions. PP4 source coverage and PP7 broker acceptance remain separate.
One whole long stock share, original ownership and deterministic close risk remain
the only supported close scope. No new entry AI approval is needed for closing.

## Permission migration

| Setting | Default | Meaning |
| --- | --- | --- |
| `TRADING_ENABLED` | `false` | Existing master switch. Both entry and full-close writes require true. Authenticated cancel/reconciliation exemptions remain. |
| `EXECUTION_ENTRIES_PAUSED` | `true` | Separate startup ceiling on entries. It does not disable owned-position management. |
| Durable account pause | `true` on adoption | Survives process restart. Setting the startup ceiling false never clears this pause. |
| `EXECUTION_LIFECYCLE_AUTOMATION_ENABLED` | `false` | Enables automatic deadline close only after explicit configuration and master/account/risk checks. Observation remains active without it. |
| `EXECUTION_EXIT_BEFORE_CLOSE_MINUTES` | `15`, allowed15..60 | Exit deadline relative to the original verified instrument session. Pinned before entry dispatch; later settings cannot postpone it. |
| `EXECUTION_LIFECYCLE_ADOPT_EXISTING` | `false` | Explicit recovery-policy adoption for older owned entries without a PP5 policy. Requires master=false and entries paused. |

During an authorized rollout, first stop new entries and disable master writes,
preserving broker protection. Apply migrations22–24 and start the reviewed image.
First account-control adoption refuses master=true. Inspect the original ownership
and immutable configuration before enabling automatic management. Missing policy on
older ownership is a visible hold, not a guessed historical deadline. Explicit
disabled adoption needs a fresh verified schedule covering the original attempt;
it records a new recovery policy and cannot invent an unavailable original session.
Turn adoption off on the later compatible startup that enables management.

To pause entries while retaining supported automatic close, keep master=true and
use the durable pause (or startup entry ceiling). Master=false still blocks full
close; it does not close positions or cancel broker protection. Configuration
examples retain writes off, entries paused and automatic close off.

## Authenticated control and observation

All endpoints use the existing execution Bearer authentication and audit. Pause
and observation-only reconciliation additionally require a known allowed account
even when master writes are disabled. No browser secret or new UI control is added.

| Endpoint | Purpose |
| --- | --- |
| `GET /execution/entry-control` | Configured pause, durable state, revision and audit history |
| `POST /execution/entry-control/pause` | Body `{"reason":"operator reason"}`; blocks subsequent entry sends without changing broker orders |
| `POST /execution/entry-control/resume` | Same body; requires master, startup ceiling off, automatic lifecycle, fresh broker/observer state, confirmed alert transport and existing configuration/research checks |
| `GET /execution/lifecycle/supervision` | Observer health, pinned policy, lifecycle observations, active faults, delivery attempts and provider acknowledgement |
| `POST /execution/lifecycle/:id/close` | Existing audited one-share close with UUID requestId and limitPrice; master/risk/ownership checks still apply |
| `POST /execution/lifecycle/:id/close/reconcile` | Existing observation-only diagnostic; the background observer invokes this service automatically |

Resume never resets attempts, acknowledges a broker action, clears a close
reservation or overrides a research/risk failure. Entry dispatch and pause share
the account lock. A send which already happened before pause won the lock remains
an existing broker action; pause is not cancellation.

## Normal operation and deadlines

The observer starts immediately and ticks every5s, with nonoverlapping work and a
database account lock across processes. It discovers durable attempted ownership
and close operations, resolves original configuration even after assignment removal,
and refreshes IBKR positions/reconciliation. Protection requires exact owned TP/SL
shape and typed evidence, not a local declaration. Terminal completion requires
independent broker flat/no-working-order evidence; fees may remain accounting-pending.

The exit session comes from exact instrument calendar identity and broker UTC
intervals. Early closes and DST follow that evidence. Entry and final dispatch are
denied at the pinned exit deadline. Expiring the entry window does not close a
position. At deadline, the enabled supervisor obtains a current validated bid and
uses the existing full-close service. It cancels pending parent/protective orders,
rechecks current quantity and only dispatches SELL for exactly one owned share.
TP/SL winning a race suppresses a redundant SELL. A cancel-only zero-fill completion
requires positive terminal proof for all three original legs.

Original request/attempt markers survive restart. Existing close work is observed,
never blindly repeated. Normal observation and completion require no manual API
polling. Shutdown drains work and leaves broker protection in place.

## Faults and escalation

An intentional protective-cancellation interval is bounded. Errors/unknown outcomes
escalate immediately; slow closing and stale observation are watched independently
of a blocked close promise. Critical local status is generated within15s of an
observed fault. Delivery state is observable within60s when storage/transport are
available. These are supervision targets, not exchange-fill guarantees.

Failed/unknown cancellation, rejected or unfilled LMT close, absent independent
evidence, competing foreign orders, wrong quantity/type, stale/disconnected feeds,
or a missed session deadline retain a durable hold and account reservation. No
automatic cancel/replace/reprotection is implemented. A timeout never proves
cancellation. A close dispatch marker, including a crash before acknowledgement,
is never retried. A crash after automatic intent but before close-operation creation
also remains a visible hold. Subsequent writes require a separately supported,
audited deterministic recovery capability or an authorized owner-operated IBKR
action; a new request UUID is not an escape hatch.

After manual broker intervention, verify current position, outstanding orders,
typed executions and reconciliation through the supported observation flow. Do not
delete local rows or clear safety counters to simulate flat state. If independent
proof stays unavailable, entries stay paused and escalate to the owner.

Faults deduplicate by account/original ownership/code. Fresh exact broker evidence
resolves the active episode; recurrence creates a new one. Delivery or human
acknowledgement is not proof that a safety fault is resolved. Immutable terminal
proofs retain their original IDs/economic fingerprints; later legitimate ownership
does not invalidate old completion, but corrections or old working legs do.

Existing Telegram credentials configure the transport. Each process gets one
durable transport-check message; until confirmed, readiness is UNVERIFIED. This
check is sent only when the configured service is actually started, not by tests.
Provider `ok:true` plus message ID establishes provider acknowledgement, not human
receipt. PENDING/SENDING/FAILED/UNKNOWN/DISABLED remain distinct. There are at most
three charged notification attempts per episode, with5s/15s retry delays and a5s
request deadline. An ambiguous notification can duplicate; broker writes cannot.
Failed/unknown/exhausted critical delivery blocks unattended admission while
supported close/reconciliation continues. No real recipients are used by tests.

The account-wide `BROKER_STATE_STALE` watchdog still blocks entries after 10s
without a successful observation. Its notification alone may wait 5s from the
episode's first observation when a current, complete broker capture proves the
account flat, with no working orders, uncertain local operations or other faults.
This proof is bound to the current process, connection and position generation;
its oldest acquisition time must be less than 10s old. Missing or expired proof
makes the notification immediately due. Recurrence or restart cannot extend the
original deadline. Proposal-scoped faults and protection/unknown-outcome alarms
do not receive this delay.

Recovery within those 5s can finish an entirely unattempted notification as
`COALESCED`. This records a recovered transient, not Telegram delivery or human
acknowledgement. Fault episodes and their timestamps remain in supervision history.
Recovery after the deadline, any delivery attempt, or uncertain proof leaves the
existing delivery path intact. Repeated qualified transients remain individually
auditable; there is no periodic summary of these unattempted transients. An active fault still blocks
admission even when its notification has not become due.

The notification decision checks live connection identity and proof expiry just
before committing its transaction. Known drift after a confirmed commit generates
an immediate fault; it does not rewrite coalesced history. Broker connectivity and
database commit cannot be atomic. A process crash or uncertain commit acknowledgement
can prevent this direct follow-up, so existing startup, observer, freshness and
transport checks continue to deny unsafe admission during recovery. Do not retry an
uncertain transaction blindly or treat notification coalescing as trading permission.

### Recovery of exhausted historical notifications

The resolved-alert recovery implementation adds a separate summary for exhausted,
resolved account-wide `BROKER_STATE_STALE` and `SUPERVISOR_FAILURE` notifications.
It requires a fresh complete flat checkpoint, current accounting ownership and
capture, a healthy observer, a confirmed current-process transport probe, and no
active faults or reconciliation holds. It cannot cover proposal-scoped faults,
active incidents, other fault codes or unknown financial outcomes.

Each immutable batch contains at most 50 exact historical notifications. Their
original faults, outbox records and attempts remain unchanged, including UNKNOWN
deliveries. A batch has at most three charged send attempts, with 5s/15s delays;
restart does not reset that budget. Exhaustion retains the hold. Do not repair it
by deleting records, resetting counters or marking historical messages delivered.

A provider acknowledgement first records `ACKNOWLEDGED_PENDING_VALIDATION`.
Fresh evidence and unchanged membership must then validate before the disposition
becomes `COVERED`. Stale evidence delays this step without sending the acknowledged
summary again. A changed bot or numeric recipient holds an unfinished batch;
restoring its original destination permits revalidation. Token rotation for the
same bot and recipient preserves identity. An already validated disposition is
permanent evidence of that historical notification obligation; later destination
rotation does not erase it. It is never reusable evidence of broker readiness.

The supervision endpoint and terminal status distinguish pending, unknown,
exhausted, acknowledged and covered recovery members, evidence conflicts, batch IDs, hold reasons and
retry times. Provider acknowledgement proves neither human receipt nor permission
to trade. Recovery never clears durable entry pause, enables master writes or
bypasses current accounting, reconciliation, research, AI or risk checks.

Implementation and isolated test results are tracked in the
[recovery report](../implementation/phase3/RESOLVED_ALERT_RECOVERY_REPORT.md).
Do not infer that the running service has this change from the presence of these
instructions; rollout requires the reviewed image and separate runtime evidence.

Structured broker-phase diagnostics distinguish session and ordinary snapshot
reads, accounting readiness, clock wait, replay and persistence. Original error
name/code/message are sanitized before logging; unavailable provider details are
not invented. A successful ordinary reconciliation does not establish accounting
readiness. Periodic captures may skip a complete, still-current capture whose
attempt started within 5s; explicit and fresh-request captures retain their behavior.

During a database outage durable persistence cannot be promised: process-local
critical status/logging and entry denial apply until audit storage recovers. A
restart rebuilds work from DB plus IBKR, never from cached healthy status.

## Rollback

Keep ownership, attempts, original policy, close markers and fault/delivery history.
Migration 47 adds recovery batches, immutable membership, attempts and dispositions.
Keep these records on rollback. Older code conservatively continues to see the
original delivery debt; do not rewrite originals to make an older image pass its
gate. Preserve the durable pause and use a compatible reviewed fix.
Do not deploy an old writer that ignores the durable pause or new lifecycle state.
Migration 32 adds notification checkpoint/policy fields and `COALESCED`. Preserve
these rows and delivery attempts. Rolling back the image to code that does not
understand this disposition is not a supported recovery: keep entries paused and
deploy a compatible reviewed fix. Do not relabel coalesced rows as delivered or
restore an old database over newer broker activity to make rollback succeed.
Keep master disabled until a compatible reviewed version can manage existing
ownership. PP5 does not enable the PP7 repeated-entry policy, perform a Paper soak,
prove provider/broker readiness, or change Live authorization.
