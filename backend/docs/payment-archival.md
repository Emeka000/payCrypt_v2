# Payment Archival

Finished payments older than a configurable age are moved to cold storage once a
day. A summary row stays in `transactions`, so archived payments still appear in
transaction history, search, exports, and analytics.

## Policy

| | |
| --- | --- |
| **What** | Rows in `transactions` with status `completed`, `failed`, or `cancelled` |
| **When** | `created_at` is more than `PAYMENT_ARCHIVE_AFTER_DAYS` days ago |
| **Never** | Payments in any other status, such as `pending`, whatever their age |
| **Schedule** | Daily at 03:00 (server time) through the `payment-archival` BullMQ queue |
| **Retention** | Archives are kept as long as the transaction exists |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAYMENT_ARCHIVE_ENABLED` | `true` | `false` stops this process from scheduling the job |
| `PAYMENT_ARCHIVE_AFTER_DAYS` | `90` | Age threshold in days, at least 1 |
| `PAYMENT_ARCHIVE_BATCH_SIZE` | `500` | Rows per database transaction |

An invalid number stops the server at startup. The job needs Redis; without it,
nothing is archived.

`PAYMENT_ARCHIVE_ENABLED=false` does not remove a schedule that is already stored
in Redis. To stop an existing one, also remove the repeatable job from the
`payment-archival` queue.

## Schema

`transaction_archives`, one row per archived payment:

| Column | Type | Meaning |
| --- | --- | --- |
| `transaction_id` | integer, primary key | References `transactions.id`, `ON DELETE CASCADE` |
| `payload` | jsonb | The full row as it was when archived, except the derived `search_vector` |
| `archived_at` | timestamp | When it was archived |

On the summary row, `extra` and `metadata` are set to `NULL` and `archived_at` is
set. Everything else stays: amounts, status, type, addresses, hash, reference,
description, notes, and search data. The row is never deleted, because disputes,
tags, and scheduled payments reference it with `ON DELETE CASCADE`.

## What API clients see

- **Lists** (history, search, by tag) return archived payments in the same order
  and with the same filters. `archived_at` is set, and `extra` and `metadata` are
  `null`.
- **A single transaction** (`GET /api/transactions/:id`, receipts) is read back
  from cold storage and is complete.
- Notes can still be edited. The summary row holds the current value; the archived
  payload keeps the value from the time of archival.

## Operations

The job logs `Payment archival: archived N payments created before <cutoff>`. A
failed run is retried three times. Each batch commits on its own, so the next run
continues where a failed one stopped, and concurrent runs skip each other's rows.

The first run after deployment handles the whole backlog. On a large table, start
with a high `PAYMENT_ARCHIVE_AFTER_DAYS` and lower it over several days. PostgreSQL
reuses the freed space after autovacuum, but the table file does not shrink
without `VACUUM FULL` or `pg_repack`.

Check progress:

```sql
SELECT count(*) FILTER (WHERE archived_at IS NOT NULL) AS archived,
       count(*) FILTER (WHERE archived_at IS NULL)     AS hot
FROM transactions;
```

Restore one payment:

```sql
BEGIN;
UPDATE transactions AS t
SET extra = COALESCE(t.extra, a.payload->>'extra'),
    metadata = COALESCE(t.metadata, NULLIF(a.payload->'metadata', 'null'::jsonb)),
    archived_at = NULL
FROM transaction_archives AS a
WHERE a.transaction_id = t.id AND t.id = :id;
DELETE FROM transaction_archives WHERE transaction_id = :id;
COMMIT;
```

The next run archives it again unless the job is disabled or the threshold is
raised.

Rolling back migration `20261222000000_create_transaction_archives` restores every
archived payment before dropping the table. Stop the job and roll back the
application code first.
