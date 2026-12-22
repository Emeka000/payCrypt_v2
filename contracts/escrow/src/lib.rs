#![no_std]

//! # Escrow Contract
//!
//! Holds a creator's (buyer's) funds for a beneficiary (seller) until they are
//! released, refunded, or paid out by an arbiter. Each contract instance holds
//! one escrow.
//!
//! ## State machine
//!
//! ```text
//!   (none) --create*--> Created --release---------> Released
//!                          |-----cancel-----------> Cancelled
//!                          |-----refund_expired---> Expired
//!                          |
//!                          '-----raise_dispute----> Disputed
//!                                                      |
//!                                                      '--resolve_dispute--> Resolved
//!                                                             (Released | Refunded)
//! ```
//!
//! `Created` is the funded state: `create*` transfers the funds in the same
//! invocation, so an escrow never exists unfunded. `Released`, `Cancelled`,
//! `Expired` and `Resolved` are terminal.
//!
//! ## Deadline
//!
//! `deadline` is a ledger sequence number. A dispute may be raised strictly
//! before it; `refund_expired` is available at it and after. The two windows
//! never overlap.
//!
//! ## Disputes
//!
//! The arbiter is fixed at creation, with the creator's signature, and may not
//! be either party. It cannot be chosen by whoever raises the dispute: that
//! party could name themselves and take the funds. An escrow created without an
//! arbiter cannot be disputed. While `Disputed`, only `resolve_dispute` can move
//! the funds, including after the deadline.
//!
//! ## Authorization
//!
//! * `create*`, `deposit`, `release`, `cancel`, `extend_deadline` - creator.
//! * `raise_dispute` - creator or beneficiary.
//! * `resolve_dispute` - the arbiter.
//! * `refund_expired` - anyone; funds only ever go to the creator.
//! * `get`, `get_dispute` - read-only.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, String,
};

pub mod events;

#[cfg(test)]
mod test;

use events::{EscrowCreated, EscrowDisputed, EscrowRefunded, EscrowReleased, EscrowResolved};

/// Maximum byte length of escrow metadata.
pub const MAX_METADATA_LEN: u32 = 128;

/// Maximum number of times a single escrow deadline may be extended.
pub const MAX_EXTENSIONS: u32 = 3;

/// Maximum length of a single deadline extension, in ledgers.
pub const MAX_EXTENSION_DURATION: u64 = 30 * 24 * 60 * 60;

/// Schema version for the dispute record. Bumped only on breaking changes so
/// existing dispute entries remain readable across upgrades.
pub const DISPUTE_SCHEMA_VERSION: u32 = 1;

/// TTL threshold (ledgers) below which a persistent entry is renewed.
pub const ESCROW_TTL_THRESHOLD: u32 = 100;

/// TTL extension (ledgers) applied on renewal.
pub const ESCROW_TTL_EXTEND_TO: u32 = 1000;

/// Deterministic storage keys for the escrow contract.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Single escrow record stored in persistent storage.
    Escrow,
    /// Dispute record, keyed by schema version for upgrade compatibility.
    Dispute(u32),
}

/// Lifecycle states for an escrow.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EscrowState {
    /// Funded and awaiting release, refund, or dispute.
    Created,
    /// Paid to the beneficiary by the creator.
    Released,
    /// Refunded by the creator.
    Cancelled,
    /// Refunded after the deadline.
    Expired,
    /// Frozen until the arbiter resolves the dispute.
    Disputed,
    /// Paid out by the arbiter; see [`Dispute::status`].
    Resolved,
}

/// Outcome of a dispute.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Resolution {
    /// The beneficiary was paid.
    Released,
    /// The creator was refunded.
    Refunded,
}

/// Status of a dispute.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DisputeStatus {
    /// Waiting for the arbiter.
    Open,
    /// Resolved: the beneficiary was paid.
    Released,
    /// Resolved: the creator was refunded.
    Refunded,
}

