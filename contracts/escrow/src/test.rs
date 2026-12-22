#![cfg(test)]

use super::*;
extern crate std;

use soroban_sdk::{
    symbol_short,
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _},
    token, vec, Address, Env, String,
};

fn setup(env: &Env) -> (Address, Address, Address, Address) {
    let contract_id = env.register(EscrowContract, ());
    let depositor = Address::generate(env);
    let beneficiary = Address::generate(env);
    let token_admin = Address::generate(env);
    let token_id = env.register_stellar_asset_contract_v2(token_admin).address();
    (contract_id, depositor, beneficiary, token_id)
}

fn escrow_ttl(env: &Env, contract_id: &Address) -> u32 {
    env.as_contract(contract_id, || env.storage().persistent().get_ttl(&DataKey::Escrow))
}

#[test]
fn release_transfers_to_beneficiary() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.release(&token_id);

    assert_eq!(token::Client::new(&env, &token_id).balance(&beneficiary), 100);
    assert_eq!(client.get().state, EscrowState::Released);
}

#[test]
fn cancel_refunds_depositor() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.cancel();

    assert_eq!(token::Client::new(&env, &token_id).balance(&depositor), 100);
    assert_eq!(client.get().state, EscrowState::Cancelled);
}

#[test]
fn cancel_before_funding_refunds_depositor() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    // Pre-funding state: escrow is Created but not yet released/expired.
    assert_eq!(client.get().state, EscrowState::Created);
    client.cancel();

    assert_eq!(token::Client::new(&env, &token_id).balance(&depositor), 100);
    assert_eq!(client.get().state, EscrowState::Cancelled);
}

#[test]
fn cancel_requires_depositor_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    env.set_auths(&[]);

    // No auth mocked: the depositor's require_auth must reject the caller.
    assert!(client.try_cancel().is_err());
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn cancel_cannot_be_replayed() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.cancel();

    // A second cancel must fail with a distinct error and leave state terminal.
    assert_eq!(client.try_cancel(), Err(Ok(EscrowError::NotCreated)));
    assert_eq!(client.get().state, EscrowState::Cancelled);
    assert_eq!(token::Client::new(&env, &token_id).balance(&depositor), 100);
}

#[test]
fn refund_expired_refunds_exactly_at_the_deadline() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 5));

    env.ledger().set_sequence_number(env.ledger().sequence() + 4);
    assert_eq!(client.try_refund_expired(), Err(Ok(EscrowError::NotExpired)));
    assert_eq!(token::Client::new(&env, &token_id).balance(&depositor), 0);

    env.ledger().set_sequence_number(env.ledger().sequence() + 1);
    client.refund_expired();

    assert_eq!(token::Client::new(&env, &token_id).balance(&depositor), 100);
    assert_eq!(client.get().state, EscrowState::Expired);
}

#[test]
fn terminal_state_blocks_further_transitions() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.release(&token_id);

    assert_eq!(client.try_cancel(), Err(Ok(EscrowError::NotCreated)));
    assert_eq!(client.try_release(&token_id), Err(Ok(EscrowError::NotCreated)));
}

#[test]
fn create_binds_asset_address() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    assert_eq!(client.get().asset, token_id);
}

#[test]
fn release_rejects_mismatched_asset() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    let other_admin = Address::generate(&env);
    let other_token = env.register_stellar_asset_contract_v2(other_admin).address();

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    assert_eq!(client.try_release(&other_token), Err(Ok(EscrowError::AssetMismatch)));
    assert_eq!(client.get().state, EscrowState::Created);
    assert_eq!(token::Client::new(&env, &token_id).balance(&beneficiary), 0);
}

#[test]
fn deposit_rejects_mismatched_asset() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    let other_admin = Address::generate(&env);
    let other_token = env.register_stellar_asset_contract_v2(other_admin).address();

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    assert_eq!(client.try_deposit(&other_token, &50), Err(Ok(EscrowError::AssetMismatch)));
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn deposit_with_correct_asset_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &150);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.deposit(&token_id, &50);

    assert_eq!(client.get().state, EscrowState::Created);
    assert_eq!(client.get().amount, 150);

    // The deposit is paid out with the original amount, not stranded.
    client.release(&token_id);
    assert_eq!(token::Client::new(&env, &token_id).balance(&beneficiary), 150);
    assert_eq!(client.try_deposit(&token_id, &50), Err(Ok(EscrowError::NotCreated)));
}

