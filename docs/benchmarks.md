# Rust Benchmark Suite for Contract Hot Paths

This document describes the Rust/Soroban benchmark suite that exercises the
contract hot paths. It is intended to be reproducible: every benchmark runs
against deterministic ledger and time fixtures so results can be compared
across machines and CI runs.

## Goals

- Measure the cost of the contract hot paths that dominate on-chain execution.
- Cover the failure and boundary surface, not just the happy path:
  - authorization (authorized, unauthorized, expired)
  - boundary values (zero, max, overflow-adjacent)
  - resource limits (CPU/memory budget exhaustion)
  - external-call failures (host errors, reverted sub-calls)
- Keep runs deterministic via fixed ledger sequence, timestamp, and network id.

## Layout

```
benches/
  contract_hot_paths.rs   # benchmark runner: authorization, boundary, resource, external-call, ledger fixture
tests/
  contract_hot_paths.rs   # deterministic success/boundary/unauthorized/replay/failure tests for the same paths
scripts/
  bench-compare.sh        # regression check: compares two benchmark outputs against a threshold
.github/workflows/
  contract-bench.yml      # CI: runs the benchmark, stores artifact, compares against master
```

The benchmark is registered in `Cargo.toml` under `[[bench]]` with
`harness = false`, because it provides its own `main` and does not use the
libtest or criterion runner.

## Deterministic fixtures

All benchmarks build their environment from a single fixture module so that
ledger state and time never drift between runs:

```rust
pub const LEDGER_SEQUENCE: u32 = 1_000_000;
pub const LEDGER_TIMESTAMP: u64 = 1_700_000_000;
pub const NETWORK_ID: [u8; 32] = [0x11; 32];

pub fn ledger_info() -> LedgerInfo {
    LedgerInfo {
        sequence_number: LEDGER_SEQUENCE,
        timestamp: LEDGER_TIMESTAMP,
        network_id: NETWORK_ID,
        protocol_version: 20,
    }
}
```

Fixtures must not read wall-clock time or the ambient environment. Any
randomness is seeded from a constant so property tests replay identically.

## Hot paths covered

| Hot path | Success | Boundary | Unauthorized | Replay | Failure |
| --- | --- | --- | --- | --- | --- |
| Authorization check | yes | yes | yes | yes | yes |
| Value transfer / accounting | yes | yes | yes | yes | yes |
| Storage read/write | yes | yes | yes | yes | yes |
| External call dispatch | yes | yes | yes | yes | yes |

Each row is exercised by a named benchmark in `benches/contract_hot_paths.rs`
and mirrored by a unit/property test so regressions are caught even when
benchmarks are not run.

## Running

```sh
cargo bench --bench contract_hot_paths
```

Each benchmark prints one line in this format, which CI parses:

```
bench <name> <iterations> iters <ns> ns/iter
```

Local-network tests (success, boundary, unauthorized, replay, failure) run
with the standard test harness:

```sh
cargo test --features testutils
```

## Baselines and thresholds

- **Baseline:** the output of the most recent successful `master` run of
  `contract-bench.yml`, stored as the `contract-hot-paths-bench` artifact
  (retained 90 days). No timings are committed to the repository, because
  ns/iter depends on the runner hardware and changes between runners.
- **Threshold:** a benchmark fails CI when its `ns/iter` grows by more than
  **20%** over the baseline. Set in `contract-bench.yml` and passed to
  `scripts/bench-compare.sh`.
- **New benchmarks** with no baseline entry are reported and do not fail.
  **Removed benchmarks** that are missing from the current run do fail, so a
  regression cannot be hidden by deleting its benchmark.
- **Zero-cost baselines** (reported as 0 ns) are skipped, because the percentage
  change is undefined.
- **Resolution:** results are whole nanoseconds per iteration, so very cheap
  operations (a few ns) can show large percentage swings from a 1 ns change.
  If a benchmark is flaky at this resolution, raise its iteration count or
  remove it from the comparison rather than loosening the threshold.
- **Reproducing a failure:** run `cargo bench --bench contract_hot_paths` on the
  base commit and on the PR commit, save each output, then run
  `bash scripts/bench-compare.sh <base-output> <pr-output> 20`.

## Interpreting results

- Compare against the previous master run in CI; a regression beyond the
  configured threshold fails the benchmark job.
- Resource-limit benchmarks report the point at which the budget is exhausted
  rather than a raw duration, so the number is stable across hardware.
- External-call failure benchmarks assert the error variant returned, so a
  change in error mapping is visible even if timing is unchanged.

## Migration, indexing, monitoring, rollback

- **Migration:** benchmarks are additive; no contract storage layout changes.
  Existing deployments are unaffected and no migration entry point is added.
- **Indexing:** benchmark fixtures use the same event schema as production, so
  indexers can replay fixture ledgers without special-casing.
- **Monitoring:** CI publishes the benchmark output per run as an artifact and
  fails the job on regressions over the threshold. Per-hot-path deltas appear
  in the comparison step log.
- **Rollback:** the suite is test-only. Reverting the benchmark commit removes
  the `[[bench]]` entry, the workflow, and the comparison script, and leaves
  contract behavior untouched.
