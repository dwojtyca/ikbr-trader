# Owner recovery CLI test compatibility

Date: 2026-12-03. Baseline: a0093e97e7e2705851723c588bd0344caf61838d.
Status: accepted by independent `ci_fix_plan` (gpt-6-astra/high), with no blockers.
Owner authorized fixing the two failing tests.

## Evidence and scope

CI run 47096679659 failed two assertions in owner-recovery-cli.test.ts: a completed
input stream reported isPaused=false after successful exit, and a correctly
rejected unauthenticated child emitted Node DEP0205 for module.register through
the tsx loader. Both targeted tests pass locally on Node 24.4.1. At the baseline,
CI selected Node from engines.node >=20; deployment uses node:24-bookworm-slim.
The exact failing CI Node version is not available from supplied log evidence.

Read AGENTS.md, [roadmap](../ROADMAP.md),
[automatic recovery](AUTOMATIC_PAPER_STARTUP_RECOVERY_PLAN.md), and
[model routing](MODEL_ROUTING_GUIDE.md). This package repairs test portability and
aligns CI with deployment's Node 24 major; it does not implement the separate
resolved-alert recovery plan, deploy, mutate broker state or change CLI behavior.
Preserve all unrelated dirty files and operational configuration.

## Contract and changes

- Change only apps/execution-engine/src/accounting/owner-recovery-cli.test.ts,
  .github/workflows/ci.yml, this plan and the accompanying report.
- Successful EOF case must still prove exit 0, correct terminal response for
  prepare/observe, cleanup of CLI-owned input listeners and backend/observer
  resources. Replace the platform-dependent isPaused-only assertion with a
  terminal-readable-or-paused assertion and explicit listener cleanup. Existing
  late EOF and unknown-finalize tests remain unchanged and passing.
- The real child-process test must still verify exit 1 without closing its input,
  AUTH_REQUIRED, absent error cause, exactly one valid protocol response and no
  secret in either stdout or stderr. Wait for child close rather than exit to
  ensure captured streams are complete; bounded 5-second watchdog remains.
- Permit only the exact known Node DEP0205 module.register warning and its exact
  optional standard trace-deprecation hint on stderr. Do not blanket-ignore stderr,
  suppress all Node warnings, or accept arbitrary errors. Test the narrow matcher
  against unexpected diagnostics and credential-containing text if factored out.
- Set setup-node node-version to '24', matching the existing Docker major.
  Keep package engines unchanged; supported minimum is not a reproducible CI
  version selection. No new dependencies or runtime source changes.

## Validation and release

Run the complete owner-recovery-cli file on installed Node 24.4.1 and, if
available, current Node 24 in an isolated container. Exercise warning-present and
absent paths without real broker/provider/database calls. Prove rejected unrelated
stderr and retained late EOF, auth, cleanup and uncertain outcome assertions.
Critical independent plan and hostile implementation reviewers are different
gpt-6-astra/high agents. Delegate the bounded test/workflow implementation to
gpt-6-astra/high because this tests an authorization/recovery boundary.

After targeted checks, validate the exact scoped tree (exclude unrelated dirty
work) with pnpm lint, pnpm typecheck, pnpm test, pnpm test:integration on isolated
PostgreSQL, pnpm build and a clean Docker build. Never point fixtures at the
operational database. No strategy changes, hence no backtest changes required.
Review final diff, report evidence and requested/actual models with unavailable
telemetry labelled, commit/push only this scope on main and verify exact-commit CI.
If other failures appear, diagnose before changing source; material scope or
runtime semantics changes require an amended independently reviewed plan.

## Amendment A — integration fixture ordering (accepted)

Full integration on the scoped Node24.23 image exposed four PLN close fixture
failures, first explicitly close_snapshot_before_terminal_barrier. Two targeted
63-test runs passed, but a second full integration reproduced two PLN failures.
The fixture stamps cancellation with host milliseconds, immediately publishes a
DB-started reconciliation, and only synchronizes the completion timestamp after
publication. It does not ensure the strictly later started_at required by the
unchanged production evaluator; clock skew or same-millisecond ordering can
prevent tests from reaching their intended failure scenarios. Exact predicates
for all original failures are not yet observable from their terse assertions.
The second full run subsequently confirmed close_snapshot_before_terminal_barrier
for both failures (parallel same-key and initial-refresh recovery). Reviewer
`ci_fix_plan` accepted the amendment on 2026-12-03, gpt-6-astra/high.

Extend permitted file scope only to
apps/execution-engine/src/lifecycle/close.pg-integration.test.ts. Before fixture
refresh begins its position snapshot or reconciliation, read the persisted close
operation barrier. If present, boundedly wait for actual DB clock (decoded in the
same millisecond representation as production) to be strictly later. Use a
monotonic 200ms deadline and assert no >100ms clock skew, as the existing fixture
completion guard does. Start publication only after the observed condition, then
assert persisted started_at > that barrier, with both timestamps in any failure.
Never edit a timestamp, fabricate a snapshot, increase production freshness or
relax the evaluator's <= rejection. Keep existing completion/host clock checks.

Acceptance includes a deliberately persisted current/future-within-bound barrier
to exercise synchronization, and a too-far-future barrier that fails boundedly
without publishing a new snapshot/run. Reuse fixture options for these tests;
prove the within-bound case actually waits and the rejection leaves position
generation as well as run inventory unchanged.
no standalone runtime abstraction. Existing late/unknown submission, cancellation
and newer snapshot scenarios must retain all their assertions. Full targeted
close suite plus full isolated integration must pass; required checks rerun for
the final integrated source and independent hostile review covers the amendment.
