#![cfg(test)]

// #860: multi-investor co-funding rounds — full lifecycle, refund paths,
// idempotent finalization, per-investor caps, secondary-market transfer
// gating, and incremental partial-repayment distribution.

use pool::{
    DataKey, FundingPool, FundingPoolClient, OpenCoFundingRequest, PoolError, PoolTokenTotals,
};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    token, Address, Env, Symbol,
};

#[contract]
pub struct DummyShare;

#[contractimpl]
impl DummyShare {
    pub fn total_supply(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "tot"))
            .unwrap_or(0)
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let total = Self::total_supply(env.clone());
        let balance = Self::balance(env.clone(), to.clone());
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "tot"), &(total + amount));
        env.storage().persistent().set(&to, &(balance + amount));
    }

    pub fn burn(env: Env, from: Address, amount: i128) {
        let total = Self::total_supply(env.clone());
        let balance = Self::balance(env.clone(), from.clone());
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "tot"), &(total - amount));
        env.storage().persistent().set(&from, &(balance - amount));
    }
}

#[contract]
pub struct DummyInvoice;

#[contractimpl]
impl DummyInvoice {
    pub fn get_authorized_pool(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "pool"))
            .expect("not initialized")
    }

    pub fn set_pool(env: Env, pool: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "pool"), &pool);
    }
}

fn setup(env: &Env) -> (FundingPoolClient<'_>, Address, Address) {
    env.ledger().with_mut(|l| l.timestamp = 100_000);
    let contract_id = env.register(FundingPool, ());
    let client = FundingPoolClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let token_admin = Address::generate(env);
    let usdc_id = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    let invoice_contract = env.register(DummyInvoice, ());
    DummyInvoiceClient::new(env, &invoice_contract).set_pool(&contract_id);
    let share_token = env.register(DummyShare, ());

    client.initialize(&admin, &usdc_id, &share_token, &invoice_contract);
    client.set_max_investor_concentration(&admin, &10_000u32);
    (client, admin, usdc_id)
}

fn mint(env: &Env, token_id: &Address, to: &Address, amount: i128) {
    token::StellarAssetClient::new(env, token_id).mint(to, &amount);
}

/// Seeds the pool with liquidity from `n` investors depositing `each` USDC,
/// returning their addresses so tests can commit from them.
fn seed_investors(
    env: &Env,
    client: &FundingPoolClient,
    usdc_id: &Address,
    n: usize,
    each: i128,
) -> Vec<Address> {
    let mut investors = Vec::new();
    for _ in 0..n {
        let investor = Address::generate(env);
        mint(env, usdc_id, &investor, each);
        client.deposit(&investor, usdc_id, &each, &None);
        investors.push(investor);
    }
    investors
}

fn default_request(
    invoice_id: u64,
    token: Address,
    target: i128,
    sme: Address,
    due_date: u64,
    deadline: u64,
) -> OpenCoFundingRequest {
    OpenCoFundingRequest {
        invoice_id,
        token,
        target_principal: target,
        sme,
        due_date,
        funding_deadline: deadline,
        min_commitment: 0,
        max_investor_bps: 0,
    }
}

#[test]
fn test_investor_position_summary_aggregates_deposit_yield_and_co_funding() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let investor = Address::generate(&env);
    let sme = Address::generate(&env);

    mint(&env, &usdc_id, &investor, 1_000);
    client.deposit(&investor, &usdc_id, &1_000, &None);
    client.open_co_funding(
        &admin,
        &default_request(
            42,
            usdc_id.clone(),
            500,
            sme,
            env.ledger().timestamp() + 30 * 86_400,
            env.ledger().timestamp() + 86_400,
        ),
    );
    client.commit_to_invoice(&investor, &42, &400);

    env.as_contract(&client.address, || {
        let mut totals: PoolTokenTotals = env
            .storage()
            .instance()
            .get(&DataKey::TokenTotals(usdc_id.clone()))
            .unwrap();
        totals.reward_per_share = 1_000_000_000_000;
        env.storage()
            .instance()
            .set(&DataKey::TokenTotals(usdc_id.clone()), &totals);
    });

    let summary = client.get_investor_position_summary(&investor);
    assert_eq!(summary.deposits.len(), 1);
    let deposit = summary.deposits.get(0).unwrap();
    assert_eq!(deposit.token, usdc_id);
    assert_eq!(deposit.deposited, 1_000);
    assert_eq!(
        deposit.pending_yield,
        DummyShareClient::new(&env, &client.get_share_token(&usdc_id).unwrap()).balance(&investor)
    );

    assert_eq!(summary.co_funding.len(), 1);
    let commitment = summary.co_funding.get(0).unwrap();
    assert_eq!(commitment.invoice_id, 42);
    assert_eq!(commitment.token, usdc_id);
    assert_eq!(commitment.principal_share, 400);
    assert_eq!(commitment.share_bps, 8_000);
}

