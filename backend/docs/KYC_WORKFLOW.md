# KYC Workflow

This document describes the KYC (Know Your Customer) submission and review state machine implemented in
`controllers/kycController.js` and exposed through `routes/kycs.js`.

## States

Each `kyc` row has a `status` column. The user-facing account field `users.kyc_status` is derived from it.

| `kyc.status`   | Meaning                                                    | `users.kyc_status` |
|----------------|------------------------------------------------------------|--------------------|
| `pending`      | Submitted by the user, waiting for review (the "submitted" step) | `pending`   |
| `under_review` | An admin has started reviewing the documents              | `pending`          |
| `approved`     | Approved by an admin                                       | `verified`         |
| `rejected`     | Rejected by an admin, with a `rejection_reason`            | `rejected`         |
| `resubmitted`  | A new submission made by the user after a rejection        | `pending`          |

## State machine

```
pending ──review──▶ under_review ──approve──▶ approved
   │                     │
   │                     └──reject──▶ rejected ──new submission──▶ resubmitted
   └───────────────reject──────────▶ rejected                          │
                                                                       └── review / approve / reject
```

## Transitions

| Action                       | Actor            | From                                 | To             | Endpoint                          |
|------------------------------|------------------|--------------------------------------|----------------|-----------------------------------|
| Submit                       | User             | (no active record) or `rejected`     | `pending`, or `resubmitted` if the previous record was `rejected` | `POST /api/kycs` |
| Start review                 | Admin            | `pending`, `resubmitted`             | `under_review` | `POST /api/kycs/:id/review`       |
| Approve                      | Admin            | `pending`, `under_review`, `resubmitted` | `approved` | `POST /api/kycs/:id/approve`      |
| Reject (reason optional)     | Admin            | `pending`, `under_review`, `resubmitted` | `rejected` | `POST /api/kycs/:id/reject`       |

Rules enforced by the backend:

- A user may not submit while their latest record is `pending`, `under_review`, `resubmitted` or `approved`
  (`409 Conflict`). A new submission is only accepted after a `rejected` record.
- Approve, reject and review return `409 Conflict` when the record is not in a source state for that action.
  `approved` and `rejected` are terminal for review purposes.
- Every admin action sends the user a notification (`KYC approved` / `KYC rejected`). Starting review does not.
- Admin endpoints require the `admin` or `super_admin` role (`requireAdmin`).
- Admins may read any KYC record by ID (`GET /api/kycs/:id`). Owners may read only their own.

## Endpoints

- `POST /api/kycs` — submit (or resubmit) KYC documents.
- `GET /api/kycs` — current user's KYC records.
- `GET /api/kycs/status` — current user's latest status, `rejectionReason` and `updatedAt`.
- `GET /api/kycs/:id` — one record (owner or admin).
- `PUT /api/kycs/:id` — owner edits a record.
- `DELETE /api/kycs/:id` — owner deletes a record.
- `GET /api/kycs/admin/all` — admin review queue (paginated).
- `POST /api/kycs/:id/review` — admin starts review.
- `POST /api/kycs/:id/approve` — admin approves.
- `POST /api/kycs/:id/reject` — admin rejects with a `reason`.

## Frontend views

`src/components/KYC/KYCForm.tsx` renders a view per `users.kyc_status`:

- `verified` — "Identity Verified" badge.
- `pending` — "Verification in Progress" instructions (covers `pending`, `under_review`, `resubmitted`).
- `rejected` — rejection reason from `/kycs/status` and the form to resubmit.
- otherwise — the submission form.

`src/components/Admin/AdminKyc.tsx` lists the admin queue and calls approve or reject (a reason is required to reject).

## Known gaps

- `PUT /api/kycs/:id` lets the owner change documents on any record, including `approved` ones, without a new
  review. Restricting edits to `pending` and `rejected` records is the next step.
- `reject` accepts a missing `reason`, although the Swagger spec marks it as required.
- The `resubmitted` state is set on the new row; the previous `rejected` row is kept as history.
