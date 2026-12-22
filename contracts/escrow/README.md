# Escrow Contract

A Soroban contract that holds a creator's (buyer's) funds for a beneficiary
(seller) until they are released, refunded, or paid out by an arbiter. Each
contract instance holds one escrow.

## Lifecycle

```
create* ──▶ Created ──release─────────▶ Released
               ├─────cancel──────────▶ Cancelled
               ├─────refund_expired──▶ Expired
               └─────raise_dispute───▶ Disputed ──resolve_dispute──▶ Resolved
                                                          (Released | Refunded)
```

`Created` is the funded state: creating an escrow transfers the funds in the same
call. `Released`, `Cancelled`, `Expired` and `Resolved` are terminal.

## Entry points

| Entry point | Who may call | When |
| --- | --- | --- |
| `create`, `create_with_metadata` | creator | once per instance; the escrow cannot be disputed |
| `create_with_arbiter` | creator | once per instance; enables disputes |
| `deposit(asset, amount)` | creator | `Created` |
| `release(asset)` | creator | `Created` |
| `cancel()` | creator | `Created` |
| `extend_deadline(actor, extension)` | creator | `Created`, at most `MAX_EXTENSIONS` times |
| `refund_expired()` | anyone | `Created`, at or after the deadline |
| `raise_dispute(caller)` | creator or beneficiary | `Created`, before the deadline |
| `resolve_dispute(caller, resolution)` | arbiter | `Disputed` |
| `get()`, `get_dispute()` | anyone | read-only |

`deadline` is a ledger sequence number. At exactly the deadline, disputes are
closed and `refund_expired` is available.

`deposit` and `release` take the asset address and fail with `AssetMismatch` if it
is not the asset bound at creation. Metadata is limited to `MAX_METADATA_LEN`
bytes of printable ASCII (`0x20`–`0x7E`).

## Disputes

- The arbiter is set at creation, under the creator's signature, and cannot be the
  creator or the beneficiary. Beneficiaries should check `get().arbiter` before
  delivering.
- A dispute blocks `release`, `cancel`, `extend_deadline` and `refund_expired`.
- `resolve_dispute` pays the full balance to the beneficiary (`Released`) or the
  creator (`Refunded`), once.
- There is no arbitration timeout. If the arbiter never acts, the funds stay
  locked.

## Events

Each transition emits one typed event, defined in [`src/events.rs`](src/events.rs).
The first topic is the event name.

| Event | Other topics | Data |
| --- | --- | --- |
| `escrow_created` | `creator`, `beneficiary` | `asset`, `amount`, `deadline`, `arbiter` |
| `escrow_released` | `beneficiary` | `amount` |
| `escrow_refunded` | `creator` | `amount`, `reason` (`expired` or `cancelled`) |
| `escrow_disputed` | `raised_by`, `arbiter` | `amount` |
| `escrow_resolved` | `arbiter`, `recipient` | `amount`, `resolution` |

## Errors

See [`ERROR_CODES.md`](../ERROR_CODES.md).

## Automatic refunds

`backend/workers/escrowRefund.js` periodically calls `refund_expired` on expired
escrows. Its keeper account only pays fees and has no authority over the funds.

## Tests

```sh
cargo test --manifest-path contracts/escrow/Cargo.toml
```
