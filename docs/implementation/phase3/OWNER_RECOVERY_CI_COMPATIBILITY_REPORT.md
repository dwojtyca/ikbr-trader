# Owner recovery CLI test compatibility evidence

Date: 2026-12-03. Status: implementation reviewed; all local release checks passed.
Contract: [accepted plan](OWNER_RECOVERY_CI_COMPATIBILITY_PLAN.md).

## Result

The EOF test now accepts a terminal readable stream or an explicitly paused
stream while checking removal of CLI input listeners, exact response sequence
and backend/observer cleanup before fixture teardown. It no longer requires a
particular isPaused flag after EOF.

The real unauthenticated child test waits for close so both output streams have
finished. It still requires exit 1 with stdin not ended by the parent, exactly one
validated AUTH_REQUIRED response, no diagnostic cause and no credentials/account
in either output. Stderr allows only the exact known Node DEP0205 module.register
warning, optionally followed by its exact trace hint. Tests reject extra lines,
other warnings, duplicated messages, malformed PIDs and secret contamination.

CI explicitly selects Node 24, matching the existing Docker deployment major,
instead of resolving an unbounded >=20 minimum. Runtime source, authorization,
broker behavior, operational configuration and the separate alert-recovery
implementation are unchanged. The failing CI runtime version was not supplied;
no exact Node version is invented as the cause of the historical failures.

Amendment A corrects a further integration-fixture ordering gap exposed by full
validation: cancellation uses host milliseconds while reconciliation starts on
the DB clock, and the fixture did not guarantee a strictly later start. The
fixture now reads the persisted barrier, waits boundedly on actual DB time before
any position/run publication, and asserts persisted started_at > barrier. The
200ms monotonic deadline and 100ms skew ceiling reject unhealthy test clocks.
Four USD/PLN cases prove the waiting branch executes and a distant future barrier
rejects without altering position generation or run inventory. Production's
strict barrier rejection and all existing scenario assertions remain unchanged.

## Review and validation

Independent plan reviewer `ci_fix_plan` accepted without blockers. Bounded worker
`ci_fix_worker` initially authored only the CLI test file and CI workflow. Different final
reviewer `ci_fix_final` accepted both the original diff and the integrated
three-file amendment with no blockers or required repairs.
All three requested/dispatched routes were `gpt-6-astra`/high. Token telemetry is
unavailable; worker elapsed time approximately four minutes, review elapsed time
unavailable. No model escalation. One independently accepted scope amendment
followed full integration failures; the same worker implemented its fixture-only
change. No changes were made to runtime source.

The local Node 24.4.1 owner-recovery test file passed 28/28. Validation uses an
archive of baseline a0093e9 plus only the reviewed three-file implementation diff;
all unrelated dirty work is excluded. Clean Docker build passed using Node
24.23.0, including the official accounting SDK checks and project build.
Final amended image:
`sha256:0850be66cf315230ff4d0531098703c5ce4e0134a25ee8c8e1bb50d8ca20322e`.

Lint, typecheck and standalone build passed. Both repaired tests passed in the
full container test run. Initial full-suite attempts exposed validation-harness
gaps: no Docker Compose CLI for configuration tests, and an isolated PostgreSQL
hostname outside test safety allowlists. No production code/test guard was changed
to work around those errors. A test-only image adds the official Docker CLI and
Compose plugin without a Docker socket; tests share only the disposable PostgreSQL
container network, with CI=true and loopback ikbr_trader_ci. The database uses
tmpfs, has no published host port and is separate from all operational services.

The full unit suite passed after harness correction. Full integration then failed
four PLN close scenarios (2303/2307); a second full run failed two (2305/2307).
The first detailed failure and both second-run failures explicitly reported
close_snapshot_before_terminal_barrier; the other original terse errors did not
expose their reason. Two isolated pre-amendment close runs passed 63/63, so those
passes alone were not accepted as a repair. Amendment A was reviewed and the
expanded isolated close suite passed 67/67. Final full checks on the amended
source all passed.

Final unit suite: 4,575 tests, 4,136 passed, 439 database-dependent skips and zero
failures. Database cases are exercised by the separate isolated integration run.
Final lint, typecheck and build passed. Full isolated integration passed 3,388/3,388
tests with zero skips, including both USD and PLN close suites and the four new
fixture regressions. Independent `ci_fix_final` also reviewed the report and plan;
its two factual wording corrections are incorporated. Final counts/status replace
the explicitly pending review checkpoint with observed command results.

No strategy/simulator change requires
backtests. Private command logs are in `/private/tmp/ikbr-ci-compat-results/`.
Exact-commit GitHub CI and publication are tracked in the delivery response;
local checks are not a claim of remote CI success. No deployment occurs.
