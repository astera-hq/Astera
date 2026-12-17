#![cfg(test)]

//! #1934 end-to-end: the pool funds an invoice from tranche capital, the SME is
//! paid, the SME repays through the pool, and the tranche waterfall splits the
//! repayment between senior and junior.

use pool::{FundingPool, FundingPoolClient};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Symbol,
};
use tranche::state::{TrancheClass, TrancheConfig};
use tranche::{TrancheContract, TrancheContractClient};

/// Mirror of the invoice record the pool decodes by field name.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct InvoiceRecord {
    pub owner: Address,
    pub amount: i128,
    pub due_date: u64,
    pub funded_amount: i128,
}

#[contract]
pub struct MockInvoice;

#[contractimpl]
impl MockInvoice {
    pub fn set_pool(env: Env, pool: Address) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "pool"), &pool);
    }

    pub fn set_invoice(env: Env, id: u64, record: InvoiceRecord) {
        env.storage().persistent().set(&id, &record);
    }

    pub fn get_authorized_pool(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&Symbol::new(&env, "pool"))
            .expect("pool not set")
    }

    pub fn get_invoice(env: Env, id: u64) -> InvoiceRecord {
        env.storage().persistent().get(&id).expect("invoice not set")
    }

    pub fn is_invoice_defaulted(_env: Env, _id: u64) -> bool {
        false
    }

    pub fn record_funding(env: Env, id: u64, amount: i128, _pool: Address) {
        let mut record: InvoiceRecord = env.storage().persistent().get(&id).expect("invoice not set");
        record.funded_amount += amount;
        env.storage().persistent().set(&id, &record);
    }

    pub fn mark_cancelled(_env: Env, _id: u64, _pool: Address) {}
}

/// Share token that accepts `mint`; the tests read positions from the tranche.
#[contract]
pub struct MockShare;

#[contractimpl]
impl MockShare {
    pub fn mint(_env: Env, _to: Address, _amount: i128) {}
}

const INVOICE_ID: u64 = 1;
const PRINCIPAL: i128 = 1_000_000;
const REPAYMENT: i128 = 1_100_000;

struct World {
    env: Env,
    pool: FundingPoolClient<'static>,
    tranche: TrancheContractClient<'static>,
    invoice: MockInvoiceClient<'static>,
    usdc: Address,
    tranche_id: Address,
    admin: Address,
    sme: Address,
    due_date: u64,
}

fn setup() -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 100_000);

    let admin = Address::generate(&env);
    let usdc = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();

    let invoice_id = env.register(MockInvoice, ());
    let invoice = MockInvoiceClient::new(&env, &invoice_id);
    let pool_id = env.register(FundingPool, ());
    invoice.set_pool(&pool_id);
    let pool_share = env.register(MockShare, ());

    let pool = FundingPoolClient::new(&env, &pool_id);
    pool.initialize(&admin, &usdc, &pool_share, &invoice_id);
    pool.set_max_investor_concentration(&admin, &10_000u32);

    let tranche_id = env.register(TrancheContract, ());
    let tranche = TrancheContractClient::new(&env, &tranche_id);
    let config = TrancheConfig {
        senior_target_yield_bps: 1_000,
        senior_advance_rate_bps: 8_000,
        junior_first_loss_bps: 10_000,
    };
    tranche.initialize(
        &admin,
        &usdc,
        &env.register(MockShare, ()),
        &env.register(MockShare, ()),
        &config,
    );
    tranche.set_pool_caller(&pool_id);
    pool.set_tranche_contract(&admin, &tranche_id);

    let asset = StellarAssetClient::new(&env, &usdc);
    let junior_lp = Address::generate(&env);
    let senior_lp = Address::generate(&env);
    asset.mint(&junior_lp, &10_000_000);
    asset.mint(&senior_lp, &4_000_000);
    tranche.deposit_tranche(&junior_lp, &usdc, &TrancheClass::Junior, &10_000_000);
    tranche.deposit_tranche(&senior_lp, &usdc, &TrancheClass::Senior, &4_000_000);

    let sme = Address::generate(&env);
    let due_date = 100_000 + 30 * 86_400;
    invoice.set_invoice(
        &INVOICE_ID,
        &InvoiceRecord {
            owner: sme.clone(),
            amount: PRINCIPAL,
            due_date,
            funded_amount: 0,
        },
    );

    World {
        env,
        pool,
        tranche,
        invoice,
        usdc,
        tranche_id,
        admin,
        sme,
        due_date,
    }
}