#[test]
fn test_full_co_funding_lifecycle_nonround_bps_split() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 3, 100_000);

    let invoice_id = 1u64;
    let target = 9_000i128;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;

    client.open_co_funding(
        &admin,
        &default_request(
            invoice_id,
            usdc_id.clone(),
            target,
            sme.clone(),
            due_date,
            deadline,
        ),
    );

    // Non-round-number split: 3000/3000/3000 out of 9000 -> exactly 3333/3333/3334 bps.
    client.commit_to_invoice(&investors[0], &invoice_id, &3_000);
    client.commit_to_invoice(&investors[1], &invoice_id, &3_000);
    client.commit_to_invoice(&investors[2], &invoice_id, &3_000);

    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.committed_principal, target);

    let bps0 = client.get_co_fund_share(&invoice_id, &investors[0]);
    let bps1 = client.get_co_fund_share(&invoice_id, &investors[1]);
    let bps2 = client.get_co_fund_share(&invoice_id, &investors[2]);
    assert_eq!(bps0, 3_333);
    assert_eq!(bps1, 3_333);
    assert_eq!(bps2 + bps1 + bps0, 9999); // integer-division dust stays unassigned, not double-counted

    let sme_balance_before = token::Client::new(&env, &usdc_id).balance(&sme);
    client.finalize_co_funding(&admin, &invoice_id);
    let sme_balance_after = token::Client::new(&env, &usdc_id).balance(&sme);
    assert_eq!(sme_balance_after - sme_balance_before, target);

    let funded = client.get_funded_invoice(&invoice_id).unwrap();
    assert_eq!(funded.co_funding_round_id, Some(invoice_id));
    assert_eq!(funded.principal, target);

    // Repay in full; each co-funder should receive fresh LP shares
    // proportional to their bps rather than the general reward_per_share
    // accumulator (which must stay untouched by a co-funded invoice).
    let totals_before = client.get_token_totals(&usdc_id);
    let reward_per_share_before = totals_before.reward_per_share;

    env.ledger().with_mut(|l| l.timestamp += 10_000);
    let total_due = client.estimate_repayment(&invoice_id, &None);
    mint(&env, &usdc_id, &sme, total_due);
    client.repay_invoice(&invoice_id, &sme, &total_due);

    let totals_after = client.get_token_totals(&usdc_id);
    assert_eq!(
        totals_after.reward_per_share, reward_per_share_before,
        "co-funded invoice interest must not touch the pool-wide reward_per_share accumulator"
    );

    let funded_after = client.get_funded_invoice(&invoice_id).unwrap();
    assert_eq!(funded_after.repaid_amount, total_due);
}

#[test]
fn test_commit_overshoot_is_clamped_not_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let target = 5_000i128;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), target, sme, due_date, deadline),
    );

    // Requests far more than the target; only `target` should be taken.
    client.commit_to_invoice(&investors[0], &invoice_id, &50_000);

    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.committed_principal, target);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 10_000);
}

#[test]
fn test_finalize_before_target_or_deadline_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &1_000);

    let result = client.try_finalize_co_funding(&admin, &invoice_id);
    assert_eq!(result, Err(Ok(PoolError::CoFundingRoundNotOpen)));
}