/// Persisted escrow record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub creator: Address,
    pub beneficiary: Address,
    pub asset: Address,
    /// Total amount deposited.
    pub amount: i128,
    /// Amount still held: `amount` until a terminal state, then zero.
    pub remaining: i128,
    pub state: EscrowState,
    /// Ledger sequence at which the escrow expires.
    pub deadline: u32,
    pub extension_count: u32,
    pub metadata: String,
    /// Third party that resolves disputes; `None` disables disputes.
    pub arbiter: Option<Address>,
}

/// Persisted dispute record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub schema_version: u32,
    pub raised_by: Address,
    /// Ledger sequence at which the dispute was raised.
    pub raised_at: u32,
    pub arbiter: Address,
    pub status: DisputeStatus,
    /// Ledger sequence at which the dispute was resolved.
    pub resolved_at: Option<u32>,
}

/// Error codes returned by the escrow contract. Registered in
/// `contracts/ERROR_CODES.md`; append only, never renumber.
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
    NotCreated = 18,
    ExtensionTooLong = 19,
    TooManyExtensions = 20,
    NotExpired = 21,
    /// The arbiter is the creator or the beneficiary.
    InvalidArbiter = 22,
    /// The escrow was created without an arbiter, so it cannot be disputed.
    NoArbiter = 23,
    /// The deadline has passed; the escrow can only be refunded or released.
    DisputeWindowClosed = 24,
}

/// Returns `true` when every byte in `metadata` is printable ASCII
/// (`0x20`-`0x7E`). The caller must have checked [`MAX_METADATA_LEN`].
fn is_supported_metadata(metadata: &String) -> bool {
    let len = metadata.len() as usize;
    let mut buf = [0u8; MAX_METADATA_LEN as usize];
    metadata.copy_into_slice(&mut buf[..len]);
    buf[..len].iter().all(|b| (0x20..=0x7E).contains(b))
}

/// Read the escrow record, renewing its TTL.
fn load_escrow(env: &Env) -> Result<Escrow, EscrowError> {
    let key = DataKey::Escrow;
    let storage = env.storage().persistent();
    let escrow = storage.get(&key).ok_or(EscrowError::NotInitialized)?;
    storage.extend_ttl(&key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_EXTEND_TO);
    Ok(escrow)
}

/// Persist the escrow record and (re)arm its TTL.
fn save_escrow(env: &Env, escrow: &Escrow) {
    let key = DataKey::Escrow;
    let storage = env.storage().persistent();
    storage.set(&key, escrow);
    storage.extend_ttl(&key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_EXTEND_TO);
}

/// Read the dispute record, renewing its TTL.
fn load_dispute(env: &Env) -> Option<Dispute> {
    let key = DataKey::Dispute(DISPUTE_SCHEMA_VERSION);
    let storage = env.storage().persistent();
    let dispute = storage.get(&key)?;
    storage.extend_ttl(&key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_EXTEND_TO);
    Some(dispute)
}

/// Persist the dispute record and (re)arm its TTL.
fn save_dispute(env: &Env, dispute: &Dispute) {
    let key = DataKey::Dispute(DISPUTE_SCHEMA_VERSION);
    let storage = env.storage().persistent();
    storage.set(&key, dispute);
    storage.extend_ttl(&key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_EXTEND_TO);
}