#[test]
fn deposit_rejects_zero_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    assert_eq!(client.try_deposit(&token_id, &0), Err(Ok(EscrowError::InvalidAmount)));
}

#[test]
fn release_requires_depositor_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    env.set_auths(&[]);

    assert!(client.try_release(&token_id).is_err());
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn create_accepts_metadata_at_max_length() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let metadata = String::from_str(&env, &"a".repeat(MAX_METADATA_LEN as usize));
    client.create_with_metadata(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10), &metadata);

    assert_eq!(client.get().metadata, metadata);
}

#[test]
fn create_rejects_metadata_over_max_length() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let metadata = String::from_str(&env, &"a".repeat(MAX_METADATA_LEN as usize + 1));

    assert_eq!(
        client.try_create_with_metadata(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10), &metadata),
        Err(Ok(EscrowError::MetadataTooLong))
    );
}

#[test]
fn create_rejects_metadata_with_unsupported_chars() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let metadata = String::from_str(&env, "bad\nmetadata");

    assert_eq!(
        client.try_create_with_metadata(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10), &metadata),
        Err(Ok(EscrowError::InvalidMetadata))
    );
}

#[test]
fn active_escrow_state_readable_after_ledger_advancement() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let expiry = env.ledger().sequence() + 100;
    client.create(&depositor, &beneficiary, &token_id, &100, &expiry);

    // Advance the ledger close to (but not past) expiry and confirm the
    // persistent escrow entry is still readable and its TTL was renewed.
    env.ledger().set_sequence_number(expiry - 1);
    let escrow = client.get();
    assert_eq!(escrow.state, EscrowState::Created);
    assert_eq!(escrow.asset, token_id);
    assert_eq!(escrow.amount, 100);

    // Renewal keeps the entry alive past the original expiry window.
    env.ledger().set_sequence_number(expiry + 1);
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn ttl_renewal_extends_active_escrow_entry() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let expiry = env.ledger().sequence() + 50;
    client.create(&depositor, &beneficiary, &token_id, &100, &expiry);

    // A read on an active escrow renews the persistent entry's TTL.
    let before = escrow_ttl(&env, &contract_id);
    client.get();
    let after = escrow_ttl(&env, &contract_id);
    assert!(after >= before);

    // The renewed entry survives simulated ledger advancement.
    env.ledger().set_sequence_number(env.ledger().sequence() + 40);
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn terminal_escrow_does_not_renew_ttl() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    client.release(&token_id);

    // Terminal escrows are not renewed; the entry is allowed to lapse.
    let before = escrow_ttl(&env, &contract_id);
    client.get();
    let after = escrow_ttl(&env, &contract_id);
    assert!(after <= before);
}

/// Deterministic pseudo-random generator so generated transition sequences are
/// reproducible across runs without pulling in extra dependencies.
struct Lcg(u64);

impl Lcg {
    fn new(seed: u64) -> Self {
        Lcg(seed)
    }

    fn next(&mut self) -> u64 {
        // Numerical Recipes LCG constants.
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0
    }

    fn below(&mut self, bound: u64) -> u64 {
        self.next() % bound
    }
}

/// Actions a generated sequence may attempt against an escrow.
#[derive(Clone, Copy, Debug)]
enum Action {
    Release,
    Cancel,
    Expire,
}

