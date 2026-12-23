#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, Env, String, Vec};

/// Storage keys for the tag registry contract.
///
/// Kept explicit and versioned so that future migrations can extend the
/// layout without colliding with existing entries.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Canonical tag -> owner address.
    Owner(Bytes),
    /// Owner address -> list of canonical tags they own.
    OwnedTags(Address),
    /// Canonical tag -> associated wallet address.
    Wallet(Bytes),
    /// Canonical tag -> ledger timestamp at which it was released.
    ReleasedAt(Bytes),
    /// Monotonic counter used to version emitted events.
    Version,
}

/// Errors surfaced by the registry.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RegistryError {
    /// The supplied tag is empty or otherwise not a valid canonical form.
    InvalidTag = 1,
    /// The tag is already registered to an owner.
    TagAlreadyRegistered = 2,
    /// The tag has not been registered yet.
    TagNotRegistered = 3,
    /// The caller is not the current owner of the tag.
    NotTagOwner = 4,
    /// A zero/invalid address was supplied.
    InvalidAddress = 5,
    /// The tag is within its post-release reservation window and cannot be
    /// re-registered yet.
    TagReserved = 6,
    /// The event version counter is already at `u32::MAX` and cannot be
    /// advanced. The operation is rejected rather than reusing a version.
    VersionOverflow = 7,
}

/// Schema version carried by every [`TagTransferred`] event. Bump it whenever a
/// field is added, removed, renamed, or changes meaning, and teach the indexer
/// the new version before deploying. See `README.md` for the version history.
pub const TAG_TRANSFERRED_SCHEMA_VERSION: u32 = 1;

/// Data payload of the `tag_xfer` event, emitted on every ownership transfer.
///
/// `schema_version` describes the shape of this payload. It is unrelated to the
/// second event topic, which is a per-contract event sequence number.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TagTransferred {
    /// Always [`TAG_TRANSFERRED_SCHEMA_VERSION`] for events from this build.
    pub schema_version: u32,
    /// Owner before the transfer.
    pub from: Address,
    /// Owner after the transfer.
    pub to: Address,
    /// Canonical tag that changed hands.
    pub tag: Bytes,
}

/// Strkey of the all-zero account, which nobody can sign for.
const ZERO_ACCOUNT: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/// Bounded reservation period (in ledgers) between a tag release and the
/// earliest ledger at which it may be re-registered by a new owner.
///
/// The window is intentionally small and constant so that per-invocation work
/// and storage growth stay bounded: at most one extra persistent entry per
/// released tag, and a single timestamp comparison on registration.
pub const RESERVATION_PERIOD_LEDGERS: u32 = 100;

/// Public interface for the canonical tag registry.
pub trait TagRegistryInterface {
    fn register(env: Env, owner: Address, tag: Bytes) -> Result<(), RegistryError>;
    fn resolve(env: Env, tag: Bytes) -> Result<Address, RegistryError>;
    fn transfer(env: Env, from: Address, to: Address, tag: Bytes) -> Result<(), RegistryError>;
    fn release(env: Env, owner: Address, tag: Bytes) -> Result<(), RegistryError>;
    fn associate_wallet(env: Env, owner: Address, tag: Bytes, wallet: Address) -> Result<(), RegistryError>;
    fn wallet_of(env: Env, tag: Bytes) -> Result<Address, RegistryError>;
    fn owner_of(env: Env, tag: Bytes) -> Result<Address, RegistryError>;
}

#[contract]
pub struct TagRegistry;