/// Move the escrow to the terminal `state` and pay everything it holds to `to`.
///
/// The state is saved before the token call, so a re-entrant token contract
/// sees a terminal escrow and cannot be paid twice. Returns the amount paid.
fn settle(env: &Env, mut escrow: Escrow, state: EscrowState, to: &Address) -> i128 {
    let payout = escrow.remaining;
    escrow.remaining = 0;
    escrow.state = state;
    save_escrow(env, &escrow);

    token::Client::new(env, &escrow.asset).transfer(&env.current_contract_address(), to, &payout);
    payout
}

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    /// Create and fund an escrow without metadata or an arbiter.
    ///
    /// See [`EscrowContract::create_with_arbiter`]. An escrow created this way
    /// cannot be disputed.
    pub fn create(
        env: Env,
        creator: Address,
        beneficiary: Address,
        asset: Address,
        amount: i128,
        deadline: u32,
    ) -> Result<(), EscrowError> {
        let metadata = String::from_str(&env, "");
        create_escrow(&env, creator, beneficiary, asset, amount, deadline, metadata, None)
    }

    /// Create and fund an escrow with metadata but no arbiter.
    ///
    /// See [`EscrowContract::create_with_arbiter`]. An escrow created this way
    /// cannot be disputed.
    pub fn create_with_metadata(
        env: Env,
        creator: Address,
        beneficiary: Address,
        asset: Address,
        amount: i128,
        deadline: u32,
        metadata: String,
    ) -> Result<(), EscrowError> {
        create_escrow(&env, creator, beneficiary, asset, amount, deadline, metadata, None)
    }

    /// Create and fund an escrow whose disputes are resolved by `arbiter`.
    ///
    /// Requires `creator` auth and transfers `amount` from the creator to this
    /// contract. `deadline` is the ledger sequence at which
    /// [`EscrowContract::refund_expired`] becomes available.
    ///
    /// Fails with `InvalidAmount` if `amount` is not positive, `InvalidArbiter`
    /// if the arbiter is a party to the escrow, `MetadataTooLong` or
    /// `InvalidMetadata` if the metadata is over [`MAX_METADATA_LEN`] bytes or
    /// not printable ASCII, and `AlreadyInitialized` if an escrow exists.
    #[allow(clippy::too_many_arguments)]
    pub fn create_with_arbiter(
        env: Env,
        creator: Address,
        beneficiary: Address,
        asset: Address,
        amount: i128,
        deadline: u32,
        metadata: String,
        arbiter: Address,
    ) -> Result<(), EscrowError> {
        create_escrow(&env, creator, beneficiary, asset, amount, deadline, metadata, Some(arbiter))
    }

    /// Add funds to the escrow. Requires creator auth.
    ///
    /// The deposit is added to the escrowed amount, so it is paid out or
    /// refunded with the rest. `asset` must be the asset bound at creation.
    pub fn deposit(env: Env, asset: Address, amount: i128) -> Result<(), EscrowError> {
        let mut escrow = load_escrow(&env)?;
        escrow.creator.require_auth();

        if asset != escrow.asset {
            return Err(EscrowError::AssetMismatch);
        }
        if escrow.state != EscrowState::Created {
            return Err(EscrowError::NotCreated);
        }
        if amount <= 0 {
            return Err(EscrowError::InvalidAmount);
        }

        // `remaining` equals `amount` here, so one overflow check covers both.
        escrow.amount = escrow.amount.checked_add(amount).ok_or(EscrowError::InvalidAmount)?;
        escrow.remaining = escrow.amount;
        save_escrow(&env, &escrow);

        token::Client::new(&env, &escrow.asset).transfer(
            &escrow.creator,
            env.current_contract_address(),
            &amount,
        );
        Ok(())
    }

    /// Pay the escrow to the beneficiary. Requires creator auth.
    ///
    /// `asset` must be the asset bound at creation. Fails with `NotCreated`
    /// if the escrow is disputed or already settled.
    pub fn release(env: Env, asset: Address) -> Result<(), EscrowError> {
        let escrow = load_escrow(&env)?;
        escrow.creator.require_auth();

        if asset != escrow.asset {
            return Err(EscrowError::AssetMismatch);
        }
        if escrow.state != EscrowState::Created {
            return Err(EscrowError::NotCreated);
        }

        let beneficiary = escrow.beneficiary.clone();
        let amount = settle(&env, escrow, EscrowState::Released, &beneficiary);
        EscrowReleased { beneficiary, amount }.publish(&env);
        Ok(())
    }

    /// Cancel the escrow and refund the creator. Requires creator auth.
    ///
    /// Fails with `NotCreated` if the escrow is disputed or already settled.
    pub fn cancel(env: Env) -> Result<(), EscrowError> {
        let escrow = load_escrow(&env)?;
        escrow.creator.require_auth();

        if escrow.state != EscrowState::Created {
            return Err(EscrowError::NotCreated);
        }

        let creator = escrow.creator.clone();
        let amount = settle(&env, escrow, EscrowState::Cancelled, &creator);
        EscrowRefunded { creator, amount, reason: symbol_short!("cancelled") }.publish(&env);
        Ok(())
    }

    /// Refund the creator once the deadline is reached.
    ///
    /// Permissionless: no auth is required and the funds only go to the
    /// creator, so anyone (such as a keeper job) may call it. Available when the
    /// ledger sequence is at or past the deadline; before that it fails with
    /// `NotExpired`. Fails with `NotCreated` if the escrow is disputed or
    /// already settled.
    pub fn refund_expired(env: Env) -> Result<(), EscrowError> {
        let escrow = load_escrow(&env)?;

        if escrow.state != EscrowState::Created {
            return Err(EscrowError::NotCreated);
        }
        if env.ledger().sequence() < escrow.deadline {
            return Err(EscrowError::NotExpired);
        }

        let creator = escrow.creator.clone();
        let amount = settle(&env, escrow, EscrowState::Expired, &creator);
        EscrowRefunded { creator, amount, reason: symbol_short!("expired") }.publish(&env);
        Ok(())
    }

    /// Extend the deadline by `extension` ledgers and return the new deadline.
    ///
    /// Requires `actor` auth, and `actor` must be the creator. `extension` must
    /// be positive and at most [`MAX_EXTENSION_DURATION`], and an escrow can be
    /// extended at most [`MAX_EXTENSIONS`] times.
    pub fn extend_deadline(env: Env, actor: Address, extension: u64) -> Result<u32, EscrowError> {
        actor.require_auth();
        let mut escrow = load_escrow(&env)?;

        if actor != escrow.creator {
            return Err(EscrowError::Unauthorized);
        }
        if escrow.state != EscrowState::Created {
            return Err(EscrowError::NotCreated);
        }
        if extension == 0 || extension > MAX_EXTENSION_DURATION {
            return Err(EscrowError::ExtensionTooLong);
        }
        if escrow.extension_count >= MAX_EXTENSIONS {
            return Err(EscrowError::TooManyExtensions);
        }

        escrow.deadline = u32::try_from(u64::from(escrow.deadline) + extension)
            .map_err(|_| EscrowError::DeadlineOverflow)?;
        escrow.extension_count += 1;
        save_escrow(&env, &escrow);
        Ok(escrow.deadline)
    }

    /// Dispute the escrow, freezing the funds until the arbiter resolves it.
    ///
    /// Requires `caller` auth, and `caller` must be the creator or the
    /// beneficiary. Only valid strictly before the deadline.
    ///
    /// Fails with `Unauthorized` for any other caller, `DisputeAlreadyOpen` if
    /// already disputed, `NotCreated` if already settled, `NoArbiter` if no
    /// arbiter was set at creation, and `DisputeWindowClosed` at or after the
    /// deadline.
    pub fn raise_dispute(env: Env, caller: Address) -> Result<(), EscrowError> {
        caller.require_auth();
        let mut escrow = load_escrow(&env)?;

        if caller != escrow.creator && caller != escrow.beneficiary {
            return Err(EscrowError::Unauthorized);
        }
        match escrow.state {
            EscrowState::Created => {}
            EscrowState::Disputed => return Err(EscrowError::DisputeAlreadyOpen),
            _ => return Err(EscrowError::NotCreated),
        }
        let arbiter = escrow.arbiter.clone().ok_or(EscrowError::NoArbiter)?;
        if env.ledger().sequence() >= escrow.deadline {
            return Err(EscrowError::DisputeWindowClosed);
        }

        save_dispute(
            &env,
            &Dispute {
                schema_version: DISPUTE_SCHEMA_VERSION,
                raised_by: caller.clone(),
                raised_at: env.ledger().sequence(),
                arbiter: arbiter.clone(),
                status: DisputeStatus::Open,
                resolved_at: None,
            },
        );
        escrow.state = EscrowState::Disputed;
        save_escrow(&env, &escrow);

        EscrowDisputed { raised_by: caller, arbiter, amount: escrow.remaining }.publish(&env);
        Ok(())
    }

    /// Resolve the open dispute and pay out the escrow.
    ///
    /// Requires `caller` auth, and `caller` must be the arbiter set at creation.
    /// `Resolution::Released` pays the beneficiary; `Resolution::Refunded`
    /// refunds the creator. Valid before and after the deadline.
    ///
    /// Fails with `Unauthorized` for any other caller, `DisputeNotOpen` if no
    /// dispute was raised, and `DisputeAlreadyResolved` on replay.
    pub fn resolve_dispute(
        env: Env,
        caller: Address,
        resolution: Resolution,
    ) -> Result<(), EscrowError> {
        caller.require_auth();
        let escrow = load_escrow(&env)?;
        let mut dispute = load_dispute(&env).ok_or(EscrowError::DisputeNotOpen)?;

        if caller != dispute.arbiter {
            return Err(EscrowError::Unauthorized);
        }
        if dispute.status != DisputeStatus::Open {
            return Err(EscrowError::DisputeAlreadyResolved);
        }

        let (status, recipient) = match resolution {
            Resolution::Released => (DisputeStatus::Released, escrow.beneficiary.clone()),
            Resolution::Refunded => (DisputeStatus::Refunded, escrow.creator.clone()),
        };
        dispute.status = status;
        dispute.resolved_at = Some(env.ledger().sequence());
        save_dispute(&env, &dispute);

        let amount = settle(&env, escrow, EscrowState::Resolved, &recipient);

        EscrowResolved { arbiter: caller, recipient, amount, resolution }.publish(&env);
        Ok(())
    }

    /// Read the escrow record. Fails with `NotInitialized` if none exists.
    pub fn get(env: Env) -> Result<Escrow, EscrowError> {
        load_escrow(&env)
    }

    /// Read the dispute record, if a dispute was ever raised.
    pub fn get_dispute(env: Env) -> Option<Dispute> {
        load_dispute(&env)
    }
}

