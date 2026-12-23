# Relayer

The relayer is the Rust component that admits signed Soroban transaction
submissions and forwards them to the Stellar/Soroban network on behalf of
submitters. It is the admission point for relayed submissions: it decides
whether a submission is allowed, rejected as a replay, or rejected for
exceeding its rate limit.

Design details for rate limiting live in
[`docs/relayer-rate-limits.md`](../docs/relayer-rate-limits.md).

## Status

Read this before relying on the relayer:

- **Not built by Cargo.** `relayer/` has no `Cargo.toml` and is not listed as a
  workspace member or `[[bin]]` in the root `Cargo.toml`. `cargo build` and
  `cargo test` at the root do not compile `relayer/src`. The code here is
  currently only compiled if a manifest is added for it.
- **Two rate limiters exist.** `src/lib.rs` (library) and `src/main.rs`
  (binary) each define their own `RateLimiter`, with different models (see
  [Rate limit behavior](#rate-limit-behavior)). Neither is wired to a
  submission path.
- **No submission loop.** `main.rs` constructs the limiter and exits. Its
  comment says real submission wiring "lives elsewhere". Nothing in this
  directory calls the Soroban network.

## Purpose

For each submission, the relayer:

1. Checks the submitter is authorized.
2. Rejects a repeated `submission_key` as a replay.
3. Checks and updates the submitter's rate-limit window.
4. Admits the submission only if all checks pass.

Checks run before any counter or replay-key state is written, so a rejected
submission does not consume quota.

## Supported chains

- **Stellar / Soroban only.** The relayer's trust model and rate limits are
  written against Soroban transaction submission (see
  `docs/relayer-rate-limits.md`). No other chain is supported.

## Configuration

The binary (`src/main.rs`) reads these environment variables once at startup:

| Variable                   | Default | Purpose                                              |
|----------------------------|---------|------------------------------------------------------|
| `RELAYER_OPERATOR`         | `""`    | The only submitter identity that may submit.         |
| `RELAYER_RATE_LIMIT`       | `10`    | Max submissions per submitter per window.            |
| `RELAYER_RATE_WINDOW_SECS` | `60`    | Window length in seconds.                            |

Notes:

- `RELAYER_OPERATOR` is required in practice. If it is unset, the operator is
  the empty string, and a submitter whose identity is also empty would pass the
  authorization check. Set it explicitly in every deployment.
- Unparseable `RELAYER_RATE_LIMIT` or `RELAYER_RATE_WINDOW_SECS` values are
  **silently replaced with the defaults** (`.parse().ok()` then `unwrap_or`).
  A typo in production runs with the default limit and no warning. Verify the
  values after deploy.
- Limits are loaded from operator configuration only, never from a request.

## Rate limit behavior

There are two implementations, and they behave differently:

**`src/main.rs` (`RateLimiter` in the binary)**

- Single operator identity. Any other submitter gets `Unauthorized`.
- Fixed window per operator, starting at the first submission in the window.
  When `now - window_start >= window`, the counter resets.
- Over the limit returns `RateLimited` without changing state.
- Replayed `submission_key` returns `Replay` and does not change the counter.
- Uses `std::time::Instant`, so limits are not deterministic under test unless
  `now` is injected (it is, via the `now` argument).

**`src/lib.rs` (`RateLimiter` in the library)**

- Per-submitter limits, set with `set_limit(Role::Operator | Role::Admin, ...)`.
  `Role::Submitter` cannot configure or reset.
- A submitter with no configured limit gets `Unauthorized`.
- Over the limit returns `LimitExceeded { submitter }`.
- Replay returns the **original decision** and does not increment the counter.
- Window rolls over at `now >= window_start + window` using caller-supplied
  `u64` time, so it is deterministic.

Both are in-memory only. See [Failover and restarts](#failover-and-restarts).

## Failover and restarts

**Nothing is queued and nothing is retried in this code.** Behavior when the
relayer or the network is unavailable:

- **Relayer process down:** submissions are not accepted. The relayer has no
  persistence and no queue, so there is nothing to resume on restart. Callers
  receive whatever error their transport returns and must resubmit. This
  crate does not implement the transport.
- **Restart:** rate-limit counters and replay keys are held in memory and are
  **lost on restart**. After a restart, a previously seen `submission_key` is
  accepted again and every submitter's window starts fresh. Callers must not
  rely on replay protection across restarts until persistence is added.
- **Network unavailable:** not handled here. The submission path that
  forwards to Soroban does not exist in this directory, so there is no retry,
  backoff, or failover logic to document.
- **Failed submissions consume quota:** a submission admitted by the limiter
  is counted even if the later network call fails, because the limiter
  commits before any forward. The `docs/relayer-rate-limits.md` contract
  (no counter mutation on failure) applies only to the limiter's own failure
  paths.

Known gaps, in priority order:

1. Persist counters and replay keys so restarts do not reset protection.
2. Define the forwarding step, and decide whether a failed forward releases
   its admitted slot.
3. Add bounded retry with backoff for transient network errors.
4. Bound replay-key retention. `seen_keys` in `main.rs` has no TTL and grows
   for the life of the process.

## Monitoring

**Not implemented.** There is no Sentry (or other) integration in `relayer/`
and no `Cargo.toml` to add the dependency to. The backend's Sentry setup is
in `backend/docs/OBSERVABILITY.md`; it is not reused here.

Once a submission loop exists, the intended alert is:

- Emit an error event when a submission fails to relay after **N** attempts
  (N to be set by the operator; there is no retry loop yet, so N is currently
  meaningless).
- Alert on sustained `RateLimited` / `LimitExceeded` for one submitter, and on
  any spike in `Unauthorized`. These mirror the metrics in
  `docs/relayer-rate-limits.md`.
- Redact raw submission keys from logs. Log only a hash.

Alert rules are project configuration, not application code, so create them
in the Sentry dashboard once the events exist.

## Tests

`src/lib.rs` and `src/main.rs` each contain unit tests for the limiter
(success path, limit boundary, window rollover, unauthorized submitter,
replay, and failure non-commit).

There are **no tests for retry or failover**, because neither exists. Those
tests should be written with the retry and forwarding code.

These tests are not run by the root Cargo workspace (see Status).

## Operator checklist

- Set `RELAYER_OPERATOR` explicitly.
- Set `RELAYER_RATE_LIMIT` and `RELAYER_RATE_WINDOW_SECS` explicitly and
  confirm the values in use, since invalid values fall back silently.
- Do not treat replay protection as durable until counters and keys are
  persisted.
- Do not assume failed submissions are retried or queued.
