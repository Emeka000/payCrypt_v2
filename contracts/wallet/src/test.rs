extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Events, Ledger};
use soroban_sdk::{vec, IntoVal, TryIntoVal, Val, Vec};

const STARTING_BALANCE: i128 = 1_000;

struct Fixture {
    env: Env,
    wallet_id: Address,
    router: Address,
    token: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let wallet_id = env.register_contract(None, WalletContract);
        let router = Address::generate(&env);
        let token = funded_token(&env, &wallet_id);
        WalletContractClient::new(&env, &wallet_id).initialize(
            &Address::generate(&env),
            &router,
            &token,
        );
        Self {
            env,
            wallet_id,
            router,
            token,
        }
    }

    fn client(&self) -> WalletContractClient<'_> {
        WalletContractClient::new(&self.env, &self.wallet_id)
    }

    fn balance(&self, token: &Address, holder: &Address) -> i128 {
        token::Client::new(&self.env, token).balance(holder)
    }

    fn advance(&self, ledgers: u32, timestamp: u64) {
        self.env.ledger().with_mut(|ledger| {
            ledger.sequence_number += ledgers;
            ledger.timestamp = timestamp;
        });
    }

    /// Data payloads of every event the wallet published under `topic`.
    fn events(&self, topic: &str) -> Vec<Val> {
        let topics: Vec<Val> = vec![&self.env, Symbol::new(&self.env, topic).into_val(&self.env)];
        let mut found = Vec::new(&self.env);
        for (contract, event_topics, data) in self.env.events().all().iter() {
            if contract == self.wallet_id && event_topics == topics {
                found.push_back(data);
            }
        }
        found
    }

    fn rotations(&self) -> std::vec::Vec<RouterRotated> {
        self.events("router_rotated")
            .iter()
            .map(|data| data.try_into_val(&self.env).unwrap())
            .collect()
    }
}

/// Deploy a token contract and mint [`STARTING_BALANCE`] to `holder`.
fn funded_token(env: &Env, holder: &Address) -> Address {
    let token = env.register_stellar_asset_contract(Address::generate(env));
    token::StellarAssetClient::new(env, &token).mint(holder, &STARTING_BALANCE);
    token
}

// --- Router rotation event (#1090) ---

#[test]
fn commit_router_emits_versioned_rotation_event() {
    let f = Fixture::new();
    let new_router = Address::generate(&f.env);

    f.client().propose_router(&new_router);
    assert!(f.rotations().is_empty(), "a proposal is not a rotation");

    f.advance(ROUTER_ROTATION_DELAY, 1_700_000_000);
    f.client().commit_router();

    assert_eq!(
        f.rotations(),
        [RouterRotated {
            schema_version: 1,
            old_address: f.router.clone(),
            new_address: new_router.clone(),
            rotated_at: 1_700_000_000,
        }]
    );
    assert_eq!(f.client().router(), new_router);
}

#[test]
fn router_recovery_emits_versioned_rotation_event() {
    let f = Fixture::new();
    let new_router = Address::generate(&f.env);

    f.client().propose_router_recovery(&new_router);
    f.advance(ROUTER_RECOVERY_DELAY, 1_700_000_500);
    f.client().commit_router_recovery();

    assert_eq!(
        f.rotations(),
        [RouterRotated {
            schema_version: ROUTER_ROTATED_SCHEMA_VERSION,
            old_address: f.router.clone(),
            new_address: new_router,
            rotated_at: 1_700_000_500,
        }]
    );
}

#[test]
fn legacy_router_committed_event_is_unchanged() {
    let f = Fixture::new();
    let new_router = Address::generate(&f.env);
    f.client().propose_router(&new_router);
    f.advance(ROUTER_ROTATION_DELAY, 1);
    f.client().commit_router();

    let events = f.events("router_committed");
    assert_eq!(events.len(), 1);
    let data: (Address, Address) = events.get(0).unwrap().try_into_val(&f.env).unwrap();
    assert_eq!(data, (f.router.clone(), new_router));
}

#[test]
fn rejected_commit_emits_no_rotation_event() {
    let f = Fixture::new();
    f.client().propose_router(&Address::generate(&f.env));
    f.advance(ROUTER_ROTATION_DELAY - 1, 1);

    assert_eq!(
        f.client().try_commit_router(),
        Err(Ok(WalletError::RouterDelayNotElapsed))
    );
    assert!(f.rotations().is_empty());
    assert_eq!(f.client().router(), f.router);
}

// --- Supported-token policy (#1087) ---

#[test]
fn configured_token_is_supported_by_default() {
    let f = Fixture::new();
    let to = Address::generate(&f.env);

    assert!(f.client().is_token_supported(&f.token));
    f.client().withdraw(&to, &100);
    f.client().withdraw_token(&f.token, &to, &50);

    assert_eq!(f.balance(&f.token, &to), 150);
}

