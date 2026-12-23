# Rate Limit IP Whitelist

Requests from a whitelisted IP skip all rate limiting (`middleware/rateLimiter.js`).
Because this bypasses every limiter on every endpoint, each bypass is logged and audited, and changes to the list are restricted and audited.

## Sources

| Source | Where | Changed by | Survives restart |
|---|---|---|---|
| `env` | `IP_WHITELIST` env var (comma-separated) | Redeploy | Yes (it is the env) |
| `runtime` | Redis set `ratelimit:ip-whitelist:runtime` | Admin API | Yes (Redis), shared across instances |

An IP is bypassed if it appears in either source. Env entries cannot be removed at runtime (the API returns 409), so the static baseline is always visible in the config.

## Audit trail

- **Bypass:** each bypassed request writes an INFO log line (`[RateLimiter] Whitelisted IP bypassed rate limit`, with `ip`, `endpointName`, `source`, `endpoint`) and an `audit_logs` row with `action = rate_limit_whitelist_bypass`.
- **Changes:** adding or removing a runtime entry writes an `audit_logs` row with `action = ip_whitelist_added` or `ip_whitelist_removed`, attributed to the acting user.
- **Failure mode:** if Redis is unavailable, runtime entries are not honored (bypass denied). Env entries still work.

Volume note: every whitelisted request produces one audit row. Keep the list small, or move bypass auditing to sampling if the volume becomes a problem.

## Admin API

Mounted at `/admin/rate-limits/ip-whitelist`:

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/ip-whitelist` | admin, super_admin | List env and runtime entries |
| POST | `/ip-whitelist` | super_admin | Body `{ "ip": "..." }`; add a runtime entry |
| DELETE | `/ip-whitelist/:ip` | super_admin | Remove a runtime entry |

## Production review

The current production value of `IP_WHITELIST` is not in this repository (`backend/.env.example` does not define it). Each entry must be recorded below by an operator who can read the production environment.

| IP | Source | Owner | Rationale | Review date |
|---|---|---|---|---|
| _to be filled_ | env | _to be filled_ | _Why this IP must bypass rate limits. Remove it if the reason cannot be stated._ | _to be filled_ |

Entries without a rationale should be removed. Whitelisting is meant for trusted internal infrastructure (for example, monitoring or health checks), not for customers or partner integrations, which should use per-tier or per-key limits instead.
