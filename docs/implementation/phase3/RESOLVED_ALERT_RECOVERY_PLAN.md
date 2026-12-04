# Recovery of exhausted notifications for resolved lifecycle faults

Date: 2026-12-03. Status: accepted plan and independent final document review.
Baseline: `398533cdd85d2660602de3307681f40221f851ac`.
Owner request: plan the correction; implementation and deployment are not part
of this documentation task.

## Implementation authorization and verification hold — 2026-12-03

The owner subsequently authorized implementation on baseline
`aa57f39a270cda00bf35bc77075e5a7a45312d06`, explicitly forbidding commits until we
have verified that the change works and solves the reported problem. For this
implementation, leave all changes uncommitted and unpushed for shared review;
this overrides the publication steps below. No automatic release/deployment or
entry resume is inferred from this implementation request. Exact-commit remote
CI cannot be performed without a commit and therefore remains deferred, not
reported as passed. All local checks and independent hostile review still apply.

Acceptance must include a production-wired isolated reproduction of the observed
22-alert debt, showing the original blocking predicate before recovery, a valid
summary acknowledgement and disposition, then disappearance of only that debt.
Compare original audit records before/after, test current pause/financial holds,
restart and exhausted/unknown summary outcomes, and expose the same result through
operator diagnostics. Use real PostgreSQL and the real checkpoint/store/worker;
provider and broker IO remain fixtures in implementation tests. Report clearly
whether actual operational recovery has or has not been demonstrated. A passing
mocked eligibility helper alone is insufficient problem-resolution evidence.

## Validation-only fixture amendment

Full integration exposed a nondeterministic pre-existing setup in
`packages/shared/src/instrument-research/source-demand-migration.pg.test.ts`:
the concurrent provider-cooldown test seeds two time-derived manifests with the
same process identities. Crossing a database-clock second between seeds changes
the manifest hash and correctly triggers `RESEARCH_PROCESS_IDENTITY_CHANGED`
before the concurrency assertion. The test intends two issuers under one manifest.

Bounded correction: keep one seeded manifest and use a separate production
ResearchStore on the same isolated pool for the second issuer's identity. Retain
all cooldown lock, charged-attempt and committed-deadline assertions; explicitly
assert shared manifest identity and distinct issuer. No production research code,
clock/identity guard or unrelated dirty fixture may change. Validate the targeted
test and full integration suite. Independently review this amendment before edit,
then include the one-file change in the final implementation review.

Also update exact migration-list expectations to include additive migration 47;
preserve the existing exact equality and historical audit checks.

## Problem and evidence

The December 3 read-only diagnostic found 22 exhausted fault notifications:
11 BROKER_STATE_STALE and 11 SUPERVISOR_FAILURE episodes from November 25–26.
All episodes were inactive; every notification had three attempts and UNKNOWN
delivery. Twenty had lease_expired and two provider_request_uncertain. The current
process transport probe was DELIVERED. These are timestamped observations, not
proof of future readiness or that the old messages reached a person.

`LifecycleAlertStore.entryFailure` blocks exhausted undelivered fault notifications,
including resolved episodes. Its existing exemption for resolved, unattempted
FLAT_WATCHDOG_V1 COALESCED rows does not cover these alerts.
`claimNext` only selects attempts below three.
Consequently exhausted resolved notifications have no automatic recovery path.
Restart or waiting cannot reset this debt. The cause of the historical transport
uncertainty itself has not been established.

Relevant contracts: [roadmap](../ROADMAP.md),
[continuous operation](CONTINUOUS_PAPER_OPERATION_PLAN.md),
[automatic recovery](AUTOMATIC_PAPER_STARTUP_RECOVERY_PLAN.md),
[supervision runbook](../../runbooks/PAPER_LIFECYCLE_SUPERVISION.md),
[model routing](MODEL_ROUTING_GUIDE.md).

## Bounded outcome and policy change