#[test]
fn unsupported_token_is_rejected_with_typed_error() {
    let f = Fixture::new();
    let other = funded_token(&f.env, &f.wallet_id);
    let to = Address::generate(&f.env);

    assert!(!f.client().is_token_supported(&other));
    assert_eq!(
        f.client().try_withdraw_token(&other, &to, &1),
        Err(Ok(WalletError::UnsupportedToken))
    );
    assert_eq!(f.balance(&other, &f.wallet_id), STARTING_BALANCE);
}

#[test]
fn unsupported_address_is_rejected_before_it_is_called() {
    let f = Fixture::new();
    // Not a contract at all: calling it would trap instead of returning the
    // typed error.
    let not_a_token = Address::generate(&f.env);

    assert_eq!(
        f.client()
            .try_withdraw_token(&not_a_token, &Address::generate(&f.env), &1),
        Err(Ok(WalletError::UnsupportedToken))
    );
}

#[test]
fn allowlist_is_enforced_per_token() {
    let f = Fixture::new();
    let allowed = funded_token(&f.env, &f.wallet_id);
    let denied = funded_token(&f.env, &f.wallet_id);
    let to = Address::generate(&f.env);

    f.client().set_token_supported(&allowed, &true);
    f.client().withdraw_token(&allowed, &to, &200);

    assert_eq!(f.balance(&allowed, &to), 200);
    assert_eq!(
        f.client().try_withdraw_token(&denied, &to, &200),
        Err(Ok(WalletError::UnsupportedToken))
    );
    assert_eq!(f.balance(&denied, &to), 0);
}

#[test]
fn revoked_token_is_rejected_and_leaves_no_storage() {
    let f = Fixture::new();
    let other = funded_token(&f.env, &f.wallet_id);
    let to = Address::generate(&f.env);

    f.client().set_token_supported(&other, &true);
    f.client().set_token_supported(&other, &false);

    assert_eq!(
        f.client().try_withdraw_token(&other, &to, &1),
        Err(Ok(WalletError::UnsupportedToken))
    );
    f.env.as_contract(&f.wallet_id, || {
        assert!(!f
            .env
            .storage()
            .instance()
            .has(&DataKey::SupportedToken(other.clone())));
    });
}

#[test]
fn configured_token_can_be_revoked_and_restored() {
    let f = Fixture::new();
    let to = Address::generate(&f.env);

    f.client().set_token_supported(&f.token, &false);
    assert_eq!(
        f.client().try_withdraw(&to, &1),
        Err(Ok(WalletError::UnsupportedToken))
    );
    assert_eq!(
        f.client().try_withdraw_token(&f.token, &to, &1),
        Err(Ok(WalletError::UnsupportedToken))
    );

    f.client().set_token_supported(&f.token, &true);
    f.client().withdraw(&to, &1);
    assert_eq!(f.balance(&f.token, &to), 1);
}

// A failed `require_auth` panics, and the soroban-sdk 20 client turns that into
// a process abort on current Rust. The rejection tests therefore call the
// function directly inside the contract frame, where the panic unwinds.

#[test]
fn allowlist_changes_are_authorized_by_the_owner() {
    let f = Fixture::new();
    let owner = f.client().owner();
    f.client()
        .set_token_supported(&Address::generate(&f.env), &true);

    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, owner);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn allowlist_change_without_owner_auth_is_rejected() {
    let f = Fixture::new();
    let token = Address::generate(&f.env);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.wallet_id, || {
        let _ = WalletContract::set_token_supported(f.env.clone(), token, true);
    });
}

#[test]
fn token_withdrawals_are_authorized_by_the_router() {
    let f = Fixture::new();
    f.client()
        .withdraw_token(&f.token, &Address::generate(&f.env), &1);

    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, f.router);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn token_withdrawal_without_router_auth_is_rejected() {
    let f = Fixture::new();
    let to = Address::generate(&f.env);
    f.env.set_auths(&[]);
    f.env.as_contract(&f.wallet_id, || {
        let _ = WalletContract::withdraw_token(f.env.clone(), f.token.clone(), to, 1);
    });
}

#[test]
fn withdraw_token_honours_pause_and_amount_checks() {
    let f = Fixture::new();
    let to = Address::generate(&f.env);

    for amount in [0, -1] {
        assert_eq!(
            f.client().try_withdraw_token(&f.token, &to, &amount),
            Err(Ok(WalletError::ZeroAmount))
        );
    }
    f.client().pause();
    assert_eq!(
        f.client().try_withdraw_token(&f.token, &to, &1),
        Err(Ok(WalletError::Paused))
    );
}

#[test]
fn allowlist_changes_and_token_withdrawals_emit_events() {
    let f = Fixture::new();
    let other = funded_token(&f.env, &f.wallet_id);
    let to = Address::generate(&f.env);

    f.client().set_token_supported(&other, &true);
    let set = f.events("token_support_set").last().unwrap();
    let set: (Address, bool) = set.try_into_val(&f.env).unwrap();
    assert_eq!(set, (other.clone(), true));

    f.client().withdraw_token(&other, &to, &7);
    let withdrawn = f.events("token_withdrawn").last().unwrap();
    let withdrawn: (Address, Address, i128) = withdrawn.try_into_val(&f.env).unwrap();
    assert_eq!(withdrawn, (other, to, 7));
}