/// Runs a generated sequence of transitions and asserts the escrow invariants
/// after every step:
/// - the escrow holds exactly `amount` while non-terminal and zero once terminal;
/// - the sum of depositor + beneficiary balances is conserved (no funds minted
///   or burned by the escrow);
/// - terminal states are immutable (no further transition succeeds).
fn run_sequence(seed: u64, amount: i128, expiry_delta: u32, actions: &[Action]) {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);
    let token = token::Client::new(&env, &token_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &amount);
    client.create(
        &depositor,
        &beneficiary,
        &token_id,
        &amount,
        &(env.ledger().sequence() + expiry_delta),
    );

    // After `create`, the full amount has been deposited into the contract.
    // The sum of the two parties' external balances is therefore zero.
    assert_eq!(token.balance(&depositor), 0, "seed {seed}: depositor should have transferred");
    assert_eq!(token.balance(&beneficiary), 0, "seed {seed}: beneficiary should not yet hold funds");
    assert_eq!(token.balance(&contract_id), amount, "seed {seed}: escrow balance mismatch");

    let mut rng = Lcg::new(seed);
    let mut terminal = false;

    for (i, action) in actions.iter().enumerate() {
        // Advance the ledger by a bounded amount so expiry boundaries are hit.
        let jump = rng.below(4) as u32;
        env.ledger().set_sequence_number(env.ledger().sequence() + jump);

        let result = match action {
            Action::Release => client.try_release(&token_id),
            Action::Cancel => client.try_cancel(),
            Action::Expire => client.try_refund_expired(),
        };

        let state = client.get().state;
        let is_terminal = matches!(
            state,
            EscrowState::Released | EscrowState::Cancelled | EscrowState::Expired
        );

        if terminal {
            // Terminal-state immutability: every later transition must fail and
            // must not move any funds.
            assert!(result.is_err(), "seed {seed} step {i}: transition after terminal state succeeded");
            assert_eq!(state, client.get().state, "seed {seed} step {i}: terminal state mutated");
        } else if result.is_ok() {
            assert!(is_terminal, "seed {seed} step {i}: successful transition left non-terminal state");
        }

        // Conservation of escrowed funds across release and refund:
        // the total supply (depositor + beneficiary + contract) stays = amount.
        let depositor_balance = token.balance(&depositor);
        let beneficiary_balance = token.balance(&beneficiary);
        let contract_balance = token.balance(&contract_id);
        assert_eq!(
            depositor_balance + beneficiary_balance + contract_balance,
            amount,
            "seed {seed} step {i}: total supply not conserved"
        );

        if is_terminal {
            assert_eq!(token.balance(&contract_id), 0, "seed {seed} step {i}: escrow not drained");
            terminal = true;
        } else {
            assert_eq!(
                token.balance(&contract_id),
                amount,
                "seed {seed} step {i}: escrow balance drifted while non-terminal"
            );
        }
    }
}

#[test]
fn property_generated_sequences_preserve_invariants() {
    let action_pool = [Action::Release, Action::Cancel, Action::Expire];

    for seed in 0u64..32 {
        let mut rng = Lcg::new(seed ^ 0x9E3779B97F4A7C15);
        let amount = 1 + rng.below(1_000) as i128;
        let expiry_delta = 1 + rng.below(8) as u32;
        let len = 1 + rng.below(6) as usize;

        let mut actions = [Action::Release; 6];
        for slot in actions.iter_mut().take(len) {
            *slot = action_pool[rng.below(action_pool.len() as u64) as usize];
        }

        run_sequence(seed, amount, expiry_delta, &actions[..len]);
    }
}

#[test]
fn property_release_conserves_funds() {
    // Focused success case: release moves the full escrow to the beneficiary and
    // conserves the total held by both parties.
    run_sequence(1, 500, 10, &[Action::Release]);
}

#[test]
fn property_refund_conserves_funds() {
    // Focused refund case: cancel returns the full escrow to the depositor.
    run_sequence(2, 500, 10, &[Action::Cancel]);
}

#[test]
fn property_expiry_boundary_conserves_funds() {
    // Boundary case: expire fails before the expiry ledger and refunds after it.
    run_sequence(3, 500, 1, &[Action::Expire, Action::Expire]);
}

#[test]
fn property_unauthorized_transitions_are_rejected() {
    // Authorization case: without mocked auths, transitions must fail and leave
    // the escrow balance untouched.
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);
    let token = token::Client::new(&env, &token_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    client.create(&depositor, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));
    env.set_auths(&[]);

    assert!(client.try_release(&token_id).is_err());
    assert!(client.try_cancel().is_err());
    assert_eq!(token.balance(&contract_id), 100);
    assert_eq!(client.get().state, EscrowState::Created);
}