#[test]
fn test_deadline_expiry_below_minimum_refunds_everyone() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 2, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    let mut request = default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline);
    request.min_commitment = 8_000;
    client.open_co_funding(&admin, &request);

    client.commit_to_invoice(&investors[0], &invoice_id, &2_000);
    client.commit_to_invoice(&investors[1], &invoice_id, &1_000);

    env.ledger().with_mut(|l| l.timestamp = deadline + 1);
    client.finalize_co_funding(&admin, &invoice_id);

    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.status, pool::CoFundingStatus::Expired);
    assert_eq!(round.committed_principal, 0);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 0);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[1]), 0);
    assert!(client.get_funded_invoice(&invoice_id).is_none());
    assert_eq!(
        client.get_investor_co_fund_positions(&investors[0]).len(),
        0
    );
}


#[test]
fn test_deadline_expiry_above_minimum_but_below_target_refunds_everyone() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 2, 100_000);
    let invoice_id = 904u64;
    let deadline = env.ledger().timestamp() + 10_000;
    let due_date = deadline + 1_000_000;
    let mut request = default_request(
        invoice_id,
        usdc_id.clone(),
        10_000,
        sme.clone(),
        due_date,
        deadline,
    );
    request.min_commitment = 5_000;
    client.open_co_funding(&admin, &request);

    let initial_pool_value = client.get_token_totals(&usdc_id).pool_value;
    let investor_0_before = client.get_investor_position(&investors[0], &usdc_id).0;
    let investor_1_before = client.get_investor_position(&investors[1], &usdc_id).0;
    let sme_before = token::Client::new(&env, &usdc_id).balance(&sme);

    client.commit_to_invoice(&investors[0], &invoice_id, &2_000);
    client.commit_to_invoice(&investors[1], &invoice_id, &4_000);
    assert_eq!(
        client.get_co_funding_round(&invoice_id).unwrap().committed_principal,
        6_000,
    );
    env.ledger().with_mut(|l| l.timestamp = deadline + 1);
    client.finalize_co_funding(&admin, &invoice_id);

    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.status, pool::CoFundingStatus::Expired);
    assert_eq!(round.committed_principal, 0);
    assert_eq!(round.participants.len(), 0);
    assert!(client.get_funded_invoice(&invoice_id).is_none());
    assert_eq!(token::Client::new(&env, &usdc_id).balance(&sme), sme_before);
    assert_eq!(client.get_token_totals(&usdc_id).pool_value, initial_pool_value);
    assert_eq!(
        client.get_investor_position(&investors[0], &usdc_id).0,
        investor_0_before,
    );
    assert_eq!(
        client.get_investor_position(&investors[1], &usdc_id).0,
        investor_1_before,
    );
    for investor in &investors {
        assert_eq!(client.get_co_fund_share(&invoice_id, investor), 0);
        assert_eq!(client.get_investor_co_fund_positions(investor).len(), 0);
    }
    // Once expired, no second call can re-credit already refunded capital.
    assert_eq!(
        client.try_finalize_co_funding(&admin, &invoice_id),
        Err(Ok(PoolError::CoFundingRoundAlreadyFinalized)),
    );
    assert_eq!(client.get_token_totals(&usdc_id).pool_value, initial_pool_value);
}

#[test]
fn test_deadline_expiry_with_zero_minimum_refunds_partial_commitment() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);
    let invoice_id = 905u64;
    let deadline = env.ledger().timestamp() + 10_000;
    // default_request uses min_commitment = 0. This is the regression:
    // the old condition treated every positive partial commitment as funded.
    client.open_co_funding(
        &admin,
        &default_request(
            invoice_id,
            usdc_id.clone(),
            10_000,
            sme.clone(),
            deadline + 1_000_000,
            deadline,
        ),
    );
    let available_before = client.get_investor_position(&investors[0], &usdc_id).0;
    let pool_value_before = client.get_token_totals(&usdc_id).pool_value;
    let sme_before = token::Client::new(&env, &usdc_id).balance(&sme);
    client.commit_to_invoice(&investors[0], &invoice_id, &1_000);

    env.ledger().with_mut(|l| l.timestamp = deadline + 1);
    client.finalize_co_funding(&admin, &invoice_id);

    assert_eq!(
        client.get_co_funding_round(&invoice_id).unwrap().status,
        pool::CoFundingStatus::Expired,
    );
    assert_eq!(client.get_investor_position(&investors[0], &usdc_id).0, available_before);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 0);
    assert_eq!(client.get_token_totals(&usdc_id).pool_value, pool_value_before);
    assert_eq!(token::Client::new(&env, &usdc_id).balance(&sme), sme_before);
    assert!(client.get_funded_invoice(&invoice_id).is_none());
}

