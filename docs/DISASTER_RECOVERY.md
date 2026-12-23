# Disaster Recovery Plan

This plan covers recovery of the whole platform when a production environment
is lost or unusable: the PostgreSQL database, the API/workers, Redis, and the
Stellar indexer. It builds on, and does not replace:

- [`RESTORE_RUNBOOK.md`](./RESTORE_RUNBOOK.md): restoring a database dump
  (backup location, decryption, verification, `pg_restore`).
- [`indexer-backfill.md`](./indexer-backfill.md): replaying Soroban events over
  a bounded ledger range.
- [`indexer-checkpoint-recovery.md`](./indexer-checkpoint-recovery.md): how the
  indexer resumes from its checkpoint after a crash.

Anything marked **(decision)** is a target or owner choice that the platform
owner must confirm. Anything marked **(not in repo)** describes infrastructure
that this repository does not define, so the named procedure must be filled in
for the actual hosting setup.

## 1. Recovery objectives

| Objective | Target | Basis |
| --- | --- | --- |
| **RPO** (max data loss) | **24 hours** for the database, matching the daily backup schedule (`BACKUP_SCHEDULE_CRON=0 2 * * *`). | **(decision)** Tighten to minutes only if continuous WAL archiving or a streaming replica is provisioned (see §4). |
| **RTO** (max time to service) | **4 hours** to a read-write API on restored data. | **(decision)** Assumes a verified backup exists and infrastructure can be re-provisioned from code. |
| **Indexer lag** | Caught up to chain head within **2 hours** of DB restore. | **(decision)** Depends on the backfill range size (§7). |
| **Redis** | Service restored with an empty cache; no RPO. | Redis is not a system of record (§6). |

Data written between the last verified backup and the incident is lost.
Record that window in the incident report (see §9).

## 2. Severity and declaration

Declare a disaster when any of the following is true and cannot be fixed in
place within 30 minutes:

- The primary database is unreachable, corrupted, or deleted.
- The primary region or hosting account is unavailable.
- Data integrity is suspect (e.g. unauthorised writes, a bad migration).

The incident commander is **(decision: name the on-call owner)**. They decide
whether to fail over (§4 and §5) or restore in place (`RESTORE_RUNBOOK.md` §5).

Two consecutive `database-backup` job failures are already an incident
(see `RESTORE_RUNBOOK.md`, Notes). Treat a failed backup as an early warning,
not as a DR event by itself.

## 3. Pre-requisites (must exist before an incident)

- [ ] Backups are produced daily and copied to S3 (`BACKUP_S3_BUCKET`,
      `BACKUP_S3_PREFIX`), with `BACKUP_ENCRYPTION_KEY` stored in a secret
      manager and not on the host.
- [ ] `BACKUP_ENCRYPTION_KEY` has a second, offline copy held by two named
      people. Without it, the encrypted backups cannot be decrypted.
- [ ] Production secrets (`DB_*`, `REDIS_URL`, JWT/API secrets, `AWS_*`,
      Stellar keys) are recoverable from the secret manager without relying on
      the failed environment.
- [ ] Infrastructure is reproducible from the repo: `docker-compose.yml`,
      `backend/DOCKER_DEPLOYMENT.md`, and `docs/DEPLOYMENT_CHECKLIST.md`.
- [ ] The DR contact list and escalation path are current **(decision: owner)**.
- [ ] The staging DR drill in §10 has been run and its result recorded.

## 4. Database replica promotion

**(not in repo)**: the repository does not configure a read replica, standby,
or failover cluster. The steps below assume a PostgreSQL standby exists. If
none exists, skip to §5 (restore from backup).

Prerequisites for this path: a streaming standby in a second availability zone
or region, with replication lag monitored and alerted.

1. **Confirm the primary is actually lost.** Check from two networks, and
   confirm the API cannot reach it. Do not promote while the primary may still
   accept writes (split-brain).
2. **Stop writes to the failed primary** where possible: scale backend and
   worker instances to zero, or enable maintenance mode.
3. **Check standby lag** and record the last replayed LSN/timestamp. That
   timestamp is the effective RPO for this incident.
   ```bash
   psql -h "$STANDBY_HOST" -U "$DB_USER" -d "$DB_NAME" \
     -c "SELECT now() - pg_last_xact_replay_timestamp() AS replay_lag;"
   ```
4. **Promote the standby** using the hosting provider's promote command
   **(not in repo)**. On self-managed PostgreSQL:
   ```bash
   pg_ctl promote -D "$PGDATA"
   # or, from SQL on PostgreSQL 12+:
   psql -h "$STANDBY_HOST" -U "$DB_USER" -d postgres -c "SELECT pg_promote();"
   ```