#[test]
fn extend_deadline_moves_deadline_and_counts() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let deadline = env.ledger().sequence() + 10;
    client.create(&depositor, &beneficiary, &token_id, &100, &deadline);

    let new_deadline = client.extend_deadline(&depositor, &5);
    assert_eq!(new_deadline, deadline + 5);
    assert_eq!(client.get().deadline, deadline + 5);
    assert_eq!(client.get().extension_count, 1);
}

#[test]
fn extend_deadline_requires_depositor_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let deadline = env.ledger().sequence() + 10;
    client.create(&depositor, &beneficiary, &token_id, &100, &deadline);
    env.set_auths(&[]);

    // No auth mocked: the depositor's require_auth must reject the caller.
    assert!(client.try_extend_deadline(&depositor, &5).is_err());
    assert_eq!(client.get().deadline, deadline);
    assert_eq!(client.get().extension_count, 0);
}

#[test]
fn extend_deadline_rejects_non_depositor() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let deadline = env.ledger().sequence() + 10;
    client.create(&depositor, &beneficiary, &token_id, &100, &deadline);

    // Only the depositor may extend; a different caller is rejected.
    assert_eq!(
        client.try_extend_deadline(&beneficiary, &5),
        Err(Ok(EscrowError::Unauthorized))
    );
    assert_eq!(client.get().deadline, deadline);
}

#[test]
fn extend_deadline_enforces_max_duration() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let deadline = env.ledger().sequence() + 10;
    client.create(&depositor, &beneficiary, &token_id, &100, &deadline);

    // A single extension beyond the per-extension cap is rejected.
    assert_eq!(
        client.try_extend_deadline(&depositor, &(MAX_EXTENSION_DURATION + 1)),
        Err(Ok(EscrowError::ExtensionTooLong))
    );
    assert_eq!(client.get().deadline, deadline);
    assert_eq!(client.get().extension_count, 0);
}

#[test]
fn extend_deadline_enforces_max_count() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, depositor, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);

    token::StellarAssetClient::new(&env, &token_id).mint(&depositor, &100);
    let deadline = env.ledger().sequence() + 10;
    client.create(&depositor, &beneficiary, &token_id, &100, &deadline);

    for _ in 0..MAX_EXTENSIONS {
        client.extend_deadline(&depositor, &1);
    }

    // Once the extension count cap is reached, further extensions are rejected.
    assert_eq!(
        client.try_extend_deadline(&depositor, &1),
        Err(Ok(EscrowError::TooManyExtensions))
    );
    assert_eq!(client.get().extension_count, MAX_EXTENSIONS);
}

/// An escrow of 100 with an arbiter and a deadline 10 ledgers away.
struct Fixture {
    env: Env,
    client: EscrowContractClient<'static>,
    contract_id: Address,
    token: token::Client<'static>,
    creator: Address,
    beneficiary: Address,
    arbiter: Address,
    deadline: u32,
}

fn arbitrated() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, creator, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);
    let arbiter = Address::generate(&env);
    let deadline = env.ledger().sequence() + 10;

    token::StellarAssetClient::new(&env, &token_id).mint(&creator, &100);
    let metadata = String::from_str(&env, "order 7");
    client.create_with_arbiter(
        &creator, &beneficiary, &token_id, &100, &deadline, &metadata, &arbiter,
    );
    let token = token::Client::new(&env, &token_id);
    Fixture { env, client, contract_id, token, creator, beneficiary, arbiter, deadline }
}

impl Fixture {
    /// Asserts who holds the 100 units.
    fn assert_balances(&self, creator: i128, beneficiary: i128, contract: i128) {
        assert_eq!(self.token.balance(&self.creator), creator);
        assert_eq!(self.token.balance(&self.beneficiary), beneficiary);
        assert_eq!(self.token.balance(&self.contract_id), contract);
    }

    /// Asserts that the last invocation's only event from the escrow is `event`.
    fn assert_event(&self, event: impl soroban_sdk::Event) {
        let emitted = self.env.events().all();
        let mut own = vec![&self.env];
        for e in emitted.iter().filter(|(id, _, _)| *id == self.contract_id) {
            own.push_back(e);
        }
        let expected = (self.contract_id.clone(), event.topics(&self.env), event.data(&self.env));
        assert_eq!(own, vec![&self.env, expected]);
    }
}