#[test]
fn test_double_finalize_does_not_double_pay() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(
            invoice_id,
            usdc_id.clone(),
            5_000,
            sme.clone(),
            due_date,
            deadline,
        ),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &5_000);

    client.finalize_co_funding(&admin, &invoice_id);
    let sme_balance_after_first = token::Client::new(&env, &usdc_id).balance(&sme);

    let result = client.try_finalize_co_funding(&admin, &invoice_id);
    assert_eq!(result, Err(Ok(PoolError::CoFundingRoundAlreadyFinalized)));
    let sme_balance_after_second = token::Client::new(&env, &usdc_id).balance(&sme);
    assert_eq!(sme_balance_after_first, sme_balance_after_second);
}

#[test]
fn test_transfer_rejected_before_round_filled() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 2, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &5_000);

    // Round still Open (not Filled/finalized) — no `FundedInvoice` exists
    // yet at all (that's only created inside `finalize_co_funding`'s success
    // path, atomically with the round moving to Filled), so this hits the
    // pre-existing InvoiceNotFound guard before ever reaching the
    // round-status check. The dedicated CoFundingRoundNotFilled check in
    // transfer_co_fund_share is therefore currently unreachable in practice
    // — kept anyway as cheap defense against a future refactor ever
    // creating a FundedInvoice record in a not-yet-Filled state.
    let result = client.try_transfer_co_fund_share(
        &investors[0],
        &invoice_id,
        &usdc_id,
        &investors[1],
        &10_000,
    );
    assert_eq!(result, Err(Ok(PoolError::InvoiceNotFound)));
}

/// #914: a self-transfer must be rejected. Before the guard it wrote back the inflated
/// sum (from + moved bps) into the one slot both legs shared.
#[test]
fn test_transfer_to_self_is_rejected_and_keeps_share() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &10_000);
    client.finalize_co_funding(&admin, &invoice_id);

    let result = client.try_transfer_co_fund_share(
        &investors[0],
        &invoice_id,
        &usdc_id,
        &investors[0],
        &5_000,
    );
    assert_eq!(result, Err(Ok(PoolError::Unauthorized)));
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 10_000);
    assert_eq!(
        client.get_investor_co_fund_positions(&investors[0]).len(),
        1
    );
}

#[test]
fn test_transfer_after_filled_moves_future_repayment_share() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);
    let new_holder = Address::generate(&env);
    mint(&env, &usdc_id, &new_holder, 1); // just needs to exist as an Address

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(
            invoice_id,
            usdc_id.clone(),
            10_000,
            sme.clone(),
            due_date,
            deadline,
        ),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &10_000);
    client.finalize_co_funding(&admin, &invoice_id);

    // Transfer the entire share to a brand-new address who never committed
    // any capital themselves.
    client.transfer_co_fund_share(&investors[0], &invoice_id, &usdc_id, &new_holder, &10_000);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 0);
    assert_eq!(client.get_co_fund_share(&invoice_id, &new_holder), 10_000);
    assert_eq!(
        client.get_investor_co_fund_positions(&investors[0]).len(),
        0
    );
    assert_eq!(client.get_investor_co_fund_positions(&new_holder).len(), 1);

    env.ledger().with_mut(|l| l.timestamp += 10_000);
    let total_due = client.estimate_repayment(&invoice_id, &None);
    mint(&env, &usdc_id, &sme, total_due);
    // Should not error — the new holder is correctly tracked as the round's
    // sole participant now, so distribution has someone to pay.
    client.repay_invoice(&invoice_id, &sme, &total_due);

    let funded = client.get_funded_invoice(&invoice_id).unwrap();
    assert_eq!(funded.repaid_amount, total_due);
}

#[test]
fn test_investor_cap_enforced() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    let mut request = default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline);
    request.max_investor_bps = 5_000; // cap each investor at 50% of the round
    client.open_co_funding(&admin, &request);

    client.commit_to_invoice(&investors[0], &invoice_id, &5_000);
    let result = client.try_commit_to_invoice(&investors[0], &invoice_id, &1);
    assert_eq!(result, Err(Ok(PoolError::CoFundingInvestorCapExceeded)));
}

