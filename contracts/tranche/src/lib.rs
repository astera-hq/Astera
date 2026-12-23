#![no_std]

pub mod deposit;
pub mod errors;
pub mod events;
pub mod funding;
pub mod math;
pub mod repayment;
pub mod state;
pub mod withdraw;

use errors::TrancheError;
use events::{CONFIG, EVT, OPENED};
use state::{DataKey, TrancheAccounting, TrancheClass, TrancheConfig, TranchePool};

use soroban_sdk::{contract, contractimpl, panic_with_error, token, Address, Env};

const REENTRANCY_GUARD: u64 = 1;

// TWL bumping: the shared contract/pool state lives in instance storage.
// Per-investor positions and invoice exposures use persistent storage and
// are extended independently so their TTLs don't depend on instance size.
const LEDGERS_PER_DAY: u32 = 17_280;
const INSTANCE_LIFETIME_THRESHOLD: u32 = LEDGERS_PER_DAY * 7; // bump once TTL drops below ~7 days
const INSTANCE_BUMP_AMOUNT: u32 = LEDGERS_PER_DAY * 30; // restore TTL to ~30 days
pub(crate) const PERSISTENT_TTL_THRESHOLD: u32 = LEDGERS_PER_DAY * 7;
pub(crate) const PERSISTENT_BUMP_AMOUNT: u32 = LEDGERS_PER_DAY * 30;

#[contract]
pub struct TrancheContract;

#[contractimpl]
impl TrancheContract {
    pub fn propose_upgrade(env: Env, admin: Address, wasm_hash: soroban_sdk::BytesN<32>) {
        admin.require_auth();
        
        env.storage().instance().set(&DataKey::ProposedWasmHash, &wasm_hash);
        env.storage().instance().set(&DataKey::UpgradeScheduledAt, &env.ledger().timestamp());
        env.events().publish((soroban_sdk::symbol_short!("upg_prop"),), (admin, env.ledger().timestamp()));
    }

    pub fn cancel_upgrade(env: Env, admin: Address) {
        admin.require_auth();
        
        env.storage().instance().remove(&DataKey::ProposedWasmHash);
        env.storage().instance().remove(&DataKey::UpgradeScheduledAt);
        env.events().publish((soroban_sdk::symbol_short!("upg_cncl"),), admin);
    }

