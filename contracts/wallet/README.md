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

## Supported-token policy

The wallet only moves tokens that are on its allowlist. The check runs in the one
function that calls token contracts, so every withdrawal path goes through it.

- The token passed to `initialize` is supported by default. This also covers
  wallets created before the allowlist existed: they need no migration.
- Every other token is unsupported until the owner calls
  `set_token_supported(token, true)`. `set_token_supported(token, false)` revokes
  it with immediate effect, and can also block the configured token.
- `is_token_supported(token)` returns the current policy for a token.
- `withdraw(to, amount)` moves the configured token.
  `withdraw_token(token, to, amount)` moves any supported token. Both need the
  router's authorization and are blocked while the wallet is paused.
- An unsupported token fails with `WalletError::UnsupportedToken` (15) before the
  token contract is called.

The allowlist governs withdrawals only. A contract cannot refuse an incoming
transfer, so an unsupported token can still be sent to the wallet. It stays there
until the owner allows it.

| Event | Data |
| ----- | ---- |
| `token_support_set` | `(token, supported)` |
| `token_withdrawn` | `(token, to, amount)`, from `withdraw_token` only |

Only differences from the default are stored, so storage grows with the number of
currently allowed extra tokens, and revoking a token frees its entry.

## Router rotation event

`router_rotated` is emitted each time the active router changes, by both
`commit_router` and `commit_router_recovery`. Proposals and cancellations do not
emit it. The data is a map:

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `schema_version` | `u32` | Payload version, currently `1` |
| `old_address` | `Address` | Router before the change |
| `new_address` | `Address` | Router after the change |
| `rotated_at` | `u64` | Ledger close time in Unix seconds |

Check `schema_version` before reading the other fields, and stop on a version you
do not know. The unversioned `router_committed` and `router_recovery_committed`
events are still emitted with the same payload as before. Consume either those or
`router_rotated`, not both, or each rotation is counted twice.

## Testing

```sh
cd contracts/wallet
cargo test
```

The token policy also has a test against a real local network. It is ignored by
default and needs Docker, the `stellar` CLI, and the wallet Wasm:

```sh
stellar container start local
stellar contract build
WALLET_WASM=<path printed by the build> \
  cargo test --test local_network_token_policy -- --ignored
```

It creates throwaway accounts in a temporary config directory, deploys two asset
contracts, and checks that only the allowlisted one can be withdrawn.