Add durable recovery summaries for exhausted notifications belonging to resolved,
account-wide BROKER_STATE_STALE or SUPERVISOR_FAILURE episodes only. A confirmed
summary can discharge the notification obligation for its exact member episodes.
It never changes original delivery outcomes to DELIVERED, resolves a fault,
acknowledges a broker operation, or grants trading permission.

This explicitly supersedes the old permanent notification hold only for this
narrow class after the evidence and delivery checks below. Proposal-scoped faults,
protection alarms, unknown orders, other codes and active faults retain existing
behavior. No generic ignore/ack/reset endpoint, direct SQL repair, alert deletion,
new UI, strategy change, TWS restart or broker-write path is included.

Use the existing alert worker and configured transport. Automatic recovery does
not alter durable pause or master configuration. Normal `pnpm start` resume and
all existing admission checks remain the only path back to entries. Recovery
does not itself require broker writes enabled; same business logic applies under
existing environment/account policies. Operational rollout is Paper only.

## Evidence contract

Before creating or activating a recovery disposition require:

- Exact configured and broker-confirmed account, current connection/process and
  source generation; no inferred account or environment from ports.
- Fresh complete CLEAN reconciliation and accounting coverage under existing
  production validators, not a local count or `/ready` alone.
- A complete account-flat/no-working-order proof and no unresolved local entry,
  close, cancel or unknown submission state, using the existing notification
  checkpoint proof where adequate. Require its existing maximum 10-second age,
  no future timestamp, and live generation validation immediately before commit.
- Healthy lifecycle observer, current transport worker and confirmed current
  process probe; no active faults or unresolved reconciliation holds.
- Every selected fault is inactive with recorded resolution and no proposal
  attribution; each original notification is UNKNOWN or FAILED, attempts=3,
  and has no live sending lease. Other statuses are excluded.

If the existing proof cannot establish any condition, hold with a precise code;
do not approximate it. The initial implementation deliberately leaves nonflat
accounts pending while observation and normal protective exits continue.
Call notification checkpoint eligibility with `resolving=true` and independently
require zero active faults: that helper intentionally excludes account-wide
BROKER_STATE_STALE from its own fault query. Recovery eligibility must not call
the unchanged full entryFailure/observationPermit gate, which includes the very
historical notification debt being recovered; reuse individual evidence checks
without excluding any other safety condition.

## Durable identity, transactions and delivery

Add an additive migration with recovery batch, immutable membership, attempt and
disposition records. Select the next migration number from current source at
implementation time. Preserve original outbox rows, attempts, errors, message IDs,
fault history and timestamps byte-for-byte; never reset counters.

A batch binds version, account, sorted exact fault/outbox IDs, resolution and
original-attempt fingerprints, creation checkpoint/process/generation, and the
canonical hash of its immutable summary payload. At most 50 members per batch;
stable ID ordering gives bounded deterministic chunks. A unique member constraint
prevents the same original outbox entering overlapping batches. One unfinished
batch per account; existing batch identity survives restarts and new start calls.
New faults cannot be appended to a frozen batch.

Follow the existing account `snap:` advisory-lock and row-lock ordering. Creation,
claims, completions, disposition activation and the admission query must share the
serialization discipline. No provider IO inside DB transactions. Check live
source identity before commit and use the existing post-commit drift treatment;
do not claim atomicity between broker, database and provider.

Each recovery DB stage has a 1750ms wall-clock deadline including pool acquisition,
100ms lock timeout/try-lock, and server statement/idle-transaction timeouts within
the remaining budget. Use the existing bounded clock-alert transaction pattern:
cancel/dispose a timed-out session and release a client acquired after timeout;
no late application callback may issue new work, COMMIT or provider send. An
already transmitted COMMIT may succeed without acknowledgement or finish after
the deadline; retain UNKNOWN and use bounded durable readback before progress,
including whether disposition activation committed. Normal fresh entry gates
always remain required. At most one recovery
action per worker turn, with at most two DB stages plus one 5s transport request
(8500ms total deadline); no recovery loop inside a turn. Ordinary due alerts/probe
are checked first on the next turn. Failed acquisition or exhausted stage budget
yields to ordinary work. Tests must stall pool acquisition, locks, statements,
COMMIT and late callbacks and prove bounded return, no new work after cancellation,
and faithful resolution of an uncertain committed disposition.