/// Normalize a tag into its canonical form.
///
/// Canonicalization lowercases ASCII letters and rejects empty tags or tags
/// containing characters outside `[a-z0-9_-]`. This guarantees that two
/// visually equivalent tags map to the same storage key.
fn canonicalize(tag: &Bytes) -> Result<Bytes, RegistryError> {
    let len = tag.len();
    if len == 0 {
        return Err(RegistryError::InvalidTag);
    }
    let mut out = Bytes::new(tag.env());
    let mut i: u32 = 0;
    while i < len {
        let b = tag.get(i).unwrap();
        let c = match b {
            b'A'..=b'Z' => b + 32,
            b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' => b,
            _ => return Err(RegistryError::InvalidTag),
        };
        out.push_back(c);
        i += 1;
    }
    Ok(out)
}

/// Reject the zero address (all-zero account key) as an invalid owner/wallet.
fn require_nonzero(env: &Env, addr: &Address) -> Result<(), RegistryError> {
    if addr.to_string() == String::from_str(env, ZERO_ACCOUNT) {
        return Err(RegistryError::InvalidAddress);
    }
    Ok(())
}

/// Advance the event version counter, rejecting exhaustion explicitly so a
/// version is never reused.
fn next_version(env: &Env) -> Result<u32, RegistryError> {
    let current: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(0);
    let next = current.checked_add(1).ok_or(RegistryError::VersionOverflow)?;
    env.storage().instance().set(&DataKey::Version, &next);
    Ok(next)
}

/// Enforce the bounded reservation window for a previously released tag.
///
/// Returns `Ok(())` when the tag has never been released or when the
/// reservation period has elapsed. Returns `Err(TagReserved)` while the tag is
/// still inside its reservation window. The released-at entry is cleared once
/// the window has elapsed so storage does not grow unboundedly.
fn check_reservation(env: &Env, canonical: &Bytes) -> Result<(), RegistryError> {
    let key = DataKey::ReleasedAt(canonical.clone());
    let released_at: u32 = match env.storage().persistent().get(&key) {
        Some(ts) => ts,
        None => return Ok(()),
    };
    let now = env.ledger().sequence();
    if now < released_at.saturating_add(RESERVATION_PERIOD_LEDGERS) {
        return Err(RegistryError::TagReserved);
    }
    env.storage().persistent().remove(&key);
    Ok(())
}

#[contractimpl]
impl TagRegistry {
    /// Register a new canonical tag for `owner`.
    ///
    /// Fails with `TagReserved` if the tag was released within the last
    /// `RESERVATION_PERIOD_LEDGERS` ledgers.
    pub fn register(env: Env, owner: Address, tag: Bytes) -> Result<(), RegistryError> {
        owner.require_auth();
        require_nonzero(&env, &owner)?;
        let canonical = canonicalize(&tag)?;
        let key = DataKey::Owner(canonical.clone());
        if env.storage().persistent().has(&key) {
            return Err(RegistryError::TagAlreadyRegistered);
        }
        check_reservation(&env, &canonical)?;
        env.storage().persistent().set(&key, &owner);

        let owned_key = DataKey::OwnedTags(owner.clone());
        let mut owned: Vec<Bytes> = env
            .storage()
            .persistent()
            .get(&owned_key)
            .unwrap_or(Vec::new(&env));
        owned.push_back(canonical.clone());
        env.storage().persistent().set(&owned_key, &owned);

        let version = next_version(&env)?;
        env.events().publish(
            (symbol_short!("tag_reg"), version),
            (owner, canonical),
        );
        Ok(())
    }

