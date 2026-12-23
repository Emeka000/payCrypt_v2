# Wallet Contract

A Soroban smart-contract wallet supporting deposits, transfers, withdrawals, and
recovery/governance operations.

## Emergency Pause

The wallet supports an emergency pause that halts **asset-moving** operations
while leaving **recovery** and **governance** operations fully available.

### Scoped permissions

- Only the owner (set in `initialize`) may call `pause` or `unpause`.
- `pause` and `unpause` call `owner.require_auth()`, so a non-owner call fails
  at the Soroban authorization layer. It does not return `WalletError::Unauthorized`.
- `is_paused` is read-only and callable by anyone.

### Behavior while paused

| Operation                                   | While paused |
| ------------------------------------------- | ------------ |
| `withdraw`                                  | Blocked (`WalletError::Paused`) |
| `propose_router` / `commit_router`          | Allowed |
| `cancel_router_rotation`                    | Allowed |
| `propose_router_recovery` / `commit_router_recovery` | Allowed |
| `upgrade`                                   | Allowed |
| `extend_ttl`                                | Allowed |
| `owner`, `router`, `token`, `is_paused`, `pending_router`, `pending_recovery_router` | Allowed (read-only) |
| `pause` / `unpause`                         | Allowed (owner only) |

`withdraw` is the only asset-moving method, and it is the only method that
checks the pause flag.

### Error codes

| Code | Name     | Meaning |
| ---- | -------- | ------- |
| 14   | `Paused` | `withdraw` invoked while paused |

### Events

- `pause` emits a `paused` event with the owner address.
- `unpause` emits an `unpaused` event with the owner address.

Storage growth is bounded: the pause state is a single boolean flag, and each
invocation performs a constant amount of work.

## Storage TTL and Upgrades

All wallet state (owner, router, token, pending and recovery router slots, pause
flag) lives in instance storage, so it shares one TTL.

- `initialize`, the router proposal/commit functions, and `withdraw` renew the
  instance TTL when it drops below `INSTANCE_TTL_THRESHOLD` (120,960 ledgers),
  extending it to `INSTANCE_TTL_EXTEND_TO` (518,400 ledgers).
- `extend_ttl()` renews the same TTL on demand. It is permissionless, changes no
  wallet state, and fails with `WalletError::NotInitialized` before `initialize`.
- `upgrade(new_wasm_hash)` replaces the contract Wasm. Only the owner may call it
  (failed auth is a host authorization error). The new Wasm must already be
  uploaded. Storage keys are unchanged, so a pending router proposal, its
  `PendingRouterAt` timestamp, and any recovery slot survive the upgrade and can
  still be committed after the delay. The upgrade emits `upgraded` with the owner
  and new Wasm hash.

Every call does a constant amount of TTL work, and the upgrade adds no storage
entries.