Send a Polish recovery summary stating that these exact incidents are resolved,
historical deliveries remain uncertain, and this is notification recovery rather
than a trading activation. Include batch ID, counts, time span and bounded member
identifiers, without secrets or raw broker/provider payloads. Retain the immutable
payload/hash for audit. Provider acknowledgement requires existing validated
`ok:true` plus positive message ID, never HTTP status alone or operator assertion.

Freeze a versioned transport destination identity in the batch and each attempt:
Telegram bot numeric identity plus normalized configured recipient identity,
stored as a SHA-256 identity digest, never the token or a token hash. Validate bot
identity using the numeric token prefix without retaining credential material;
unsupported recipient aliases or unparseable identity hold recovery explicitly.
For this first version require a numeric chat ID and normalize it as a decimal
string. Compare current identity before claim and acknowledgement/activation.
Token rotation for the same bot and numeric recipient preserves identity. Changed
bot or recipient holds the existing batch and retained acknowledgement; no budget
reset, replacement batch or automatic resend. Restoring the original identity
allows normal evidence revalidation. A mismatch during an in-flight send retains
the original destination-bound acknowledgement but prevents activation. This does
not assert recipient ownership or human receipt; use the existing protected config.

A new recovery batch has at most three durable charged transport attempts, delays
5s/15s and the existing 5s HTTP deadline. A 15s claim lease allows bounded DB
completion overhead; late completion is fenced by exact attempt/lease token.
Timeout, process death or uncertain COMMIT preserves UNKNOWN and consumes the
attempt. Notification retry may duplicate messages and must use the SAME batch;
it is never permission to replay a broker action. A read after uncertain COMMIT
must resolve durable state before another claim. No automatic new batch or budget
reset when exhausted. Exhaustion remains an explicit hold requiring a future
separately reviewed recovery decision, not an endless message loop.

Provider acknowledgement and disposition activation are separate durable facts.
Persist a valid acknowledgement even if evidence became stale while sending;
keep the batch ACKNOWLEDGED_PENDING_VALIDATION without another send. Revalidate
all evidence and immutable member fingerprints before atomically recording the
disposition. Connection change, new fault or unknown financial state delays that
step; a later fresh valid checkpoint can complete it using the same acknowledgement.
Changed member evidence is a conflict hold, not permission to rebuild history.

The admission query ignores an old notification obligation only when a validated
disposition joins its exact batch/member identity and confirmed summary delivery.
This is permanent coverage of that historical notification, not reusable broker
readiness evidence. Current active faults, new episodes, worker/probe health,
reconciliation, accounting, pause, session, risk and research remain independent
fresh gates. A recurrence creates a new episode and is never covered by old IDs.

## Implementation packages and ownership

1. Critical persistence and recovery: `apps/execution-engine/src/lifecycle/`,
   additive migration in the existing migration directory, and associated tests.
   Reuse transport/proof/lock helpers; do not rewrite the notification subsystem.
   Integrate narrowly in execution startup only if worker wiring requires it.
2. Critical admission integration: update `entryFailure` and all consumers so
   diagnostics and admission use the same disposition predicate. Keep original
   status unions unless necessary; prefer separate recovery records over changing
   the meaning of UNKNOWN or COALESCED. Bound diagnostic queries and responses.
3. Operator reporting: existing supervision API and shared diagnostic formatter,
   plus `tools/paper-verify-stack` presentation if required. Show pending/unknown/
   exhausted/acknowledged/covered counts, reason, batch ID and next retry time in
   Polish, separately from current faults and actual entry pause.
4. Documentation and release report: update supervision and continuous-operation
   runbooks with new semantics, limits and rollback compatibility.