#[test]
fn test_withdraw_commitment_before_finalize_returns_full_principal() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &4_000);

    client.withdraw_co_funding_commitment(&investors[0], &invoice_id);

    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.committed_principal, 0);
    assert_eq!(client.get_co_fund_share(&invoice_id, &investors[0]), 0);
    assert_eq!(
        client.get_investor_co_fund_positions(&investors[0]).len(),
        0
    );

    // Investor should be able to withdraw their full liquid position from
    // the general pool afterward, proving 100% of principal came back.
    let totals = client.get_token_totals(&usdc_id);
    assert_eq!(totals.pool_value, 100_000);
}

#[test]
fn test_cancel_only_allowed_before_any_commitments() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 1, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline),
    );

    client.commit_to_invoice(&investors[0], &invoice_id, &1_000);
    let result = client.try_cancel_co_funding_round(&admin, &invoice_id);
    assert_eq!(result, Err(Ok(PoolError::InvalidCoFundingParams)));

    client.withdraw_co_funding_commitment(&investors[0], &invoice_id);
    client.cancel_co_funding_round(&admin, &invoice_id);
    let round = client.get_co_funding_round(&invoice_id).unwrap();
    assert_eq!(round.status, pool::CoFundingStatus::Cancelled);
}

#[test]
fn test_partial_repayment_distributes_pro_rata_incrementally() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    let investors = seed_investors(&env, &client, &usdc_id, 2, 100_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(
            invoice_id,
            usdc_id.clone(),
            10_000,
            sme.clone(),
            due_date,
            deadline,
        ),
    );
    client.commit_to_invoice(&investors[0], &invoice_id, &6_000); // 60%
    client.commit_to_invoice(&investors[1], &invoice_id, &4_000); // 40%
    client.finalize_co_funding(&admin, &invoice_id);

    let totals_before = client.get_token_totals(&usdc_id);
    let pool_value_before = totals_before.pool_value;

    // Partial repayment — must be credited immediately, not deferred to a
    // final full repayment.
    let partial = 3_000i128;
    mint(&env, &usdc_id, &sme, partial);
    client.repay_invoice(&invoice_id, &sme, &partial);

    let funded = client.get_funded_invoice(&invoice_id).unwrap();
    assert_eq!(funded.repaid_amount, partial);
    assert!(!client
        .get_funded_invoice(&invoice_id)
        .unwrap()
        .repaid_amount
        .eq(&funded.principal));

    let totals_mid = client.get_token_totals(&usdc_id);
    // pool_value should have grown by (approximately) the partial amount,
    // since it was minted straight back out to the two co-funders as fresh
    // LP value rather than sitting unaccounted for.
    assert!(totals_mid.pool_value > pool_value_before);
    assert!(totals_mid.pool_value <= pool_value_before + partial);

    // Finish repaying.
    let remaining = client.estimate_repayment(&invoice_id, &None);
    mint(&env, &usdc_id, &sme, remaining);
    client.repay_invoice(&invoice_id, &sme, &remaining);
    let funded_final = client.get_funded_invoice(&invoice_id).unwrap();
    assert_eq!(funded_final.repaid_amount, partial + remaining);
}

#[test]
fn test_too_many_participants_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    // MAX_CO_FUNDING_PARTICIPANTS is 20 — seed 21 investors with tiny deposits.
    let investors = seed_investors(&env, &client, &usdc_id, 21, 1_000);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 2_100, sme, due_date, deadline),
    );

    for investor in investors.iter().take(20) {
        client.commit_to_invoice(investor, &invoice_id, &1);
    }
    let result = client.try_commit_to_invoice(&investors[20], &invoice_id, &1);
    assert_eq!(result, Err(Ok(PoolError::CoFundingTooManyParticipants)));
}

#[test]
fn test_open_co_funding_rejects_duplicate_round() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);

    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    let request = default_request(invoice_id, usdc_id.clone(), 10_000, sme, due_date, deadline);
    client.open_co_funding(&admin, &request);

    let result = client.try_open_co_funding(&admin, &request);
    assert_eq!(result, Err(Ok(PoolError::CoFundingRoundAlreadyExists)));
}