5. **Verify the promoted node** is read-write:
   ```bash
   psql -h "$STANDBY_HOST" -U "$DB_USER" -d "$DB_NAME" \
     -c "SELECT pg_is_in_recovery();"   # must return f
   ```
6. **Point the application at the new primary.** Update `DB_HOST` (and
   `DB_PORT` if changed) in the secret manager, then do the DNS step in §8.
7. **Run pending migrations** if the promoted node is behind the current
   schema: `npm run migrate` (from `backend/`).
8. **Resume writes** by bringing backend and worker instances back up.
9. **Rebuild the Redis cache** (§6) and **backfill the indexer** (§7).
10. **Rebuild a standby** from the new primary so the platform has redundancy
    again. Until then, run without failover protection.

Never run `pg_ctl promote` on the old primary once it has come back. Fence it
first (stop or isolate it) and rebuild it as a standby of the new primary.

## 5. Full environment loss: rebuild from backup

Use this path when no standby exists or the standby is also unusable.

1. **Declare the incident** (§2) and freeze deploys.
2. **Provision a new environment** with the same topology:
   - PostgreSQL instance and networking.
   - Redis instance.
   - Backend API and worker processes, deployed from the last known-good
     commit on `master` (`docs/DEPLOYMENT_CHECKLIST.md`). Keep the API in
     maintenance mode.
   - Secrets loaded from the secret manager (§3), not from the failed host.
3. **Locate the newest verified backup** in S3 (`RESTORE_RUNBOOK.md` §1). Check
   the `.meta.json` sidecar for the timestamp. Record it as the restore point.
4. **Decrypt and verify** the dump (`RESTORE_RUNBOOK.md` §2 and §3). Do not
   proceed past a failed `pg_restore --list`. Fall back to the previous day's
   backup if the newest one is corrupt.
5. **Restore into a fresh database** and check row counts. Restoring into an
   empty database avoids the `--clean` path, which is destructive on a
   partially working environment (`RESTORE_RUNBOOK.md` §4).
   ```bash
   createdb -h "$DB_HOST" -U "$DB_USER" "$DB_NAME"
   pg_restore --host="$DB_HOST" --port="$DB_PORT" --username="$DB_USER" \
     --dbname="$DB_NAME" --no-owner --no-privileges ./restore.dump
   ```
6. **Run pending migrations** (`npm run migrate`) if the backup predates the
   current schema.
7. **Start workers and API**, with the API still in maintenance mode.
8. **Smoke test** against the restored data: a balance read, a transaction
   read, and an authenticated admin request. Check the Sentry and worker logs
   for errors.
9. **Repoint DNS** (§8), then lift maintenance mode.
10. **Rebuild the Redis cache** (§6) and **backfill the indexer** (§7).

## 6. Rebuilding Redis from the database

Redis is not a system of record. Losing it is an availability problem, not a
data-loss event. Redis holds the following:

- Idempotency keys (`IDEMPOTENCY_PREFIX`, default `idem:v1:`), used by
  `backend/middleware/idempotency.js`.
- Distributed locks (`backend/utils/distributedLock.js`).
- Rate-limit counters (`backend/middleware/rateLimiter.js`,
  `userRateLimit.js`, `apiKeyRateLimit.js`).
- Read caches for balance and transaction queries
  (`backend/controllers/balanceController.js`,
  `backend/controllers/publicController.js`).
- BullMQ queues and job state (`backend/bullboard.js`).

Rebuild procedure:

1. **Start a fresh Redis** and set `REDIS_URL` to the new instance. Confirm
   with `redis-cli -u "$REDIS_URL" ping`.
2. **Start the API with the cache empty.** Caches are repopulated on read
   (cache-aside). No bulk warm-up is required. Watch database load during the
   first hour; if it spikes, warm the hottest accounts or keep the rate limits
   tight until caches fill.
3. **Accept lost ephemeral state.** Idempotency keys and rate-limit counters
   reset. Briefly, a client retry could be processed twice. Confirm that the
   money-moving endpoints are protected by database-level uniqueness, not only
   by the Redis idempotency key. **(verify before relying on this)**
4. **Re-enqueue DB-driven work.** Jobs that must not be lost are derived from
   database state, not from the queue. Check the following after restart:
   - Scheduled payments that were claimed but not completed
     (`claim_expires_at` columns, see the scheduler migration) are reclaimed
     automatically after their claim expires.
   - Reconciliation and backup jobs run again on their cron schedules.
   - Pending Stellar/indexer work resumes from its database checkpoint (§7).
5. **Clear stale locks** only if a worker is confirmed dead. Locks expire by
   TTL, so manual deletion is rarely needed.