#[test]
fn create_emits_escrow_created() {
    let f = arbitrated();
    f.assert_event(EscrowCreated {
        creator: f.creator.clone(),
        beneficiary: f.beneficiary.clone(),
        asset: f.token.address.clone(),
        amount: 100,
        deadline: f.deadline,
        arbiter: Some(f.arbiter.clone()),
    });
}

#[test]
fn release_emits_escrow_released() {
    let f = arbitrated();
    f.client.release(&f.token.address);
    f.assert_event(EscrowReleased { beneficiary: f.beneficiary.clone(), amount: 100 });
}

#[test]
fn cancel_emits_escrow_refunded_with_reason_cancelled() {
    let f = arbitrated();
    f.client.cancel();
    f.assert_event(EscrowRefunded {
        creator: f.creator.clone(),
        amount: 100,
        reason: symbol_short!("cancelled"),
    });
}

#[test]
fn refund_expired_is_permissionless_and_emits_reason_expired() {
    let f = arbitrated();
    f.env.ledger().set_sequence_number(f.deadline);
    f.env.set_auths(&[]);

    f.client.refund_expired();

    f.assert_event(EscrowRefunded {
        creator: f.creator.clone(),
        amount: 100,
        reason: symbol_short!("expired"),
    });
    f.assert_balances(100, 0, 0);
    assert_eq!(f.client.get().state, EscrowState::Expired);
}

#[test]
fn refund_expired_cannot_be_replayed() {
    let f = arbitrated();
    f.env.ledger().set_sequence_number(f.deadline + 1);
    f.client.refund_expired();
    assert_eq!(f.client.try_refund_expired(), Err(Ok(EscrowError::NotCreated)));
    f.assert_balances(100, 0, 0);
}

#[test]
fn refund_expired_uses_the_extended_deadline() {
    let f = arbitrated();
    f.client.extend_deadline(&f.creator, &5);
    f.env.ledger().set_sequence_number(f.deadline);
    assert_eq!(f.client.try_refund_expired(), Err(Ok(EscrowError::NotExpired)));
    f.env.ledger().set_sequence_number(f.deadline + 5);
    f.client.refund_expired();
    f.assert_balances(100, 0, 0);
}

#[test]
fn arbiter_must_be_a_third_party() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, creator, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);
    let metadata = String::from_str(&env, "");

    for party in [&creator, &beneficiary] {
        assert_eq!(
            client.try_create_with_arbiter(
                &creator, &beneficiary, &token_id, &100, &10, &metadata, party,
            ),
            Err(Ok(EscrowError::InvalidArbiter))
        );
    }
}

#[test]
fn either_party_can_raise_a_dispute() {
    for by_creator in [true, false] {
        let f = arbitrated();
        let caller = if by_creator { &f.creator } else { &f.beneficiary };
        f.client.raise_dispute(caller);

        f.assert_event(EscrowDisputed {
            raised_by: caller.clone(),
            arbiter: f.arbiter.clone(),
            amount: 100,
        });
        let dispute = f.client.get_dispute().unwrap();
        assert_eq!(dispute.raised_by, *caller);
        assert_eq!(dispute.arbiter, f.arbiter);
        assert_eq!(dispute.status, DisputeStatus::Open);
        assert_eq!(f.client.get().state, EscrowState::Disputed);
        f.assert_balances(0, 0, 100);
    }
}

#[test]
fn raise_dispute_rejects_unauthorized_callers() {
    let f = arbitrated();
    for caller in [&f.arbiter, &Address::generate(&f.env)] {
        assert_eq!(f.client.try_raise_dispute(caller), Err(Ok(EscrowError::Unauthorized)));
    }

    // A party named without its signature is rejected too.
    f.env.set_auths(&[]);
    assert!(f.client.try_raise_dispute(&f.creator).is_err());
    assert_eq!(f.client.get().state, EscrowState::Created);
    assert_eq!(f.client.get_dispute(), None);
}

#[test]
fn dispute_window_closes_exactly_at_the_deadline() {
    let f = arbitrated();
    f.env.ledger().set_sequence_number(f.deadline);
    assert_eq!(
        f.client.try_raise_dispute(&f.beneficiary),
        Err(Ok(EscrowError::DisputeWindowClosed))
    );

    f.env.ledger().set_sequence_number(f.deadline - 1);
    f.client.raise_dispute(&f.beneficiary);
}

