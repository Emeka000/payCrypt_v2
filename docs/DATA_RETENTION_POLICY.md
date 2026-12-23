# Data Retention Policy

Issue #1134. Companion to [`SECURITY.md`](./SECURITY.md), which holds the PII inventory and the GDPR/NDPR posture.

**Status legend**
- **Enforced**: a job or constraint in the repo deletes the data.
- **Proposed**: no enforcement in the repo. The period is a proposal for sign-off, not a fact about the running system.
- **Gap**: the policy says the data is removed, but nothing in the repo does it.

---

## 1. Retention schedule

| Data | Location | Period | Status | Enforcement / reference |
|------|----------|--------|--------|-------------------------|
| Audit log entries (`audit_logs`, incl. `details`) | DB | 90 days (default; set by `AUDIT_LOG_RETENTION_DAYS`) | Enforced. Scheduled by `server.js` | `services/HousekeepingService.js` → `AuditLog.deleteOlderThan`; `workers/auditCleanup.js` |
| Data export archives (`data_exports.payload`) | DB | 24 hours from creation | Partial. Row is deleted on download (`accountController`). **No job was found that deletes expired rows** | `data_exports.expires_at` (migration `20260730000002_ndpr_compliance.js`); period per `SECURITY.md` |
| Export files (object storage) | Storage | Until expiry | Enforced. Scheduled by `server.js` | `ExportService.cleanupExpiredExports` via `HousekeepingService.runExportCleanup` |
| Refresh tokens | DB | Until token expiry, then deleted | **Gap.** `deleteExpiredTokens` exists but has no caller outside tests | `models/RefreshToken.js` → `deleteExpiredTokens` |
| Soft-deleted account (PII anonymised at request) | DB | 30 days grace, then permanent purge | **Gap.** Anonymisation is implemented. No purge job was found | `accountController` sets `scheduled_deletion_at`; no code reads it to delete rows |
| KYC records (BVN, NIN, documents) | DB | Not defined in code | **Proposed:** the statutory minimum for identity records under the applicable AML/KYC rules. Counsel to confirm | Encrypted at rest (#459) |
| Financial transaction records | DB | Not defined in code. Kept after account deletion | **Proposed:** the statutory minimum for financial records. Counsel to confirm the period | `SECURITY.md`, account deletion section |
| Application logs (pino stdout, request logs) | Log platform | Not set in repo | **Proposed: 30 days.** PII is redacted before logging (see `SECURITY.md`) | Set in the log platform, not in code |
| Sentry events | Sentry | Set by the Sentry plan / project settings | **Proposed: 30 days.** Scrubbed in `beforeSend` (`observability/sentry.js`) | Set in Sentry project settings |
| IP addresses in request logs | Log platform | Same as application logs | **Proposed: 30 days.** Kept for rate limiting, abuse and fraud investigation | Redaction is not applied to IP |
| Database backups | Backup storage | Not set in repo | **Gap.** Backups hold PII and need a retention period that matches the rules above. Erased records persist in backups until they expire | `scripts/backup.js`, `workers/backup.js` |

---

## 2. Rules

1. **Logs must not contain raw PII.** Redaction is done in `utils/redactor.js` (`DEFAULT_REDACT_FIELDS`, `DEFAULT_REDACT_EXACT_KEYS`). Any new log field that carries PII must be added to that list, or the log call must be changed.
2. **Error reports must not contain raw PII.** Sentry events go through `scrubSentryEvent`. Do not call `Sentry.setUser` with email or username.
3. **Financial records are kept** after account deletion. Anonymise the identity fields and keep the amounts, dates and references.
4. **Deletion is a two-step process.** Anonymise at the request, then purge after the grace period. The purge step is required and is currently a gap (see table).
5. **Exports are short-lived.** Export archives expire within 24 hours and are not kept past that.

---

## 3. Open items (owner: engineering + counsel)

- [ ] Build and schedule a hard-purge job for accounts whose `scheduled_deletion_at` has passed.
- [ ] Confirm the statutory retention periods for KYC and transaction records.
- [ ] Set the log-platform and Sentry retention to the proposed periods above.
- [ ] Define backup retention and the process for erasing records from backups.
- [ ] Schedule a job for expired `data_exports` rows and for `RefreshToken.deleteExpiredTokens`.
- [ ] Encrypt `account_name` at rest, or record why it stays in plaintext.

---

## 4. Review

Review this policy every six months and after any change to the PII inventory in `SECURITY.md`.