#[test]
fn tranche_funded_invoice_is_paid_out_and_repaid_through_the_waterfall() {
    let w = setup();
    let usdc = TokenClient::new(&w.env, &w.usdc);
    let tranche_before = usdc.balance(&w.tranche_id);

    w.pool
        .fund_invoice_via_tranches(&w.admin, &INVOICE_ID, &PRINCIPAL, &w.sme, &w.due_date, &w.usdc);

    // The SME receives the principal from tranche capital.
    assert_eq!(usdc.balance(&w.sme), PRINCIPAL);
    assert_eq!(usdc.balance(&w.tranche_id), tranche_before - PRINCIPAL);
    // The pool's own record of the invoice reflects the funding.
    assert_eq!(w.invoice.get_invoice(&INVOICE_ID).funded_amount, PRINCIPAL);

    // The SME repays principal plus yield through the pool.
    StellarAssetClient::new(&w.env, &w.usdc).mint(&w.sme, &REPAYMENT);
    w.pool.repay_invoice(&INVOICE_ID, &w.sme, &REPAYMENT);

    // The repayment lands in the tranche contract and is split by the waterfall.
    assert_eq!(usdc.balance(&w.tranche_id), tranche_before + REPAYMENT - PRINCIPAL);
    let senior = w.tranche.get_totals(&w.usdc, &TrancheClass::Senior).earned;
    let junior = w.tranche.get_totals(&w.usdc, &TrancheClass::Junior).earned;
    assert_eq!(senior + junior, REPAYMENT);
}

#[test]
fn funding_by_a_non_admin_is_rejected() {
    let w = setup();
    let stranger = Address::generate(&w.env);

    let result = w.pool.try_fund_invoice_via_tranches(
        &stranger,
        &INVOICE_ID,
        &PRINCIPAL,
        &w.sme,
        &w.due_date,
        &w.usdc,
    );

    assert!(result.is_err());
    assert_eq!(TokenClient::new(&w.env, &w.usdc).balance(&w.sme), 0);
}

#[test]
fn funding_more_than_the_invoice_face_is_rejected() {
    let w = setup();

    let result = w.pool.try_fund_invoice_via_tranches(
        &w.admin,
        &INVOICE_ID,
        &(PRINCIPAL + 1),
        &w.sme,
        &w.due_date,
        &w.usdc,
    );

    assert!(result.is_err());
}

#[test]
fn a_partial_repayment_is_rejected_on_the_tranche_route() {
    let w = setup();
    w.pool
        .fund_invoice_via_tranches(&w.admin, &INVOICE_ID, &PRINCIPAL, &w.sme, &w.due_date, &w.usdc);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&w.sme, &(PRINCIPAL / 2));

    let result = w.pool.try_repay_invoice(&INVOICE_ID, &w.sme, &(PRINCIPAL / 2));

    assert!(result.is_err());
    assert_eq!(TokenClient::new(&w.env, &w.usdc).balance(&w.sme), PRINCIPAL / 2);
}

#[test]
fn an_invoice_cannot_be_tranche_funded_twice() {
    let w = setup();
    w.pool
        .fund_invoice_via_tranches(&w.admin, &INVOICE_ID, &PRINCIPAL, &w.sme, &w.due_date, &w.usdc);

    let second = w.pool.try_fund_invoice_via_tranches(
        &w.admin,
        &INVOICE_ID,
        &PRINCIPAL,
        &w.sme,
        &w.due_date,
        &w.usdc,
    );

    assert!(second.is_err());
    let _ = w.tranche_id;
}