Implementation routes: gpt-6-astra/high for critical packages and integration;
gpt-6-luna/medium may implement presentation under accepted fixed DTO semantics.
Independent plan reviewer gpt-6-astra/high; different final hostile reviewer
gpt-6-astra/high, neither reviewing their own work. Provide exact files/contracts,
dependencies, invariants, checks and stop conditions before each delegation.
Preserve all pre-existing dirty ES/backtest, signal-engine, recovery report and
research-test changes. Any broadened fault eligibility or weakening of evidence
requires plan amendment and new review before implementation.

## Acceptance and hostile validation

- Fixture reproduces the observed 22 resolved/exhausted alerts: existing code
  holds; one acknowledged valid summary covers exactly those IDs without changing
  any original row/attempt, and removes only the notification-specific hold.
- Active/recurrent/proposal-scoped/other-code faults, outstanding exposure/orders,
  incomplete or stale/future evidence, missing accounting, wrong account/generation,
  failed probe and transport disabled all prevent disposition activation.
- Source switch, new active fault and member evidence change during provider IO;
  valid acknowledgement is retained, no premature disposition or second send.
- Two workers/start calls, account isolation, lock contention, membership races,
  duplicate acknowledgement, stale completion and restart preserve unique batches,
  exact membership and charged attempt ceilings.
- Crashes before claim COMMIT, after claim, after send, after provider response,
  during completion and during activation; DB loss/uncertain COMMIT never invent
  delivery, erase debt, reset budgets or unblock admission.
- Malformed/oversized provider acknowledgement, timeout, exhausted retries,
  transport configuration change and more than 50 members remain bounded and
  truthful. Recovery sends cannot starve urgent ordinary fault/probe delivery;
  give ordinary due alerts priority in the existing singleflight worker.
- Durable pause and master-off survive successful recovery; all other entry,
  unknown broker submission, AI/risk and close guards retain regression coverage.
- Fresh migration and upgrade with existing UNKNOWN/SENDING/COALESCED data;
  old binaries conservatively keep a hold rather than treating summaries as
  original deliveries. No schema rollback or restoring old operational snapshots.

Use mocked providers and isolated PostgreSQL only. Run targeted lifecycle/PG
tests, then `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:integration`,
`pnpm build`, and a clean pinned Docker build. No strategy behavior changes or
new backtests are planned. Independent hostile review must accept the integrated
change before scoped main commit/push and exact-commit CI verification.

## Deployment and documentation-only delivery

Future rollout requires a verified release, private DB/config backup, preserved
durable pause, compatible pinned image and fresh account evidence. Observe actual
summary acknowledgement/disposition and recheck all normal resume gates. No direct
row edits, fabricated delivery, Live activation or implementation-time provider
calls. This plan alone does not unblock the current runtime.

For this planning task: independent plan review, revision, separate independent
final document review, local facts/links/diff validation, scoped documentation
commit/push and exact-commit CI. Do not run unchanged runtime suites for prose.
Record requested/actual reviewers, findings, revisions and available telemetry
below; unavailable token/time measurements are explicitly unavailable.

## Review record

Plan reviewer `alert_plan_review`, requested/actual `gpt-6-astra`/high, found two
blocking gaps: finite DB-stage deadlines and transport destination identity.
Revision 1 addresses both and clarifies checkpoint/full-gate separation; revision 2
corrects the in-flight COMMIT uncertainty wording. Reviewer accepted after these
two revision rounds, with no remaining blocking findings.

Separate final document reviewer `alert_document_review`, requested/actual
`gpt-6-astra`/high, accepted with no blockers. Its factual clarification about the
existing COALESCED exemption is incorporated. Both reviewers performed read-only
reviews and did not author the plan. Tokens and elapsed review time unavailable;
no model escalation. Relative links and local whitespace/diff checks passed.
No runtime suites were rerun for prose. Publication and exact-commit CI are tracked
in the delivery response. No implementation performed.