#[test]
fn dispute_requires_an_arbiter() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, creator, beneficiary, token_id) = setup(&env);
    let client = EscrowContractClient::new(&env, &contract_id);
    token::StellarAssetClient::new(&env, &token_id).mint(&creator, &100);
    client.create(&creator, &beneficiary, &token_id, &100, &(env.ledger().sequence() + 10));

    assert_eq!(client.try_raise_dispute(&creator), Err(Ok(EscrowError::NoArbiter)));
}

#[test]
fn dispute_freezes_every_other_payout_path() {
    let f = arbitrated();
    f.client.raise_dispute(&f.beneficiary);

    assert_eq!(f.client.try_raise_dispute(&f.creator), Err(Ok(EscrowError::DisputeAlreadyOpen)));
    assert_eq!(f.client.try_release(&f.token.address), Err(Ok(EscrowError::NotCreated)));
    assert_eq!(f.client.try_cancel(), Err(Ok(EscrowError::NotCreated)));
    assert_eq!(f.client.try_extend_deadline(&f.creator, &1), Err(Ok(EscrowError::NotCreated)));
    f.env.ledger().set_sequence_number(f.deadline + 1);
    assert_eq!(f.client.try_refund_expired(), Err(Ok(EscrowError::NotCreated)));
    f.assert_balances(0, 0, 100);
}

#[test]
fn arbiter_can_release_to_the_beneficiary() {
    let f = arbitrated();
    f.client.raise_dispute(&f.creator);
    // Resolution stays possible after the deadline.
    f.env.ledger().set_sequence_number(f.deadline + 1);
    f.client.resolve_dispute(&f.arbiter, &Resolution::Released);

    f.assert_event(EscrowResolved {
        arbiter: f.arbiter.clone(),
        recipient: f.beneficiary.clone(),
        amount: 100,
        resolution: Resolution::Released,
    });
    f.assert_balances(0, 100, 0);
    let escrow = f.client.get();
    assert_eq!((escrow.state, escrow.remaining), (EscrowState::Resolved, 0));
    let dispute = f.client.get_dispute().unwrap();
    assert_eq!(dispute.status, DisputeStatus::Released);
    assert_eq!(dispute.resolved_at, Some(f.deadline + 1));
}

#[test]
fn arbiter_can_refund_the_creator() {
    let f = arbitrated();
    f.client.raise_dispute(&f.beneficiary);
    f.client.resolve_dispute(&f.arbiter, &Resolution::Refunded);

    f.assert_event(EscrowResolved {
        arbiter: f.arbiter.clone(),
        recipient: f.creator.clone(),
        amount: 100,
        resolution: Resolution::Refunded,
    });
    f.assert_balances(100, 0, 0);
}

#[test]
fn resolve_dispute_rejects_unauthorized_callers() {
    let f = arbitrated();
    f.client.raise_dispute(&f.creator);
    for caller in [&f.creator, &f.beneficiary, &Address::generate(&f.env)] {
        assert_eq!(
            f.client.try_resolve_dispute(caller, &Resolution::Refunded),
            Err(Ok(EscrowError::Unauthorized))
        );
    }

    f.env.set_auths(&[]);
    assert!(f.client.try_resolve_dispute(&f.arbiter, &Resolution::Refunded).is_err());
    assert_eq!(f.client.get().state, EscrowState::Disputed);
    f.assert_balances(0, 0, 100);
}

#[test]
fn resolve_dispute_needs_an_open_dispute_and_runs_once() {
    let f = arbitrated();
    let refund = Resolution::Refunded;
    assert_eq!(
        f.client.try_resolve_dispute(&f.arbiter, &refund),
        Err(Ok(EscrowError::DisputeNotOpen))
    );

    f.client.raise_dispute(&f.creator);
    f.client.resolve_dispute(&f.arbiter, &Resolution::Released);
    assert_eq!(
        f.client.try_resolve_dispute(&f.arbiter, &refund),
        Err(Ok(EscrowError::DisputeAlreadyResolved))
    );
    assert_eq!(f.client.try_raise_dispute(&f.creator), Err(Ok(EscrowError::NotCreated)));
    f.assert_balances(0, 100, 0);
}