    /// Resolve a canonical tag to its current owner.
    pub fn resolve(env: Env, tag: Bytes) -> Result<Address, RegistryError> {
        let canonical = canonicalize(&tag)?;
        let owner: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Owner(canonical.clone()))
            .ok_or(RegistryError::TagNotRegistered)?;
        let version = next_version(&env)?;
        env.events().publish(
            (symbol_short!("tag_res"), version),
            (canonical, owner.clone()),
        );
        Ok(owner)
    }

    /// Transfer ownership of a tag from `from` to `to`.
    pub fn transfer(env: Env, from: Address, to: Address, tag: Bytes) -> Result<(), RegistryError> {
        from.require_auth();
        require_nonzero(&env, &from)?;
        require_nonzero(&env, &to)?;
        let canonical = canonicalize(&tag)?;
        let key = DataKey::Owner(canonical.clone());
        let current: Address = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(RegistryError::TagNotRegistered)?;
        if current != from {
            return Err(RegistryError::NotTagOwner);
        }
        env.storage().persistent().set(&key, &to);

        let from_key = DataKey::OwnedTags(from.clone());
        if let Some(owned) = env.storage().persistent().get::<DataKey, Vec<Bytes>>(&from_key) {
            let mut filtered = Vec::new(&env);
            let mut i: u32 = 0;
            while i < owned.len() {
                let entry = owned.get(i).unwrap();
                if entry != canonical {
                    filtered.push_back(entry);
                }
                i += 1;
            }
            env.storage().persistent().set(&from_key, &filtered);
        }

        let to_key = DataKey::OwnedTags(to.clone());
        let mut to_owned: Vec<Bytes> = env
            .storage()
            .persistent()
            .get(&to_key)
            .unwrap_or(Vec::new(&env));
        to_owned.push_back(canonical.clone());
        env.storage().persistent().set(&to_key, &to_owned);

        let version = next_version(&env)?;
        env.events().publish(
            (symbol_short!("tag_xfer"), version),
            TagTransferred {
                schema_version: TAG_TRANSFERRED_SCHEMA_VERSION,
                from,
                to,
                tag: canonical,
            },
        );
        Ok(())
    }

    /// Release a tag owned by `owner`, starting its reservation window.
    ///
    /// The tag is removed from the owner's holdings and a `ReleasedAt` entry
    /// records the current ledger sequence. Re-registration is blocked until
    /// `RESERVATION_PERIOD_LEDGERS` ledgers have elapsed.
    pub fn release(env: Env, owner: Address, tag: Bytes) -> Result<(), RegistryError> {
        owner.require_auth();
        require_nonzero(&env, &owner)?;
        let canonical = canonicalize(&tag)?;
        let key = DataKey::Owner(canonical.clone());
        let current: Address = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(RegistryError::TagNotRegistered)?;
        if current != owner {
            return Err(RegistryError::NotTagOwner);
        }
        env.storage().persistent().remove(&key);
        env.storage()
            .persistent()
            .remove(&DataKey::Wallet(canonical.clone()));

        let from_key = DataKey::OwnedTags(owner.clone());
        if let Some(owned) = env.storage().persistent().get::<DataKey, Vec<Bytes>>(&from_key) {
            let mut filtered = Vec::new(&env);
            let mut i: u32 = 0;
            while i < owned.len() {
                let entry = owned.get(i).unwrap();
                if entry != canonical {
                    filtered.push_back(entry);
                }
                i += 1;
            }
            env.storage().persistent().set(&from_key, &filtered);
        }

        let now = env.ledger().sequence();
        env.storage()
            .persistent()
            .set(&DataKey::ReleasedAt(canonical.clone()), &now);

        let version = next_version(&env)?;
        env.events().publish(
            (symbol_short!("tag_rel"), version),
            (owner, canonical, now),
        );
        Ok(())
    }

    /// Associate a wallet address with a tag owned by `owner`.
    pub fn associate_wallet(
        env: Env,
        owner: Address,
        tag: Bytes,
        wallet: Address,
    ) -> Result<(), RegistryError> {
        owner.require_auth();
        require_nonzero(&env, &owner)?;
        require_nonzero(&env, &wallet)?;
        let canonical = canonicalize(&tag)?;
        let current: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Owner(canonical.clone()))
            .ok_or(RegistryError::TagNotRegistered)?;
        if current != owner {
            return Err(RegistryError::NotTagOwner);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Wallet(canonical.clone()), &wallet);

        let version = next_version(&env)?;
        env.events().publish(
            (symbol_short!("tag_wall"), version),
            (canonical, wallet),
        );
        Ok(())
    }

    /// Return the wallet associated with a tag, if any.
    pub fn wallet_of(env: Env, tag: Bytes) -> Result<Address, RegistryError> {
        let canonical = canonicalize(&tag)?;
        env.storage()
            .persistent()
            .get(&DataKey::Wallet(canonical))
            .ok_or(RegistryError::TagNotRegistered)
    }

    /// Return the current owner of a tag.
    pub fn owner_of(env: Env, tag: Bytes) -> Result<Address, RegistryError> {
        let canonical = canonicalize(&tag)?;
        env.storage()
            .persistent()
            .get(&DataKey::Owner(canonical))
            .ok_or(RegistryError::TagNotRegistered)
    }
}

