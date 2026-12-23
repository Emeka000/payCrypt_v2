#![no_std]

//! # Escrow Contract
//!
//! A Soroban escrow contract that holds funds between a creator (depositor) and a
//! beneficiary until the escrow is released, cancelled, or expired.
//!
//! ## State machine
//!
//! ```text
//!   (none) --create--> Created --release--> Released (terminal)
//!                           |
//!                       cancel|--- expire (after deadline)
//!                           |         |
//!                        Cancelled  Expired
//!                            (terminal)  (terminal)
//! ```
//!
//! - **Created**  — funds held in contract, waiting for release.
//! - **Released** — funds paid out to beneficiary. Terminal.
//! - **Cancelled**— funds returned to creator. Terminal.
//! - **Expired**  — deadline passed; funds returned to creator. Terminal.
//!
//! ## Funding
//!
//! `fund` pulls `amount` from the funder into the contract and records the
//! cumulative `funded` amount on the escrow. Funding is rejected when the
//! escrow is not in `Created`, when `amount` is zero or negative
//! ([`EscrowError::InvalidAmount`]), or when the cumulative funded amount would
//! exceed the escrow's `amount` ([`EscrowError::Overfunded`]). Replayed or
//! repeated funding that would push the total past `amount` is therefore
//! rejected, and the escrow transitions to `Funded` only once the full
//! `amount` has been received. No state is mutated on a rejected funding call.
//!
//! ## Partial release
//!
//! [`EscrowContract::release`] accepts an explicit `amount` and supports
//! partial releases. Each successful release transfers `amount` to the
//! beneficiary and decrements the escrow's remaining balance. The escrow only
//! transitions to `Released` once the remaining balance reaches zero; until
//! then it stays `Funded` and further releases are permitted. Release amounts
//! that are zero or negative fail with [`Error::InvalidAmount`], and amounts
//! greater than the remaining balance fail with [`Error::AmountExceedsRemaining`].
//! No state is mutated on a rejected release.
//!
//! ## Token transfers
//!
//! Funds are moved with the Soroban token interface (`token::Client`).
//! `fund` pulls `amount` from the funder into the contract, and `release`,
//! `cancel`, `expire`, and `resolve_dispute` push funds out of the contract.
//! Every transfer is checked for its boolean return value: a `false` return
//! (or a token panic) is treated as an atomic failure and the escrow state is
//! left unchanged. Transfers are performed before any storage write so a
//! failed transfer never leaves partially-updated state.
//!
//! ## Disputes
//!
//! A funded escrow may be moved into a `Disputed` state by the creator or the
//! beneficiary. While disputed, `release`, `cancel`, and `expire` are blocked.
//! The dispute is resolved by the designated arbiter (or, when no arbiter is
//! set, by the creator) via [`EscrowContract::resolve_dispute`], which either
//! releases the remaining balance to the beneficiary or refunds it to the
//! creator. Dispute records are stored under a versioned key so future schema
//! changes remain upgrade-compatible.
//!
//! ## Roles and authorization
//!
//! Three roles participate in an escrow:
//!
//! * **Depositor** — the `creator` that funds the escrow and may cancel,
//!   extend the deadline, or open a dispute.
//! * **Beneficiary** — the recipient of released funds; may open a dispute.
//! * **Arbiter** — the optional designated resolver of a dispute; when no
//!   arbiter is set the depositor resolves.
//!
//! Every mutating entry point enforces its role with `Address::require_auth`:
//!
//! * `create` - requires `creator` (depositor) auth.
//! * `cancel` - requires `creator` (depositor) auth; only valid in `Created`.
//! * `fund` - requires `funder` auth.
//! * `release` - requires `creator` (depositor) auth; only valid in `Funded`.
//! * `extend_deadline` - requires `creator` (depositor) auth; only valid in `Funded`.
//! * `open_dispute` - requires `creator` (depositor) or `beneficiary` auth; only valid in `Funded`.
//! * `resolve_dispute` - requires arbiter (or depositor when no arbiter) auth; only valid in `Disputed`.
//! * `get` - read-only, no auth.
//!
//! Calls that fail an authorization check return [`EscrowError::Unauthorized`]
//! (code `2`).
//!
//! ## Events
//!
//! Every lifecycle event is published with topics `(name, EVENT_VERSION)` and
//! data `(id, amount)`. Names are `created`, `funded`, `released`, and `refund`
//! (emitted on cancellation). For `released`, `amount` is the amount released
//! in that call (not the cumulative total). Consumers should key off
//! `EVENT_VERSION` to decode payloads. Dispute lifecycle events are
//! `dispute_opened` and `dispute_resolved`.

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, token, Address, Env, String, Symbol};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Maximum byte length of escrow metadata. Metadata longer than this is
/// rejected with [`EscrowError::MetadataTooLong`] before any storage write.
pub const MAX_METADATA_LEN: u32 = 128;

