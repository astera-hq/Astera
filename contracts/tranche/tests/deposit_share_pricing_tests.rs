#![cfg(test)]

//! #1933: shares for a deposit are priced against the pool as it was before the
//! deposit. Two equal deposits into the same tranche must therefore mint the
//! same number of shares.

use soroban_sdk::testutils::Address as _;
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{contract, contractimpl, Address, Env};
use tranche::state::{TrancheClass, TrancheConfig};
use tranche::{TrancheContract, TrancheContractClient};

/// Share token that accepts `mint`. The tests read minted shares from the
/// tranche's own position records, so the mint itself needs no bookkeeping.
#[contract]
pub struct MockShareToken;

#[contractimpl]
impl MockShareToken {
    pub fn mint(_env: Env, _to: Address, _amount: i128) {}
}

fn config() -> TrancheConfig {
    TrancheConfig {
        senior_target_yield_bps: 1_000,
        senior_advance_rate_bps: 8_000,
        junior_first_loss_bps: 10_000,
    }
}

/// A tranche pool over a real Stellar asset, with mock share tokens for both classes.
fn setup() -> (Env, TrancheContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(TrancheContract, ());
    let client = TrancheContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let senior_share = env.register(MockShareToken, ());
    let junior_share = env.register(MockShareToken, ());
    client.initialize(&admin, &token, &senior_share, &junior_share, &config());
    (env, client, token)
}

#[test]
fn equal_junior_deposits_receive_equal_shares() {
    let (env, client, token) = setup();
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let asset = StellarAssetClient::new(&env, &token);
    asset.mint(&first, &1_000_000);
    asset.mint(&second, &1_000_000);

    client.deposit_tranche(&first, &token, &TrancheClass::Junior, &1_000_000);
    client.deposit_tranche(&second, &token, &TrancheClass::Junior, &1_000_000);

    let first_shares = client
        .get_position(&first, &token, &TrancheClass::Junior)
        .unwrap()
        .shares;
    let second_shares = client
        .get_position(&second, &token, &TrancheClass::Junior)
        .unwrap()
        .shares;

    assert!(first_shares > 0);
    assert_eq!(first_shares, second_shares);
}

#[test]
fn equal_senior_deposits_receive_equal_shares_within_the_advance_rate() {
    let (env, client, token) = setup();
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let asset = StellarAssetClient::new(&env, &token);
    asset.mint(&first, &1_000_000);
    asset.mint(&second, &1_000_000);

    // Junior capital first, so the senior advance-rate check passes for both deposits.
    let junior = Address::generate(&env);
    asset.mint(&junior, &10_000_000);
    client.deposit_tranche(&junior, &token, &TrancheClass::Junior, &10_000_000);

    client.deposit_tranche(&first, &token, &TrancheClass::Senior, &1_000_000);
    client.deposit_tranche(&second, &token, &TrancheClass::Senior, &1_000_000);

    let first_shares = client
        .get_position(&first, &token, &TrancheClass::Senior)
        .unwrap()
        .shares;
    let second_shares = client
        .get_position(&second, &token, &TrancheClass::Senior)
        .unwrap()
        .shares;

    assert_eq!(first_shares, second_shares);
}