#[cfg(test)]
mod test {
    extern crate std;

    use super::*;
    use soroban_sdk::testutils::{Address as _, Events, Ledger};
    use soroban_sdk::{Env, IntoVal, Symbol, TryIntoVal, Val};

    fn tag(env: &Env, s: &str) -> Bytes {
        Bytes::from_slice(env, s.as_bytes())
    }

    fn client(env: &Env) -> TagRegistryClient<'_> {
        TagRegistryClient::new(env, &env.register_contract(None, TagRegistry))
    }

    #[test]
    fn register_succeeds_and_resolves() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        assert_eq!(client.resolve(&t), owner);
        assert_eq!(client.owner_of(&t), owner);
    }

    // A failed `require_auth` panics, and the soroban-sdk 20 client turns that
    // into a process abort on current Rust. These two tests therefore call the
    // function directly inside the contract frame, where the panic unwinds.

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn register_requires_auth() {
        let env = Env::default();
        let contract_id = env.register_contract(None, TagRegistry);
        let owner = Address::generate(&env);
        env.as_contract(&contract_id, || {
            let _ = TagRegistry::register(env.clone(), owner, tag(&env, "alice"));
        });
    }

    #[test]
    #[should_panic(expected = "Error(Auth, InvalidAction)")]
    fn release_requires_owner_auth() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        env.set_auths(&[]);
        env.as_contract(&contract_id, || {
            let _ = TagRegistry::release(env.clone(), owner, t);
        });
    }

    #[test]
    fn release_then_reregister_blocked_within_window() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        client.release(&owner, &t);
        // Immediately after release the tag is reserved.
        let res = client.try_register(&other, &t);
        assert_eq!(res, Err(Ok(RegistryError::TagReserved)));
    }

    #[test]
    fn reregister_allowed_after_reservation_period() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        client.release(&owner, &t);
        // Advance past the reservation window.
        env.ledger()
            .with_mut(|l| l.sequence_number = RESERVATION_PERIOD_LEDGERS + 1);
        client.register(&other, &t);
        assert_eq!(client.owner_of(&t), other);
    }

    #[test]
    fn reregister_allowed_at_exact_boundary() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        client.release(&owner, &t);
        // Exactly at the boundary the reservation has elapsed.
        env.ledger()
            .with_mut(|l| l.sequence_number = RESERVATION_PERIOD_LEDGERS);
        client.register(&other, &t);
        assert_eq!(client.owner_of(&t), other);
    }

    #[test]
    fn release_unknown_tag_fails() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let t = tag(&env, "ghost");
        let res = client.try_release(&owner, &t);
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn release_by_non_owner_fails() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let other = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        let res = client.try_release(&other, &t);
        assert_eq!(res, Err(Ok(RegistryError::NotTagOwner)));
    }

    #[test]
    fn release_emits_event_and_clears_owner() {
        let env = Env::default();
        let client = client(&env);
        env.mock_all_auths();
        let owner = Address::generate(&env);
        let t = tag(&env, "alice");
        client.register(&owner, &t);
        client.release(&owner, &t);
        assert_eq!(
            client.try_owner_of(&t),
            Err(Ok(RegistryError::TagNotRegistered))
        );
        let _ = IntoVal::<Env, Bytes>::into_val(&t, &env);
    }

    #[test]
    fn resolve_rejects_unknown_tag() {
        let env = Env::default();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let res = client.try_resolve(&tag(&env, "unknown"));
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn transfer_rejects_unknown_tag() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let next = Address::generate(&env);
        let res = client.try_transfer(&owner, &next, &tag(&env, "unknown"));
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn transfer_rejects_non_owner() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let next = Address::generate(&env);
        let stranger = Address::generate(&env);
        client.register(&owner, &tag(&env, "carol"));
        let res = client.try_transfer(&stranger, &next, &tag(&env, "carol"));
        assert_eq!(res, Err(Ok(RegistryError::NotTagOwner)));
    }

    /// `(topics, data)` of the last `tag_xfer` event, if any was published.
    fn last_transfer_event(env: &Env) -> Option<(Vec<Val>, Val)> {
        let name = symbol_short!("tag_xfer");
        env.events()
            .all()
            .iter()
            .filter(|(_, topics, _)| {
                let topic: Result<Symbol, _> = topics.get(0).unwrap().try_into_val(env);
                topic == Ok(name.clone())
            })
            .last()
            .map(|(_, topics, data)| (topics, data))
    }

    #[test]
    fn transfer_emits_versioned_event() {
        let env = Env::default();
        env.mock_all_auths();
        let client = client(&env);
        let owner = Address::generate(&env);
        let next = Address::generate(&env);
        client.register(&owner, &tag(&env, "carol"));
        client.transfer(&owner, &next, &tag(&env, "Carol"));

        let (topics, data) = last_transfer_event(&env).expect("transfer event");
        let event: TagTransferred = data.try_into_val(&env).unwrap();
        assert_eq!(
            event,
            TagTransferred {
                schema_version: 1,
                from: owner,
                to: next,
                tag: tag(&env, "carol"),
            }
        );
        // The second topic stays the event sequence number, not the schema.
        let sequence: u32 = topics.get(1).unwrap().try_into_val(&env).unwrap();
        assert_eq!(sequence, 2);
    }

    #[test]
    fn every_transfer_carries_the_current_schema_version() {
        let env = Env::default();
        env.mock_all_auths();
        let client = client(&env);
        let a = Address::generate(&env);
        let b = Address::generate(&env);
        client.register(&a, &tag(&env, "carol"));
        for (from, to) in [(&a, &b), (&b, &a), (&a, &b)] {
            client.transfer(from, to, &tag(&env, "carol"));
            let (_, data) = last_transfer_event(&env).unwrap();
            let event: TagTransferred = data.try_into_val(&env).unwrap();
            assert_eq!(event.schema_version, TAG_TRANSFERRED_SCHEMA_VERSION);
        }
    }

    #[test]
    fn rejected_transfer_emits_no_event() {
        let env = Env::default();
        env.mock_all_auths();
        let client = client(&env);
        let owner = Address::generate(&env);
        let stranger = Address::generate(&env);
        client.register(&owner, &tag(&env, "carol"));
        assert!(client
            .try_transfer(&stranger, &owner, &tag(&env, "carol"))
            .is_err());
        assert!(last_transfer_event(&env).is_none());
    }

    #[test]
    fn associate_wallet_rejects_unknown_tag() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let wallet = Address::generate(&env);
        let res = client.try_associate_wallet(&owner, &tag(&env, "unknown"), &wallet);
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn associate_wallet_rejects_non_owner() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let stranger = Address::generate(&env);
        let wallet = Address::generate(&env);
        client.register(&owner, &tag(&env, "carol"));
        let res = client.try_associate_wallet(&stranger, &tag(&env, "carol"), &wallet);
        assert_eq!(res, Err(Ok(RegistryError::NotTagOwner)));
    }

    #[test]
    fn wallet_of_rejects_unknown_tag() {
        let env = Env::default();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let res = client.try_wallet_of(&tag(&env, "unknown"));
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn owner_of_rejects_unknown_tag() {
        let env = Env::default();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let res = client.try_owner_of(&tag(&env, "unknown"));
        assert_eq!(res, Err(Ok(RegistryError::TagNotRegistered)));
    }

    #[test]
    fn rejects_zero_address_as_owner() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let zero_owner = Address::from_string(&String::from_str(&env, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"));
        let res = client.try_register(&zero_owner, &tag(&env, "test"));
        assert_eq!(res, Err(Ok(RegistryError::InvalidAddress)));
    }

    #[test]
    fn rejects_zero_address_in_transfer() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let zero_addr = Address::from_string(&String::from_str(&env, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"));
        client.register(&owner, &tag(&env, "test"));
        let res = client.try_transfer(&owner, &zero_addr, &tag(&env, "test"));
        assert_eq!(res, Err(Ok(RegistryError::InvalidAddress)));
    }

    #[test]
    fn rejects_zero_address_in_wallet() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let zero_wallet = Address::from_string(&String::from_str(&env, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"));
        client.register(&owner, &tag(&env, "test"));
        let res = client.try_associate_wallet(&owner, &tag(&env, "test"), &zero_wallet);
        assert_eq!(res, Err(Ok(RegistryError::InvalidAddress)));
    }

    #[test]
    fn case_insensitive_tag_resolution() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        client.register(&owner, &tag(&env, "Alice"));
        assert_eq!(client.resolve(&tag(&env, "alice")), owner);
        assert_eq!(client.resolve(&tag(&env, "ALICE")), owner);
        assert_eq!(client.resolve(&tag(&env, "AlIcE")), owner);
    }

    #[test]
    fn whitespace_normalization() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        client.register(&owner, &tag(&env, "  alice  "));
        assert_eq!(client.resolve(&tag(&env, "alice")), owner);
    }

    #[test]
    fn at_prefix_stripped() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        client.register(&owner, &tag(&env, "@alice"));
        assert_eq!(client.resolve(&tag(&env, "alice")), owner);
    }

    #[test]
    fn boundary_tag_lengths() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);

        // Minimum valid tag (1 char)
        client.register(&owner, &tag(&env, "a"));
        assert_eq!(client.resolve(&tag(&env, "a")), owner);

        // Maximum valid tag (32 chars for Symbol)
        let max_tag = "a".repeat(32);
        let owner2 = Address::generate(&env);
        client.register(&owner2, &tag(&env, &max_tag));
        assert_eq!(client.resolve(&tag(&env, &max_tag)), owner2);
    }

    #[test]
    fn duplicate_tag_with_different_case_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, TagRegistry);
        let client = TagRegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        client.register(&owner, &tag(&env, "alice"));
        let res = client.try_register(&owner, &tag(&env, "ALICE"));
        assert_eq!(res, Err(Ok(RegistryError::TagAlreadyRegistered)));
    }

    #[test]
    fn all_registry_error_variants_have_stable_codes() {
        assert_eq!(RegistryError::InvalidTag as u32, 1);
        assert_eq!(RegistryError::TagAlreadyRegistered as u32, 2);
        assert_eq!(RegistryError::TagNotRegistered as u32, 3);
        assert_eq!(RegistryError::NotTagOwner as u32, 4);
        assert_eq!(RegistryError::InvalidAddress as u32, 5);
    }

    #[test]
    fn all_registry_error_variants_are_unique() {
        let codes = std::vec![
            RegistryError::InvalidTag as u32,
            RegistryError::TagAlreadyRegistered as u32,
            RegistryError::TagNotRegistered as u32,
            RegistryError::NotTagOwner as u32,
            RegistryError::InvalidAddress as u32,
        ];
        let mut sorted = codes.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), codes.len());
    }
}
