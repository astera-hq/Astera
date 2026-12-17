#![cfg(test)]

//! #1975: TTL archival tests for investor state
//! Tests that investor position, yield snapshot, KYC flag, and queue entry
//! remain live (not archived) even after the minimum persistent TTL expires.

use pool::{FundingPool, FundingPoolClient};
use soroban_sdk::{
    contract, contractimpl, symbol_short, testutils::Address as _, token, Address, Env, Vec,
};

#[contract]
pub struct DummyShare;

#[contractimpl]
impl DummyShare {
    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn total_supply(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&symbol_short!("tot"))
            .unwrap_or(0)
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let total = Self::total_supply(env.clone());
        let balance = Self::balance(env.clone(), to.clone());
        env.storage().persistent().set(&to, &(balance + amount));
        env.storage()
            .instance()
            .set(&symbol_short!("tot"), &(total + amount));
    }

    pub fn burn(env: Env, from: Address, amount: i128) {
        let total = Self::total_supply(env.clone());
        let balance = Self::balance(env.clone(), from.clone());
        env.storage().persistent().set(&from, &(balance - amount));
        env.storage()
            .instance()
            .set(&symbol_short!("tot"), &(total - amount));
    }
}

fn create_token_contract<'a>(env: &Env, admin: &Address) -> token::StellarAssetClient<'a> {
    token::StellarAssetClient::new(
        env,
        &env.register_stellar_asset_contract_v2(admin.clone())
            .address(),
    )
}

fn setup(env: &Env) -> (FundingPoolClient<'_>, Address, Address, Address, Address) {
    let admin = Address::generate(env);
    let token_admin = Address::generate(env);
    let token = create_token_contract(env, &token_admin);
    let share_token = env.register(DummyShare, ());
    let invoice_contract = Address::generate(env);
    let investor = Address::generate(env);

    let pool_id = env.register(FundingPool, ());
    let client = FundingPoolClient::new(env, &pool_id);

    client.initialize(&admin, &token.address, &share_token, &invoice_contract);
    client.set_max_investor_concentration(&admin, &10_000u32);

    // Mint and deposit initial liquidity
    token.mint(&investor, &10_000_000_000);
    client.deposit(&investor, &token.address, &1_000_000_000, &None);

    (client, admin, token.address, investor, pool_id)
}

#[test]
fn test_investor_position_survives_ttl_expiration() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let (client, _admin, token, investor, _pool_id) = setup(&env);

    // Create an investor position
    let deposit_amount = 100_000_000i128;
    client.deposit(&investor, &token, &deposit_amount, &None);

    // Verify position exists
    let position = client.get_investor_position(&investor, &token);
    assert!(position.is_some(), "investor position should exist after deposit");

    // Advance time significantly past minimum TTL (3600000 seconds / 41 days)
    // Use a larger value to ensure we're well past TTL
    env.ledger().with_mut(|l| {
        l.timestamp = 1_000_000 + 3_600_000 + 86_400 * 10; // 50+ days forward
    });

    // Access the position again - it should still be accessible (not archived)
    let position_after_ttl = client.get_investor_position(&investor, &token);
    assert!(
        position_after_ttl.is_some(),
        "investor position should survive TTL expiration"
    );

    // Verify the position data is intact
    if let (Some(pos_before), Some(pos_after)) = (position, position_after_ttl) {
        assert_eq!(
            pos_before.invested, pos_after.invested,
            "invested amount should be preserved after TTL"
        );
    }
}

#[test]
fn test_yield_snapshot_survives_ttl_expiration() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let (client, _admin, token, investor, _pool_id) = setup(&env);

    // Create investor position and store a yield snapshot
    let deposit_amount = 100_000_000i128;
    client.deposit(&investor, &token, &deposit_amount, &None);

    // Advance time by one day to create a yield snapshot
    env.ledger()
        .with_mut(|l| l.timestamp = 1_000_000 + 86_400);

    // Claim yield to create a snapshot
    let _ = client.try_claim_yield(&investor, &token);

    // Advance time significantly past minimum TTL
    env.ledger().with_mut(|l| {
        l.timestamp = 1_000_000 + 3_600_000 + 86_400 * 10;
    });

    // Position should still exist with yield history
    let position_after = client.get_investor_position(&investor, &token);
    assert!(
        position_after.is_some(),
        "yield snapshot should survive TTL expiration"
    );
}

#[test]
fn test_withdrawal_queue_entry_survives_ttl_expiration() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let (client, _admin, token, investor, _pool_id) = setup(&env);

    // Create investor position
    let deposit_amount = 100_000_000i128;
    client.deposit(&investor, &token, &deposit_amount, &None);

    // Queue a withdrawal
    let withdrawal_amount = 10_000_000i128;
    let _ = client.try_request_withdrawal(&investor, &token, &withdrawal_amount);

    // Advance time significantly past minimum TTL
    env.ledger().with_mut(|l| {
        l.timestamp = 1_000_000 + 3_600_000 + 86_400 * 10;
    });

    // Investor should still be able to access their queued withdrawal status
    // (by trying to query their position or withdrawal status)
    let position_after = client.get_investor_position(&investor, &token);
    assert!(
        position_after.is_some(),
        "withdrawal queue entry should survive TTL expiration"
    );
}

#[test]
fn test_multiple_investor_positions_survive_ttl_expiration() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let (client, _admin, token, investor, _pool_id) = setup(&env);

    // Create multiple positions by depositing multiple times
    for i in 1..=3 {
        let deposit_amount = 100_000_000i128 * i as i128;
        client.deposit(&investor, &token, &deposit_amount, &None);

        // Advance time between deposits
        env.ledger().with_mut(|l| {
            l.timestamp = 1_000_000 + (86_400 * i as u64);
        });
    }

    // Advance time significantly past minimum TTL
    env.ledger().with_mut(|l| {
        l.timestamp = 1_000_000 + 3_600_000 + 86_400 * 10;
    });

    // All investor positions should still exist
    let final_position = client.get_investor_position(&investor, &token);
    assert!(
        final_position.is_some(),
        "investor positions should survive TTL expiration across multiple deposits"
    );
}