6. **Verify**: check cache hit rate and error rate on the balance endpoints,
   and confirm BullMQ queues show no stuck `active` jobs.

Do not restore a Redis RDB/AOF snapshot over a live cluster unless the queue
state itself must be preserved. A stale snapshot can replay old locks and
idempotency keys.

## 7. Stellar indexer recovery and backfill

The indexer state lives in the database. Its checkpoint is the cursor for
resuming after a crash, and the DB restore sets that cursor to the restore
point.

1. **Find the checkpoint** restored from the database. The latest committed
   ledger is the resume point. Do not reset it to zero.
2. **Confirm the resume point is not ahead of the restored data.** If the
   checkpoint is later than the restore point, the indexer must re-process the
   gap. Otherwise events will be missing.
3. **Backfill the gap** using bounded ranges, oldest first, as described in
   [`indexer-backfill.md`](./indexer-backfill.md) §7 (Migration). The range is
   inclusive, `[start_ledger, end_ledger]`, and must not exceed
   `BackfillConfig::MAX_SPAN` (1,000,000 ledgers).
   - Set `start_ledger` to the ledger after the restore point, and
     `end_ledger` to the current chain head, split into multiple runs if needed.
4. **Rely on idempotency.** Re-running a range is safe. Upserts are keyed by
   `(contract_id, ledger, event_index)`, and `run_id` is derived from the
   range, so re-running the same command resumes the same run
   (`indexer-backfill.md` §3).
5. **Monitor** `backfill_lag_ledgers` (should trend to zero),
   `backfill_failures_total` (should stay flat), and
   `backfill_checkpoint_ledger` (should reach `end_ledger` for each run). See
   `indexer-backfill.md` §6.
6. **Cross-check** `backfill_events_indexed_total` against the source event
   count for the same range, before declaring the indexer recovered.
7. **Abandoning a run** follows `indexer-backfill.md` §7 (Rollback): stop the
   process and delete its checkpoint row. Do not delete indexed records unless
   the range itself must be reverted.

## 8. DNS failover

**(not in repo)**: DNS and load-balancer configuration live outside this
repository.

1. Confirm the new environment passes the smoke test in §5.8 before changing
   DNS.
2. Lower the TTL on the API record **in advance** (for example to 60 seconds).
   Changing TTL during an incident does not help, because resolvers still
   cache the old value.
3. Point the API hostname at the new load balancer or ingress.
4. Keep the old environment running, if it still exists, until traffic has
   fully moved. Do not destroy it until the incident is closed.
5. Verify from outside the network that the hostname resolves to the new
   target and that `GET /api/health/ready` returns healthy.
6. Confirm webhook and callback URLs are still valid for the new endpoint.
   Third-party services may hold the old address.

## 9. Cross-region recovery

**(not in repo)**: the repository defines a single environment. Cross-region
recovery requires the following, none of which is configured here:

- Backups replicated to a second region. S3 cross-region replication on
  `BACKUP_S3_BUCKET` is the minimum **(decision)**.
- Infrastructure defined as code for the second region.
- A pre-provisioned or on-demand environment in that region, plus the DNS
  change in §8.

Until these exist, a regional outage is handled as a full loss of the primary
region, and recovery time will exceed the RTO in §1.

After any failover, record the restore point, data-loss window, and time to
service in the incident report. Do this even when the incident is closed.

## 10. Staging DR drill

This plan is not considered valid until it has been executed end to end in
staging. The drill must:

1. Restore the most recent staging backup into a fresh staging database
   (`RESTORE_RUNBOOK.md` §§2–4).
2. Rebuild staging Redis from empty and confirm the API serves reads.
3. Run the indexer backfill for a bounded range that follows the restore point
   (§7).
4. Measure the elapsed time from declaration to a passing smoke test. Compare
   it to the RTO in §1.
5. Record the date, operator, RPO achieved, RTO achieved, and any step that
   failed or was unclear, in the table below.

| Date | Operator | Restore point | Time to service | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| _not yet run_ | | | | | |

Re-run the drill after any change to `backend/scripts/backup.js`, the
backup worker, the dump or restore toolchain, or the indexer checkpoint
schema.

## 11. Post-incident

1. Record the restore point, data-loss window (RPO achieved), and time to
   service (RTO achieved) in the incident report.
2. Notify affected users and partners if any transactions fell inside the
   data-loss window. Reconcile against the Stellar ledger, which is the source
   of truth for on-chain transfers.
3. Check whether `BACKUP_ENCRYPTION_KEY`, the secrets, or backup credentials
   were exposed, and rotate them if so.
4. Fix the root cause, then re-run the staging drill (§10) before closing the
   incident.