/// Maximum number of times a single escrow deadline may be extended.
pub const MAX_EXTENSIONS: u32 = 3;

/// Maximum duration (in ledger seconds) of a single deadline extension.
pub const MAX_EXTENSION_DURATION: u64 = 30 * 24 * 60 * 60; // 30 days

/// Schema version emitted with every lifecycle event.
pub const EVENT_VERSION: u32 = 1;

/// Schema version for the dispute record. Bumped only on breaking changes so
/// existing dispute entries remain readable across upgrades.
pub const DISPUTE_SCHEMA_VERSION: u32 = 1;

/// TTL threshold (ledgers) below which a persistent entry is renewed on read.
pub const ESCROW_TTL_THRESHOLD: u32 = 100;

/// TTL extension (ledgers) applied on renewal.
pub const ESCROW_TTL_EXTEND_TO: u32 = 1000;

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

/// Deterministic storage keys for the escrow contract.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Single escrow record stored in persistent storage.
    Escrow(),
    /// Dispute record, keyed by schema version for upgrade compatibility.
    Dispute(u32),
}

// ---------------------------------------------------------------------------
// Escrow state and record types
// ---------------------------------------------------------------------------

/// Lifecycle states for an escrow.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EscrowState {
    Created,
    Funded,
    Released,
    Cancelled,
    Expired,
    Disputed,
}

/// Persisted escrow record.
///
/// `funded` tracks the cumulative amount received via `fund`; it starts at
/// zero and must reach `amount` before the escrow transitions to `Funded`.
/// `remaining` tracks the balance still held by the escrow. It starts equal to
/// `amount` and is decremented by each partial release; the escrow transitions
/// to `Released` only when `remaining` reaches zero.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub creator: Address,
    pub beneficiary: Address,
    pub asset: Address,
    pub amount: i128,
    pub funded: i128,
    pub remaining: i128,
    pub state: EscrowState,
    pub deadline: u32,
    pub extension_count: u32,
    pub metadata: String,
}

/// Persisted dispute record.
///
/// `opened_by` records the party that opened the dispute (creator or
/// beneficiary). `arbiter` is the optional designated resolver; when `None`
/// the creator resolves. `resolved` guards against replay of resolution.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub schema_version: u32,
    pub opened_by: Address,
    pub arbiter: Option<Address>,
    pub resolved: bool,
    pub release_to_beneficiary: bool,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Error codes returned by the escrow contract.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum EscrowError {
    NotInitialized = 1,
    Unauthorized = 2,
    EscrowNotFound = 3,
    InvalidState = 4,
    AlreadyCancelled = 5,
    ExtensionLimitReached = 6,
    InvalidExtension = 7,
    DeadlineOverflow = 8,
    AmountExceedsRemaining = 9,
    AlreadyInitialized = 10,
    DisputeAlreadyOpen = 11,
    DisputeNotOpen = 12,
    DisputeAlreadyResolved = 13,
    InvalidAmount = 14,
    AssetMismatch = 15,
    MetadataTooLong = 16,
    InvalidMetadata = 17,
    NotCrea

/* … truncated 1291 chars — edit only what you need near the top … */
