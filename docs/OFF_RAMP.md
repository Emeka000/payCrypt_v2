# Off-Ramp (Crypto → NGN Bank Withdrawal)

The off-ramp converts a user's crypto balance into a Nigerian bank transfer.
Code lives in `backend/services/OffRampService.js`, with the HTTP surface in
`backend/controllers/withdrawalController.js` and `backend/routes/withdrawals.js`.

## Supported providers

| Order | Provider | Role | Client | Webhook |
|-------|----------|------|--------|---------|
| 1 | Paystack | Primary: transfer recipient + transfer | `backend/services/PaystackService.js` | `POST /api/withdrawals/webhooks/paystack` |
| 2 | Monnify | Fallback, used only when the Paystack attempt throws | `backend/services/MonnifyService.js` | `POST /api/withdrawals/webhooks/monnify` |

Each withdrawal starts with `provider = 'paystack'`. If any Paystack step fails
(recipient creation, transfer, or the Paystack breaker is open), the service
retries once through Monnify and records `provider = 'monnify'`.

### Configuration

| Variable | Used by | Notes |
|----------|---------|-------|
| `PAYSTACK_SECRET_KEY` | Paystack API calls, webhook HMAC-SHA512 | Required |
| `MONNIFY_API_KEY`, `MONNIFY_SECRET_KEY` | Monnify auth | Required for fallback |
| `MONNIFY_CONTRACT_CODE` | Monnify | Required for fallback |
| `MONNIFY_SOURCE_ACCOUNT` | Monnify disbursement source | Required for fallback |
| `NODE_ENV` | Monnify base URL | `production` uses `api.monnify.com`; anything else uses the sandbox |
| `EXCHANGE_RATE_API_KEY` | NGN rate lookup | If `NGN` is missing from rates, the service falls back to `1600` |
| `CB_FAILURE_THRESHOLD` | Circuit breakers | Default `5` |
| `CB_RESET_TIMEOUT` | Circuit breakers | Default `60000` ms |

## Fees and amounts

- `amount_fiat = amount_crypto × token.price (USD) × NGN rate`
- `fee = max(1% of amount_fiat, 50 NGN)`
- `amount_fiat` stored on the withdrawal is the net amount after the fee.
- A withdrawal whose net amount is ≤ 0 is rejected before any balance is debited.

## Endpoints

All endpoints return a `status` envelope: `"success"` with a `data` field, or `"error"` with a `message` field.

| Method | Path | Auth | Success | Errors |
|--------|------|------|---------|--------|
| POST | `/api/withdrawals/initiate` | Bearer | `201` `{ status, message, data: withdrawal }` | `400` client error, `500` generic |
| GET | `/api/withdrawals/my?limit&offset` | Bearer | `200` `{ status, data: [withdrawal] }` | `500` |
| GET | `/api/withdrawals/:id` | Bearer | `200` `{ status, data: withdrawal }` | `404` not found or not owned, `500` |
| POST | `/api/withdrawals/webhooks/paystack` | Paystack HMAC | `200` | `401` bad signature, `500` |
| POST | `/api/withdrawals/webhooks/monnify` | Monnify HMAC | `200` | `400` bad signature, `500` |

Request body for `/initiate`: `{ tokenId: int, bankAccountId: int, amountCrypto: number > 0 }`.

### Client errors (`400`)

These come from the service with `statusCode = 400`, and their messages are safe to show:

- `Invalid bank account` (not found or owned by another user)
- `Invalid token`
- `Insufficient balance`
- `Withdrawal amount too small to cover fees`
- Joi validation messages

Any other error returns `500` with `"Internal server error"`. The real cause is logged.

## Lifecycle

```
pending ──► processing ──► completed          (provider webhook success)
                     └──► failed ──► reversed (crypto balance refunded)
```

- `initiateWithdrawal` creates the `pending` record and debits the crypto balance in one transaction.
- The provider transfer runs in the background after commit. The request does not wait for it.
- A provider failure runs `_handleTransferFailure`, which marks the withdrawal `failed`, refunds the
  crypto balance, sets `reversed`, and publishes a notification on `notifications:withdrawals`.
- Refunds are idempotent: `failed`/`reversed` withdrawals are skipped.
- Webhooks finalize state. Success events set `completed`. Failure events call the same refund path.
  - Paystack: `transfer.success` → completed; `transfer.failed`, `transfer.reversed` → refund
  - Monnify: `DISBURSEMENT_SUCCESSFUL`, `SUCCESSFUL` → completed; `DISBURSEMENT_FAILED`, `DISBURSEMENT_REVERSED`, `FAILED` → refund

## Provider error handling

- Each provider call runs inside its own circuit breaker (`paystack`, `monnify`) via `CircuitBreakerService`.
- The off-ramp dispatch as a whole runs inside an `offRamp` breaker (`backend/config/circuitBreaker.js`, 30 s timeout).
  While it is open, transfers fail fast and the crypto balance is refunded immediately.
- Breaker rejections (`Breaker is open`) and provider errors both count as failed attempts.
- Provider error messages are stored on the withdrawal as `status_message` and shown to the user.

Breaker state is visible via the admin circuit breaker stats endpoint under `/api/circuit-breaker` (see `backend/routes/circuitBreaker.js`).
Manual reset is `POST /api/circuit-breaker/reset/:serviceKey` (admin only, rate-limited, audit-logged). Use key `offRamp`, `paystack`, or `monnify`.

## Monitoring and alerts

`OffRampService` tracks each transfer attempt in a 5-minute sliding window.
When the failure rate is above **5%** and at least **20** attempts are in the window, it:

- logs an error with the failure count and total, and
- sends a Sentry message (`level: error`, tags `component=off-ramp`, `alert=failure-rate`).

It alerts at most once per 5-minute window per process.

Limitations:
- The window is in-process memory. With several API instances, each one alerts on its own sample.
  For a global rate, use a Sentry metric alert on the same event, or move the counters to Redis.
- The 20-attempt minimum is deliberate. Without it, one failure out of one attempt reads as 100%.

Recommended Sentry alert rule: event message contains `Off-ramp failure rate`, `component:off-ramp`, page on any occurrence.

## Operational checks

- Stuck `processing` withdrawals: check the provider dashboard using `provider_reference`, then the webhook logs.
- Breaker open: check `paystack`/`monnify` breaker state first, then `offRamp`.
- Provider webhook signature failures are reported to Sentry as warnings. A spike usually means a key rotation mismatch.
