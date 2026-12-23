# Security Configuration

This document describes the HTTP security header configuration and PII encryption
practices implemented in the Tagged backend (issues #458, #459, #460).

---

## HTTP Security Headers (Issue #458)

The backend uses the [`helmet`](https://helmetjs.github.io/) middleware configured
to OWASP recommendations for financial APIs. A custom middleware layer additionally
sets `Permissions-Policy`.

### Headers Configured

| Header | Value | Purpose |
|--------|-------|---------|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; upgrade-insecure-requests` | Restricts resource origins; prevents XSS and data injection |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains; preload` | Forces HTTPS for 2 years; eligible for HSTS preload list |
| `X-Frame-Options` | `DENY` | Prevents clickjacking |
| `X-Content-Type-Options` | `nosniff` | Prevents MIME-type sniffing |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limits referrer leakage |
| `Cross-Origin-Opener-Policy` | `same-origin` | Prevents cross-origin window attacks |
| `Cross-Origin-Resource-Policy` | `same-origin` | Blocks cross-origin reads of API responses |
| `Cross-Origin-Embedder-Policy` | `require-corp` | Requires CORP for sub-resources |
| `Permissions-Policy` | `geolocation=(), microphone=(), camera=(), payment=(), usb=()` | Restricts sensitive browser features |

### Targeting A+ on securityheaders.com

The above configuration is designed to achieve an **A+** rating when tested against
[securityheaders.com](https://securityheaders.com). To verify:

1. Deploy the backend behind HTTPS (HSTS is only evaluated over HTTPS).
2. Submit the API base URL to securityheaders.com.

---

## PII Encryption at Rest (Issue #459)

Sensitive personally identifiable information (PII) is encrypted with **AES-256-GCM**
at the application layer before it is written to the database.

### Encrypted Fields

| Table | Column |
|-------|--------|
| `users` | `phone_number` |
| `kyc` | `bvn`, `nin`, `phone_number`, `document_number`, `account_number` |
| `bank_accounts` | `account_number` |

### Implementation

- **Algorithm**: AES-256-GCM (authenticated encryption — confidentiality + integrity)
- **Key size**: 256 bits (32 bytes)
- **IV**: 12-byte random IV generated fresh for every encryption operation
- **Auth tag**: 16-byte GCM authentication tag validated on every decryption
- **Encoding**: `<iv_hex>:<authTag_hex>:<ciphertext_hex>` stored as a single string

### Key Management

The encryption key is read from the `ENCRYPTION_KEY` environment variable:

```bash
# Generate a secure key
openssl rand -hex 32
```

**Requirements:**
- Must be a 64-character hex string (32 bytes)
- Must **never** be committed to source control
- Should be stored in AWS Secrets Manager, HashiCorp Vault, or equivalent
- Key rotation requires a re-encryption migration

### Decryption

Decryption is transparent at the model layer (`backend/models/`). The `decrypt()`
helper in `backend/utils/encryption.js` is called automatically when reading PII
fields — consumers of the models receive plaintext values.

### Migration

The migration `20260730000001_encrypt_pii_fields.js` encrypts any existing plaintext
records in the database. It is safe to re-run (already-encrypted rows are detected
by `isEncrypted()` and skipped).

---

## NDPR / GDPR Compliance (Issue #460)

### Data Export — `POST /api/account/data-export`

Users can request a full JSON export of all their personal data:
- Profile information
- KYC records
- Bank account details (account number decrypted for the export)
- Transaction history
- Audit logs

The export is assembled synchronously and delivered as a one-time download link
via email (valid for 24 hours).

### Account Deletion — `DELETE /api/account`

Initiates a **soft deletion** with a 30-day grace period:

1. PII fields are **anonymised immediately** (email, tag, phone_number, KYC data)
2. Scheduled payments are cancelled; API keys are revoked
3. Account is flagged `pending_deletion` with a `scheduled_deletion_at` timestamp
4. Cancellation email is sent with a unique token link
5. After 30 days, account is eligible for permanent purge

Financial transaction records are **preserved** for regulatory and audit purposes.

### Cancellation — `POST /api/account/cancel-deletion?token=<token>`

Users can reverse a deletion request within the 30-day grace period using the
token included in the deletion confirmation email.

### Audit Trail

All data export requests, deletion initiations, and cancellations are logged
in the `audit_logs` table with `action` values:
- `data_export_requested`
- `account_deletion_initiated`
- `account_deletion_cancelled`

---

## PII Inventory, Log Redaction & Sentry Scrubbing (Issue #1134)

Retention periods are in [`DATA_RETENTION_POLICY.md`](./DATA_RETENTION_POLICY.md).

### Where PII can leave the database

| Data | Stored in | Where it could be emitted | Control |
|------|-----------|---------------------------|---------|
| Email | `users.email` | Request bodies/query, audit `details`, Sentry user, export notification log | Redacted by `utils/redactor.js` (`email`); Sentry user is id-only (`middleware/auth.js`); export log line no longer includes the address (`queues/export.js`) |
| Phone number | `users.phone_number`, `kyc.phone_number` | Request bodies, audit `details` | Encrypted at rest (#459); redacted in logs (`phone`) |
| BVN / NIN | `kyc.bvn`, `kyc.nin` | Request bodies, audit `details` | Encrypted at rest (#459); redacted (`bvn`; `nin` exact-key only, to avoid matching `running`) |
| Account number | `bank_accounts.account_number`, `kyc.account_number` | Request bodies, audit `details` | Encrypted at rest (#459); redacted (`account_number`, `accountnumber`) |
| Account name, document number | `bank_accounts.account_name`, `kyc.document_number` | Request bodies, audit `details` | Redacted in logs. **`account_name` is not encrypted at rest** (only `account_number` is in `PII_FIELDS`) |
| Full name, first/last name, DOB | `full_name` column (migrations) and KYC data | Request bodies, audit `details` | Redacted in logs (`full_name`, `first_name`, `last_name`, `date_of_birth`, `dob`) |
| Street address | `users.address` | Request bodies, audit `details` | Redacted (`address`). Also matches blockchain addresses such as `wallet_address`; see gaps |
| Tag (`@handle`) | `users.tag` | `listeners/lisk.js` logs `tag` on incoming transfers | **Accepted.** Pseudonymous user handle, not logged with email or name |
| IP address | Request logs, `ip_address` columns | `requestLogger`, pino `req` serializer | **Kept in request logs** for rate limiting, abuse and fraud investigation. Removed from Sentry context |
| Payment amount + user id | `transactions`, balance logs | e.g. `StellarStream` logs `Credited <amount> to user <userId>` | **Accepted.** No name or contact detail, but the amount is linkable to the user id |

### Redaction paths (all now use the same key list)

| Path | Module | Notes |
|------|--------|-------|
| Request logger (`REQUEST`/`RESPONSE`) | `middleware/requestLogger.js` | Body keys matched against the shared list. URL query strings are stripped (`cancel-deletion?token=` previously logged the token). Query object is redacted |
| Pino `req` serializer | `utils/logSerializer.js` | Same URL/query handling |
| Sentry | `observability/sentry.js` (`beforeSend`) | Scrubs request URL/headers/data/cookies, contexts, extras, and user; drops query strings and cookies; replaces email addresses in exception and message text |
| Audit log (`audit_logs.details`) | `middleware/audit.js` | Nested PII is now redacted. Previously only top-level secret keys were stripped |

Redaction is a substring match on the lowercased key. Extra keys can be added at
runtime with `LOG_REDACT_FIELDS`.

### Known gaps (not fixed in #1134)

- **The audit is not exhaustive.** The repo has ~850 `console.*` and `logger.*` calls. Only the paths above and the call sites flagged by a keyword search (`email`, `phone`, `name`, `address`, `amount`, `user`, `account`, `kyc`) were reviewed.
- `PaystackService` logs `error.response?.data`. Provider error bodies may echo recipient account details. Not reviewed.
- `name` is not in the list because a substring match would hit `username`, `chainName`, `tokenName` and similar. Plain `name` values can still reach logs through unrelated keys.
- `address` also redacts on-chain addresses (`wallet_address`, `receiving_address`) in logs and audit details. This makes on-chain debugging harder. Accepted trade-off; revisit with a narrower key list if it hurts.
- Sentry breadcrumbs are not scrubbed. Phone numbers in free text are not scrubbed (only email patterns are).
- Free-text messages are only scrubbed for email patterns.

---

## Compliance Posture: GDPR & NDPR (Issue #1134)

**Status: partial. This is an engineering assessment, not a legal opinion. Counsel has not reviewed it.**

| Requirement | Status | Evidence / gap |
|-------------|--------|----------------|
| Data minimisation in logs and error reporting | Improved in #1134 | Sections above |
| Encryption at rest for sensitive identifiers | Partial | Phone, BVN, NIN, account number, document number and KYC are encrypted (#459). `account_name` and `email` are not |
| Right of access / portability | Implemented | `POST /api/account/data-export` (#460) |
| Right to erasure | Partial | Soft deletion with 30-day grace (`DELETE /api/account`). **No hard-purge job was found in the repo**, so the documented "eligible for permanent purge" step is not automated |
| Retention limits | Partial | Audit logs 90 days (code). Other periods are not enforced in code. See `DATA_RETENTION_POLICY.md` |
| Lawful basis and retention for financial records | Open | Transaction records are kept for audit. The statutory period and lawful basis need counsel's confirmation |
| Processor agreements (Sentry, Paystack, Monnify, hosting, email) | Open | No DPA inventory in the repo |
| Breach notification (72 hours to the supervisory authority under GDPR Art. 33 and NDPA 2023) | Open | No runbook in the repo |
| Sub-processor and cross-border transfer disclosure | Open | Sentry region is set by the DSN and is not documented |
