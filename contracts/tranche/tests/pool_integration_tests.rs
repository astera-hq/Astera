#![cfg(test)]

//! #1934: the pool funds invoices from tranche capital and repays through the
//! waterfall. Tokens move for real: funding pays the SME, repayment is paid in.

use soroban_sdk::testutils::Address as _;
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
use soroban_sdk::{contract, contractimpl, Address, Env};
use tranche::state::{TrancheClass, TrancheConfig};
use tranche::{TrancheContract, TrancheContractClient};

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

struct Fixture {
    env: Env,
    client: TrancheContractClient<'static>,
    token: Address,
    pool: Address,
    sme: Address,
}

/// Tranche pool with 10,000,000 junior and 4,000,000 senior deposited, and the
/// pool caller set.
fn setup() -> Fixture {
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

    let pool = Address::generate(&env);
    client.set_pool_caller(&pool);

    let asset = StellarAssetClient::new(&env, &token);
    let junior = Address::generate(&env);
    let senior = Address::generate(&env);
    asset.mint(&junior, &10_000_000);
    asset.mint(&senior, &4_000_000);
    client.deposit_tranche(&junior, &token, &TrancheClass::Junior, &10_000_000);
    client.deposit_tranche(&senior, &token, &TrancheClass::Senior, &4_000_000);

    Fixture {
        sme: Address::generate(&env),
        env,
        client,
        token,
        pool,
    }
}

#[test]
fn funding_pays_the_sme_and_draws_on_both_tranches() {
    let f = setup();
    let token = TokenClient::new(&f.env, &f.token);
    let contract_before = token.balance(&f.client.address);

    let (senior, junior) = f
        .client
        .fund_invoice_to_sme(&f.token, &1, &f.sme, &1_000_000);

    // 8,000 bps senior advance rate
    assert_eq!(senior, 800_000);
    assert_eq!(junior, 200_000);
    assert_eq!(token.balance(&f.sme), 1_000_000);
    assert_eq!(token.balance(&f.client.address), contract_before - 1_000_000);
}

#[test]
fn repayment_is_paid_in_and_split_by_the_waterfall() {
    let f = setup();
    let token = TokenClient::new(&f.env, &f.token);
    f.client.fund_invoice_to_sme(&f.token, &2, &f.sme, &1_000_000);

    // The pool collects the repayment and forwards it to the tranche contract.
    StellarAssetClient::new(&f.env, &f.token).mint(&f.pool, &1_100_000);
    let contract_before = token.balance(&f.client.address);

    let (senior, junior) = f
        .client
        .repay_invoice_from_tranches(&f.token, &2, &1_100_000, &31_536_000);

    assert_eq!(senior + junior, 1_100_000);
    assert_eq!(token.balance(&f.client.address), contract_before + 1_100_000);
    assert_eq!(token.balance(&f.pool), 0);
}

#[test]
#[should_panic(expected = "pool caller not set")]
fn funding_is_refused_before_a_pool_caller_is_set() {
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

    client.fund_invoice_to_sme(&token, &3, &Address::generate(&env), &1_000);
}