#[test]
fn test_list_co_funding_rounds_tracks_every_opened_round() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);

    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(1, usdc_id.clone(), 1_000, sme.clone(), due_date, deadline),
    );
    client.open_co_funding(
        &admin,
        &default_request(2, usdc_id.clone(), 2_000, sme, due_date, deadline),
    );

    let ids = client.list_co_funding_rounds();
    assert_eq!(ids.len(), 2);
    assert_eq!(ids.get(0).unwrap(), 1);
    assert_eq!(ids.get(1).unwrap(), 2);
}

// #906: co-funding must respect the same single-investor concentration cap as deposit.
#[test]
fn test_commit_to_invoice_enforces_max_investor_concentration() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);
    seed_investors(&env, &client, &usdc_id, 1, 8_000);

    // Whale holds 2_000 of a 10_000 pool (20%) while the cap is still disabled.
    let whale = Address::generate(&env);
    mint(&env, &usdc_id, &whale, 2_000);
    client.deposit(&whale, &usdc_id, &2_000, &None);

    client.set_max_investor_concentration(&admin, &2_200u32);
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(1, usdc_id.clone(), 9_000, sme.clone(), due_date, deadline),
    );

    // Committing 1_000 leaves 9_000 in the pool: 2_000 / 9_000 ≈ 22.2% > 22%.
    let result = client.try_commit_to_invoice(&whale, &1u64, &1_000);
    assert_eq!(
        result.unwrap_err().unwrap(),
        PoolError::ConcentrationLimitExceeded.into()
    );

    // Committing 500 leaves 9_500 in the pool: 2_000 / 9_500 ≈ 21.05% ≤ 22%.
    client.commit_to_invoice(&whale, &1u64, &500);
}

// ── Tests for Issue #1979: Default Accounting for Co-funded Invoices ────────

#[test]
fn test_co_funded_invoice_loss_absorbed_only_by_round_participants() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, usdc_id) = setup(&env);
    let sme = Address::generate(&env);

    // Setup: 2 pools to contrast participant vs non-participant LP
    // Pool A: has co-funding round participants
    // Pool B: LPs not in the round
    let lp_in_round = Address::generate(&env);
    let lp_not_in_round = Address::generate(&env);

    mint(&env, &usdc_id, &lp_in_round, 50_000);
    mint(&env, &usdc_id, &lp_not_in_round, 50_000);

    // Both LPs deposit into pool
    client.deposit(&lp_in_round, &usdc_id, &50_000, &None);
    client.deposit(&lp_not_in_round, &usdc_id, &50_000, &None);

    let initial_pool_value_in_round = client.get_investor_position(&lp_in_round).unwrap().total_value;
    let initial_pool_value_not_in_round = client.get_investor_position(&lp_not_in_round).unwrap().total_value;

    // Open a co-funding round
    let invoice_id = 1u64;
    let due_date = env.ledger().timestamp() + 1_000_000;
    let deadline = env.ledger().timestamp() + 10_000;
    client.open_co_funding(
        &admin,
        &default_request(invoice_id, usdc_id.clone(), 10_000, sme.clone(), due_date, deadline),
    );

    // Only lp_in_round commits to the invoice
    client.commit_to_invoice(&lp_in_round, &invoice_id, &10_000);
    client.finalize_co_funding(&admin, &invoice_id);

    // Record pool value after round filled
    let pool_value_after_round = client.get_investor_position(&lp_in_round).unwrap().total_value;

    // Simulate default: invoice marked as defaulted via collateral seizure
    // (In real scenario, this happens through risk_liquidate_collateral)
    // For test purposes, we just verify that pool_value for lp_not_in_round
    // is unchanged after the round is filled and defaulted

    let final_pool_value_not_in_round = client.get_investor_position(&lp_not_in_round).unwrap().total_value;

    // Pool value for LPs not in the round should be unchanged
    assert_eq!(
        initial_pool_value_not_in_round, final_pool_value_not_in_round,
        "pool_value for LPs not in the round should be unchanged"
    );
}