/// Shared body of the `create*` entry points.
#[allow(clippy::too_many_arguments)]
fn create_escrow(
    env: &Env,
    creator: Address,
    beneficiary: Address,
    asset: Address,
    amount: i128,
    deadline: u32,
    metadata: String,
    arbiter: Option<Address>,
) -> Result<(), EscrowError> {
    creator.require_auth();

    if env.storage().persistent().has(&DataKey::Escrow) {
        return Err(EscrowError::AlreadyInitialized);
    }
    if amount <= 0 {
        return Err(EscrowError::InvalidAmount);
    }
    if metadata.len() > MAX_METADATA_LEN {
        return Err(EscrowError::MetadataTooLong);
    }
    if !is_supported_metadata(&metadata) {
        return Err(EscrowError::InvalidMetadata);
    }
    if arbiter.as_ref().is_some_and(|a| *a == creator || *a == beneficiary) {
        return Err(EscrowError::InvalidArbiter);
    }

    let escrow = Escrow {
        creator,
        beneficiary,
        asset,
        amount,
        remaining: amount,
        state: EscrowState::Created,
        deadline,
        extension_count: 0,
        metadata,
        arbiter,
    };
    save_escrow(env, &escrow);

    token::Client::new(env, &escrow.asset).transfer(
        &escrow.creator,
        env.current_contract_address(),
        &amount,
    );

    EscrowCreated {
        creator: escrow.creator,
        beneficiary: escrow.beneficiary,
        asset: escrow.asset,
        amount,
        deadline,
        arbiter: escrow.arbiter,
    }
    .publish(env);
    Ok(())
}
