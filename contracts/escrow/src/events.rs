//! Typed events emitted by the escrow contract, one per state transition.
//!
//! The first topic is the snake_case struct name (for example
//! `escrow_refunded`), followed by the fields marked `#[topic]`. The remaining
//! fields are published as a map in the event data.

use soroban_sdk::{contractevent, Address, Symbol};

use crate::Resolution;

/// `(none) -> Created`: the escrow exists and holds `amount`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowCreated {
    #[topic]
    pub creator: Address,
    #[topic]
    pub beneficiary: Address,
    pub asset: Address,
    pub amount: i128,
    pub deadline: u32,
    pub arbiter: Option<Address>,
}

/// `Created -> Released`: the creator paid the beneficiary.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowReleased {
    #[topic]
    pub beneficiary: Address,
    pub amount: i128,
}

/// `Created -> Cancelled | Expired`: the creator got the funds back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRefunded {
    #[topic]
    pub creator: Address,
    pub amount: i128,
    /// `cancelled` or `expired`.
    pub reason: Symbol,
}

/// `Created -> Disputed`: a party froze the escrow pending arbitration.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowDisputed {
    #[topic]
    pub raised_by: Address,
    #[topic]
    pub arbiter: Address,
    pub amount: i128,
}

/// `Disputed -> Resolved`: the arbiter paid out the escrow.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowResolved {
    #[topic]
    pub arbiter: Address,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub resolution: Resolution,
}