    pub fn execute_upgrade(env: Env, admin: Address) {
        admin.require_auth();
        
        let scheduled_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeScheduledAt)
            .unwrap_or_else(|| panic!("no upgrade proposed"));
        let now = env.ledger().timestamp();
        if now < scheduled_at + 24 * 60 * 60 {
            panic!("upgrade timelock not expired");
        }
        let wasm_hash: soroban_sdk::BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::ProposedWasmHash)
            .unwrap_or_else(|| panic!("no upgrade proposed"));
        env.storage().instance().remove(&DataKey::ProposedWasmHash);
        env.storage().instance().remove(&DataKey::UpgradeScheduledAt);
        env.deployer().update_current_contract_wasm(wasm_hash);
        env.events().publish((soroban_sdk::symbol_short!("upgraded"),), (admin, now));
    }

    fn non_reentrant_start(env: &Env) {
        if env.storage().instance().has(&DataKey::NonReentrantKey) {
            panic_with_error!(env, TrancheError::ReentrancyDetected);
        }
        env.storage()
            .instance()
            .set(&DataKey::NonReentrantKey, &REENTRANCY_GUARD);
    }

    fn non_reentrant_end(env: &Env) {
        env.storage().instance().remove(&DataKey::NonReentrantKey);
    }

    /// Extend the TTL of the instance storage entry holding all of the
    /// contract's state. Must be called by every entrypoint that reads or
    /// writes pool/position/exposure data so archived entries can never be
    /// read back as default values. (#1308)
    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
    }

    /// Require authorization from the stored admin, panicking with the typed
    /// `NotInitialized` error when no admin has been set.
    fn require_admin_auth(env: &Env) {
        let admin = Self::get_admin(env.clone()).unwrap_or_else(|e| panic_with_error!(env, e));
        admin.require_auth();
    }

    /// Persist a pool together with its `TrancheEnabled` flag. Both
    /// pool-creation paths (`initialize` and `open_tranche_for_token`) go
    /// through here so a live pool can never report
    /// `is_tranche_enabled == false`. (#1295)
    fn store_enabled_pool(env: &Env, token: &Address, pool: &TranchePool) {
        env.storage()
            .instance()
            .set(&DataKey::Pool(token.clone()), pool);
        env.storage()
            .instance()
            .set(&DataKey::TrancheEnabled(token.clone()), &true);
    }

    fn require_not_paused(env: &Env) {
        if env
            .storage()
            .instance()
            .get::<DataKey, bool>(&DataKey::Paused)
            .unwrap_or(false)
        {
            panic_with_error!(env, TrancheError::ContractPaused);
        }
    }

    pub fn initialize(
        env: Env,
        admin: Address,
        token: Address,
        senior_share_token: Address,
        junior_share_token: Address,
        config: TrancheConfig,
    ) {
        Self::bump_instance(&env);

        if env.storage().instance().has(&DataKey::Admin) {
            panic_with_error!(&env, TrancheError::AlreadyInitialized);
        }

        Self::validate_share_tokens(&env, &senior_share_token, &junior_share_token);

        admin.require_auth();
        Self::validate_config(&env, &config);

        env.storage().instance().set(&DataKey::Admin, &admin);

        let pool = TranchePool {
            token: token.clone(),
            senior_share_token,
            junior_share_token,
            config,
            senior: TrancheAccounting::default(),
            junior: TrancheAccounting::default(),
        };

        Self::store_enabled_pool(&env, &token, &pool);
    }

    pub fn get_pool(env: Env, token: Address) -> TranchePool {
        env.storage()
            .instance()
            .get(&DataKey::Pool(token))
            .unwrap_or_else(|| panic_with_error!(&env, TrancheError::PoolNotFound))
    }

    pub fn get_admin(env: Env) -> Result<Address, TrancheError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(TrancheError::NotInitialized)
    }

    pub fn get_config(env: Env, token: Address) -> TrancheConfig {
        let pool = Self::get_pool(env, token);
        pool.config
    }

    pub fn get_totals(env: Env, token: Address, tranche: TrancheClass) -> TrancheAccounting {
        let pool = Self::get_pool(env, token);

        match tranche {
            TrancheClass::Senior => pool.senior,
            TrancheClass::Junior => pool.junior,
        }
    }

    pub fn deposit_tranche(
        env: Env,
        investor: Address,
        token: Address,
        tranche: TrancheClass,
        amount: i128,
    ) {
        Self::bump_instance(&env);
        Self::require_not_paused(&env);
        Self::non_reentrant_start(&env);
        deposit::deposit(&env, investor, token, tranche, amount);
        Self::non_reentrant_end(&env);
    }

    pub fn withdraw_tranche(
        env: Env,
        investor: Address,
        token: Address,
        tranche: TrancheClass,
        amount: i128,
    ) {
        Self::bump_instance(&env);
        Self::require_not_paused(&env);
        Self::non_reentrant_start(&env);
        withdraw::withdraw(&env, investor, token, tranche, amount);
        Self::non_reentrant_end(&env);
    }

    pub fn get_position(
        env: Env,
        investor: Address,
        token: Address,
        tranche: TrancheClass,
    ) -> Option<state::InvestorPosition> {
        let key = DataKey::Investor(investor, token, tranche);
        let position = env.storage().persistent().get(&key);
        if position.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
        }
        position
    }

    /// Previews how much more the senior tranche can accept before a deposit
    /// would revert with `AdvanceRateExceeded`.
    pub fn get_advance_rate_headroom(env: Env, token: Address) -> i128 {
        let pool = Self::get_pool(env, token);

        let rate_bps = pool.config.senior_advance_rate_bps as i128;
        if rate_bps >= 10_000 {
            return i128::MAX;
        }

        let senior = pool.senior.deposited;
        let junior = pool.junior.deposited;

        // Largest `amount` such that:
        //   senior + amount <= rate_bps * (junior + senior + amount) / 10_000
        //
        // Use checked arithmetic so that a very large deposit base does not
        // cause an overflow panic (overflow-checks = true in the test/debug
        // profile).  If either multiplication overflows the capacity available
        // is effectively unlimited, so we return i128::MAX consistent with the
        // rate_bps >= 10_000 fast-path above.
        let junior_term = match rate_bps.checked_mul(junior) {
            Some(v) => v,
            None => return i128::MAX,
        };
        let senior_term = match (10_000 - rate_bps).checked_mul(senior) {
            Some(v) => v,
            None => return i128::MAX,
        };
        let numerator = match junior_term.checked_sub(senior_term) {
            Some(v) => v,
            None => return 0,
        };
        if numerator <= 0 {
            return 0;
        }

        numerator / (10_000 - rate_bps)
    }

    fn validate_config(env: &Env, config: &TrancheConfig) {
        if config.senior_target_yield_bps > 10_000
            || config.senior_advance_rate_bps > 10_000
            || config.junior_first_loss_bps > 10_000
        {
            panic_with_error!(env, TrancheError::InvalidAmount);
        }
    }

    /// The senior and junior classes must be tracked by *different* share
    /// tokens. If both point at the same address, `deposit` mints and
    /// `withdraw` burns against one token for both classes, so senior and
    /// junior holders end up sharing a single fungible claim and the
    /// waterfall's seniority guarantee is gone. (#1303)
    fn validate_share_tokens(
        env: &Env,
        senior_share_token: &Address,
        junior_share_token: &Address,
    ) {
        if senior_share_token == junior_share_token {
            panic_with_error!(env, TrancheError::InvalidShareTokens);
        }
    }

    pub fn set_tranche_config(
        env: Env,
        admin: Address,
        token: Address,
        senior_target_yield_bps: u32,
        senior_advance_rate_bps: u32,
        junior_first_loss_bps: u32,
    ) -> Result<(), TrancheError> {
        Self::bump_instance(&env);

        admin.require_auth();

        let stored_admin = Self::get_admin(env.clone())?;
        if admin != stored_admin {
            panic_with_error!(&env, TrancheError::Unauthorized);
        }

        let config = TrancheConfig {
            senior_target_yield_bps,
            senior_advance_rate_bps,
            junior_first_loss_bps,
        };
        Self::validate_config(&env, &config);

        let mut pool = Self::get_pool(env.clone(), token.clone());
        pool.config = config;

        env.storage()
            .instance()
            .set(&DataKey::Pool(token.clone()), &pool);

        env.events().publish(
            (EVT, CONFIG),
            (
                token,
                senior_target_yield_bps,
                senior_advance_rate_bps,
                junior_first_loss_bps,
            ),
        );

        Ok(())
    }

    pub fn open_tranche_for_token(
        env: Env,
        admin: Address,
        token: Address,
        senior_share_token: Address,
        junior_share_token: Address,
        config: TrancheConfig,
    ) -> Result<(), TrancheError> {
        Self::bump_instance(&env);

        admin.require_auth();

        let stored_admin = Self::get_admin(env.clone())?;
        if admin != stored_admin {
            panic_with_error!(&env, TrancheError::Unauthorized);
        }

        Self::validate_config(&env, &config);
        Self::validate_share_tokens(&env, &senior_share_token, &junior_share_token);

        let pool = if let Some(existing) = env
            .storage()
            .instance()
            .get::<DataKey, TranchePool>(&DataKey::Pool(token.clone()))
        {
            let mut p = existing;
            p.senior_share_token = senior_share_token;
            p.junior_share_token = junior_share_token;
            p.config = config;
            p
        } else {
            TranchePool {
                token: token.clone(),
                senior_share_token,
                junior_share_token,
                config,
                senior: TrancheAccounting::default(),
                junior: TrancheAccounting::default(),
            }
        };

        Self::store_enabled_pool(&env, &token, &pool);

        env.events().publish(
            (EVT, OPENED),
            (
                token,
                config.senior_target_yield_bps,
                config.senior_advance_rate_bps,
                config.junior_first_loss_bps,
            ),
        );
        Ok(())
    }

    pub fn is_tranche_enabled(env: Env, token: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::TrancheEnabled(token))
            .unwrap_or(false)
    }

    pub fn fund_invoice_from_tranches(
        env: Env,
        token: Address,
        invoice_id: u64,
        total_amount: i128,
    ) -> (i128, i128) {
        Self::bump_instance(&env);
        Self::require_not_paused(&env);
        Self::require_admin_auth(&env);
        Self::non_reentrant_start(&env);
        let result = funding::fund_invoice_from_tranches(&env, token, invoice_id, total_amount);
        Self::non_reentrant_end(&env);
        (result.senior_amount, result.junior_amount)
    }

    /// Set the pool contract that may fund invoices and receive repayments (#1934). Admin only.
    pub fn set_pool_caller(env: Env, caller: Address) {
        Self::bump_instance(&env);
        Self::require_admin_auth(&env);
        env.storage().instance().set(&DataKey::PoolCaller, &caller);
    }

    /// The configured pool caller. Panics if none is set.
    fn pool_caller(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::PoolCaller)
            .unwrap_or_else(|| panic!("pool caller not set"))
    }

    /// Fund an invoice from tranche capital and send the principal to the SME (#1934).
    /// Only the pool caller may call this. Returns (senior, junior) amounts drawn.
    pub fn fund_invoice_to_sme(
        env: Env,
        token: Address,
        invoice_id: u64,
        sme: Address,
        total_amount: i128,
    ) -> (i128, i128) {
        Self::bump_instance(&env);
        Self::require_not_paused(&env);
        Self::pool_caller(&env).require_auth();
        Self::non_reentrant_start(&env);
        let split = funding::fund_invoice_from_tranches(&env, token.clone(), invoice_id, total_amount);
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &sme, &total_amount);
        Self::non_reentrant_end(&env);
        (split.senior_amount, split.junior_amount)
    }

    /// Repay a tranche-funded invoice (#1934). The pool caller pays `total_due` into
    /// the tranche contract and the waterfall splits it between senior and junior.
    /// Returns (senior, junior) amounts earned.
    pub fn repay_invoice_from_tranches(
        env: Env,
        token: Address,
        invoice_id: u64,
        total_due: i128,
        elapsed_secs: u64,
    ) -> (i128, i128) {
        Self::bump_instance(&env);
        Self::require_not_paused(&env);
        let payer = Self::pool_caller(&env);
        payer.require_auth();
        Self::non_reentrant_start(&env);
        token::Client::new(&env, &token).transfer(&payer, &env.current_contract_address(), &total_due);
        let (senior, junior) =
            repayment::distribute_waterfall_repayment(&env, token, invoice_id, total_due, elapsed_secs);
        Self::non_reentrant_end(&env);
        (senior, junior)
    }
}
