#![no_std]

// === AUTHORIZED CALLERS ===
// - Admin: initialize(), set_pool(), set_borrow_reward_bps(),
//   set_deposit_reward_bps(), pause()/unpause()
// - Referee (new user): register()
// - Pool contract: record_activity()
// - Referrer: claim_rewards()
// - Anyone: read-only view functions (get_stats, get_referrer, get_pending_reward,
//   get_top_referrers)
//
// #799: on-chain referral program. A referee names their referrer once via
// register(). The pool contract calls record_activity() whenever it
// realizes a fee attributable to a referred user (a repaid invoice's
// factoring fee, or — once the pool has a yield fee to share — a deposit),
// which both activates the referral (counted once) and credits the
// referrer's pending reward. Referrers withdraw accrued rewards via
// claim_rewards(); the pool contract is responsible for actually
// transferring each reward amount to this contract at the moment it's
// credited (see record_activity's return value).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, token,
    Address, Env, Symbol, Vec,
};

const LEDGERS_PER_DAY: u32 = 17_280;
const INSTANCE_BUMP_AMOUNT: u32 = LEDGERS_PER_DAY * 30;
const INSTANCE_LIFETIME_THRESHOLD: u32 = LEDGERS_PER_DAY * 7;
const REGISTRY_TTL: u32 = LEDGERS_PER_DAY * 365;

const BPS_DENOM: i128 = 10_000;
const MAX_BPS: u32 = 10_000;
/// Referee borrows: referrer earns 5% of factoring fees from their invoices.
const DEFAULT_BORROW_REWARD_BPS: u32 = 500;
/// Referee deposits: referrer earns 10% of the yield fee from their deposits.
const DEFAULT_DEPOSIT_REWARD_BPS: u32 = 1_000;
/// #943: number of top referrers tracked for get_top_referrers(). A referrer
/// only needs to be tracked here once their referral_count exceeds the
/// current lowest-ranked tracked entry.
const MAX_LEADERBOARD_SIZE: u32 = 25;

const EVT: Symbol = symbol_short!("REFERRAL");

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ReferralError {
    AlreadyInitialized = 0,
    Unauthorized = 1,
    AlreadyRegistered = 2,
    SelfReferral = 3,
    InvalidBps = 4,
    ContractPaused = 5,
    // #1042: a `*_via_ac` entrypoint was called but no `access_control`
    // contract has been configured via `set_access_control` yet.
    AccessControlNotConfigured = 6,
    InvalidRewardCap = 7,
    RewardOverflow = 8,
    ReferralCycle = 9,
    InvalidActivityKind = 10,
    NotInitialized = 11,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ReferralStats {
    pub referrer: Address,
    pub referral_count: u32,
}

/// #943: one row of the get_top_referrers() leaderboard.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct LeaderboardEntry {
    pub referrer: Address,
    pub referral_count: u32,
}

#[contracttype]
pub enum DataKey {
    ProposedWasmHash,
    UpgradeScheduledAt,
    Admin,
    Pool,
    Initialized,
    Paused,
    BorrowRewardBps,
    DepositRewardBps,
    /// referee -> referrer
    Referrer(Address),
    /// referee -> has earned at least one reward yet (locks referrer, and
    /// gates the one-time ReferralCount increment)
    Activated(Address),
    /// (referrer, token) -> unclaimed reward balance
    PendingReward(Address, Address),
    /// Maximum lifetime reward for one referee, denominated in token base units.
    LifetimeRewardCap(Address),
    /// (referee, token) -> total reward credited over the referee's lifetime.
    RefereeRewardAccrued(Address, Address),
    /// referrer -> number of referees who have completed a qualifying
    /// activity
    ReferralCount(Address),
    /// #943: descending-sorted leaderboard of the top MAX_LEADERBOARD_SIZE
    /// referrers by referral_count.
    TopReferrers,
    /// #1042: multisig trust anchor. Additive — untouched, this stays unset
    /// and every admin-gated entrypoint above works exactly as before.
    AccessControl,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

fn require_not_paused(env: &Env) {
    if env
        .storage()
        .instance()
        .get::<DataKey, bool>(&DataKey::Paused)
        .unwrap_or(false)
    {
        panic_with_error!(env, ReferralError::ContractPaused);
    }
}

/// #943: keep the on-chain leaderboard current whenever a referrer's
/// referral_count changes. Referrers outside the tracked top
/// MAX_LEADERBOARD_SIZE are left untouched to avoid unbounded storage
/// growth from a naive "record every referrer" approach.
fn update_leaderboard(env: &Env, referrer: &Address, new_count: u32) {
    let mut board: Vec<LeaderboardEntry> = env
        .storage()
        .persistent()
        .get(&DataKey::TopReferrers)
        .unwrap_or(Vec::new(env));

    let mut existing_idx: Option<u32> = None;
    for i in 0..board.len() {
        if &board.get(i).unwrap().referrer == referrer {
            existing_idx = Some(i);
            break;
        }
    }

    let entry = LeaderboardEntry {
        referrer: referrer.clone(),
        referral_count: new_count,
    };

    if let Some(i) = existing_idx {
        board.remove(i);
    } else if board.len() == MAX_LEADERBOARD_SIZE {
        if new_count <= board.get(board.len() - 1).unwrap().referral_count {
            return;
        }
        board.pop_back();
    }

    let mut insert_at = 0;
    while insert_at < board.len() && board.get(insert_at).unwrap().referral_count >= new_count {
        insert_at += 1;
    }
    if insert_at >= MAX_LEADERBOARD_SIZE {
        return;
    }

    let old_len = board.len();
    board.push_back(entry.clone());
    for i in (insert_at..old_len).rev() {
        board.set(i + 1, board.get(i).unwrap());
    }
    board.set(insert_at, entry);

    env.storage()
        .persistent()
        .set(&DataKey::TopReferrers, &board);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::TopReferrers, REGISTRY_TTL, REGISTRY_TTL);
}

fn require_admin(env: &Env, admin: &Address) {
    let stored_admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .unwrap_or_else(|| panic_with_error!(&env, ReferralError::NotInitialized));
    if admin != &stored_admin {
        panic_with_error!(env, ReferralError::Unauthorized);
    }
}

fn require_access_control(env: &Env, caller: &Address) {
    let configured: Address = env
        .storage()
        .instance()
        .get(&DataKey::AccessControl)
        .unwrap_or_else(|| panic_with_error!(env, ReferralError::AccessControlNotConfigured));
    if caller != &configured {
        panic_with_error!(env, ReferralError::Unauthorized);
    }
}

#[contract]
pub struct ReferralContract;

#[contractimpl]
impl ReferralContract {
    pub fn propose_upgrade(env: Env, admin: Address, wasm_hash: soroban_sdk::BytesN<32>) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::ProposedWasmHash, &wasm_hash);
        env.storage().instance().set(&DataKey::UpgradeScheduledAt, &env.ledger().timestamp());
        env.events().publish((soroban_sdk::symbol_short!("upg_prop"),), (admin, env.ledger().timestamp()));
    }

    pub fn cancel_upgrade(env: Env, admin: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage().instance().remove(&DataKey::ProposedWasmHash);
        env.storage().instance().remove(&DataKey::UpgradeScheduledAt);
        env.events().publish((soroban_sdk::symbol_short!("upg_cncl"),), admin);
    }

    pub fn execute_upgrade(env: Env, admin: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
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

    pub fn initialize(env: Env, admin: Address, pool: Address) {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Initialized) {
            panic_with_error!(&env, ReferralError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Pool, &pool);
        env.storage().instance().set(&DataKey::Initialized, &true);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage()
            .instance()
            .set(&DataKey::BorrowRewardBps, &DEFAULT_BORROW_REWARD_BPS);
        env.storage()
            .instance()
            .set(&DataKey::DepositRewardBps, &DEFAULT_DEPOSIT_REWARD_BPS);
        bump_instance(&env);
    }

    pub fn pause(env: Env, admin: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &true);
        bump_instance(&env);
        env.events().publish((EVT, symbol_short!("paused")), admin);
    }

    pub fn unpause(env: Env, admin: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("unpaused")), admin);
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get::<DataKey, bool>(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Update the pool contract address authorized to call record_activity().
    pub fn set_pool(env: Env, admin: Address, pool: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Pool, &pool);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("pool_set")), (admin, pool));
    }

    pub fn get_pool(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Pool)
            .unwrap_or_else(|| panic_with_error!(&env, ReferralError::NotInitialized))
    }

    /// Admin-configurable share (bps) of the factoring fee a referrer earns
    /// when their referee's invoice is repaid.
    pub fn set_borrow_reward_bps(env: Env, admin: Address, bps: u32) {
        admin.require_auth();
        require_admin(&env, &admin);
        if bps > MAX_BPS {
            panic_with_error!(&env, ReferralError::InvalidBps);
        }
        env.storage()
            .instance()
            .set(&DataKey::BorrowRewardBps, &bps);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("brw_bps")), (admin, bps));
    }

    /// Admin-configurable share (bps) of the yield fee a referrer earns
    /// from their referee's deposits.
    pub fn set_deposit_reward_bps(env: Env, admin: Address, bps: u32) {
        admin.require_auth();
        require_admin(&env, &admin);
        if bps > MAX_BPS {
            panic_with_error!(&env, ReferralError::InvalidBps);
        }
        env.storage()
            .instance()
            .set(&DataKey::DepositRewardBps, &bps);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("dep_bps")), (admin, bps));
    }

    /// Set the maximum lifetime reward credited for each referee in `token` units.
    /// A zero cap disables referral rewards for that token. Caps are required
    /// before rewards can accrue, so an unconfigured token cannot create an
    /// unbounded referral liability.
    pub fn set_lifetime_reward_cap(env: Env, admin: Address, token: Address, cap: i128) {
        admin.require_auth();
        require_admin(&env, &admin);
        if cap < 0 {
            panic_with_error!(&env, ReferralError::InvalidRewardCap);
        }
        let key = DataKey::LifetimeRewardCap(token.clone());
        env.storage().persistent().set(&key, &cap);
        env.storage()
            .persistent()
            .extend_ttl(&key, REGISTRY_TTL, REGISTRY_TTL);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("rew_cap")), (token, cap));
    }

    pub fn get_lifetime_reward_cap(env: Env, token: Address) -> Option<i128> {
        env.storage()
            .persistent()
            .get(&DataKey::LifetimeRewardCap(token))
    }

    // #1042: multisig admin path, additive to the legacy single-admin
    // functions above — see access_control/src/lib.rs for the full
    // propose/approve/execute lifecycle. `set_access_control` bootstraps
    // the trust anchor (still gated by the legacy admin key); every
    // `*_via_ac` entrypoint below then trusts only calls that carry the
    // configured `access_control` contract's own on-chain identity.

    pub fn set_access_control(env: Env, admin: Address, access_control: Address) {
        admin.require_auth();
        require_admin(&env, &admin);
        env.storage()
            .instance()
            .set(&DataKey::AccessControl, &access_control);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("set_ac")), (admin, access_control));
    }

    pub fn get_access_control(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::AccessControl)
    }

    /// #1042: rotates the trust anchor itself through the currently
    /// configured `access_control` contract rather than the legacy admin
    /// key.
    pub fn set_access_control_via_ac(
        env: Env,
        access_control: Address,
        new_access_control: Address,
    ) {
        access_control.require_auth();
        require_access_control(&env, &access_control);
        env.storage()
            .instance()
            .set(&DataKey::AccessControl, &new_access_control);
        bump_instance(&env);
        env.events().publish(
            (EVT, symbol_short!("ac_rot")),
            (access_control, new_access_control),
        );
    }

    pub fn set_paused_via_ac(env: Env, access_control: Address, paused: bool) {
        access_control.require_auth();
        require_access_control(&env, &access_control);
        env.storage().instance().set(&DataKey::Paused, &paused);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("ac_pause")), (access_control, paused));
    }

    pub fn set_pool_via_ac(env: Env, access_control: Address, pool: Address) {
        access_control.require_auth();
        require_access_control(&env, &access_control);
        env.storage().instance().set(&DataKey::Pool, &pool);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("ac_pool")), (access_control, pool));
    }

    pub fn set_borrow_reward_bps_via_ac(env: Env, access_control: Address, bps: u32) {
        access_control.require_auth();
        require_access_control(&env, &access_control);
        if bps > MAX_BPS {
            panic_with_error!(&env, ReferralError::InvalidBps);
        }
        env.storage()
            .instance()
            .set(&DataKey::BorrowRewardBps, &bps);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("ac_brw")), (access_control, bps));
    }

    pub fn set_deposit_reward_bps_via_ac(env: Env, access_control: Address, bps: u32) {
        access_control.require_auth();
        require_access_control(&env, &access_control);
        if bps > MAX_BPS {
            panic_with_error!(&env, ReferralError::InvalidBps);
        }
        env.storage()
            .instance()
            .set(&DataKey::DepositRewardBps, &bps);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("ac_dep")), (access_control, bps));
    }

    pub fn get_borrow_reward_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::BorrowRewardBps)
            .unwrap_or(DEFAULT_BORROW_REWARD_BPS)
    }

    pub fn get_deposit_reward_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::DepositRewardBps)
            .unwrap_or(DEFAULT_DEPOSIT_REWARD_BPS)
    }

    /// Register `referrer` as the caller's referrer. Callable once per
    /// referee — the referrer cannot be changed afterwards (#799).
    pub fn register(env: Env, referee: Address, referrer: Address) {
        referee.require_auth();
        require_not_paused(&env);
        if referee == referrer {
            panic_with_error!(&env, ReferralError::SelfReferral);
        }
        // #1348: prevent two-party referral cycles.
        if let Some(existing_referrer_of_referrer) =
            env.storage().persistent().get::<DataKey, Address>(&DataKey::Referrer(referrer.clone()))
        {
            if existing_referrer_of_referrer == referee {
                panic_with_error!(&env, ReferralError::ReferralCycle);
            }
        }
        let key = DataKey::Referrer(referee.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, ReferralError::AlreadyRegistered);
        }
        env.storage().persistent().set(&key, &referrer);
        env.storage()
            .persistent()
            .extend_ttl(&key, REGISTRY_TTL, REGISTRY_TTL);
        bump_instance(&env);
        env.events()
            .publish((EVT, symbol_short!("registerd")), (referee, referrer));
    }

    pub fn get_referrer(env: Env, referee: Address) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Referrer(referee))
    }

    pub fn is_activated(env: Env, referee: Address) -> bool {
        env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::Activated(referee))
            .unwrap_or(false)
    }

    /// Records a qualifying activity (`kind` is `"borrow"` or `"deposit"`)
    /// for `referee`. Callable only by the configured pool contract.
    ///
    /// On the referee's first qualifying activity this activates the
    /// referral, incrementing the referrer's `ReferralCount` exactly once.
    /// Every qualifying activity (including the first) credits the
    /// referrer's pending balance with `fee_amount * bps / 10_000` of
    /// `token`, using the borrow or deposit reward rate as appropriate.
    /// Returns the reward amount credited (0 if the referee has no
    /// referrer, or `fee_amount` is not positive) — the pool contract is
    /// expected to transfer that exact amount of `token` to this contract.
    pub fn record_activity(
        env: Env,
        caller: Address,
        referee: Address,
        kind: Symbol,
        fee_amount: i128,
        token: Address,
    ) -> i128 {
        caller.require_auth();
        require_not_paused(&env);
        let pool: Address = env
            .storage()
            .instance()
            .get(&DataKey::Pool)
            .unwrap_or_else(|| panic_with_error!(&env, ReferralError::NotInitialized));
        if caller != pool {
            panic_with_error!(&env, ReferralError::Unauthorized);
        }
        let referrer: Address = match env
            .storage()
            .persistent()
            .get(&DataKey::Referrer(referee.clone()))
        {
            Some(r) => r,
            None => return 0,
        };

        // #799: activation (first qualifying action, counted once) happens
        // regardless of fee_amount — a $0-fee first deposit still "records
        // the referral on-chain" per the program design. Only the reward
        // accrual below is gated on there being a positive fee to share.
        let activated_key = DataKey::Activated(referee.clone());
        if !env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&activated_key)
            .unwrap_or(false)
        {
            env.storage().persistent().set(&activated_key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&activated_key, REGISTRY_TTL, REGISTRY_TTL);
            let count_key = DataKey::ReferralCount(referrer.clone());
            let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
            let new_count = count + 1;
            env.storage().persistent().set(&count_key, &new_count);
            env.storage()
                .persistent()
                .extend_ttl(&count_key, REGISTRY_TTL, REGISTRY_TTL);
            update_leaderboard(&env, &referrer, new_count);
            env.events().publish(
                (EVT, symbol_short!("activatd")),
                (referee.clone(), referrer.clone()),
            );
        }

        if fee_amount <= 0 {
            return 0;
        }

        let bps: u32 = if kind == symbol_short!("borrow") {
            Self::get_borrow_reward_bps(env.clone())
        } else if kind == symbol_short!("deposit") {
            Self::get_deposit_reward_bps(env.clone())
        } else {
            panic_with_error!(&env, ReferralError::InvalidActivityKind);
        };
        // #799: floor (not ceiling) — this is a payout carved out of an
        // already-collected fee, so rounding in the protocol's favor
        // (never overpaying the referrer) is the safe direction.
        let calculated_reward = fee_amount.saturating_mul(bps as i128) / BPS_DENOM;
        let cap_key = DataKey::LifetimeRewardCap(token.clone());
        let cap = env.storage().persistent().get::<DataKey, i128>(&cap_key);
        let (reward, accrued_key, accrued) = match cap {
            Some(cap) => {
                let accrued_key = DataKey::RefereeRewardAccrued(referee.clone(), token.clone());
                let accrued: i128 = env.storage().persistent().get(&accrued_key).unwrap_or(0);
                let remaining = cap.saturating_sub(accrued).max(0);
                let reward = calculated_reward.min(remaining);
                if reward < calculated_reward {
                    env.events().publish(
                        (EVT, symbol_short!("clipped")),
                        (
                            referee.clone(),
                            referrer.clone(),
                            token.clone(),
                            calculated_reward,
                            reward,
                        ),
                    );
                }
                (reward, Some(accrued_key), Some(accrued))
            }
            None => (calculated_reward, None, None),
        };
        if reward > 0 {
            let reward_key = DataKey::PendingReward(referrer.clone(), token.clone());
            let pending: i128 = env.storage().persistent().get(&reward_key).unwrap_or(0);
            let new_pending = pending
                .checked_add(reward)
                .unwrap_or_else(|| panic_with_error!(&env, ReferralError::RewardOverflow));
            env.storage().persistent().set(&reward_key, &new_pending);
            env.storage()
                .persistent()
                .extend_ttl(&reward_key, REGISTRY_TTL, REGISTRY_TTL);
            if let (Some(accrued_key), Some(accrued)) = (accrued_key, accrued) {
                env.storage()
                    .persistent()
                    .set(&accrued_key, &accrued.saturating_add(reward));
                env.storage()
                    .persistent()
                    .extend_ttl(&accrued_key, REGISTRY_TTL, REGISTRY_TTL);
            }
            bump_instance(&env);
            env.events()
                .publish((EVT, symbol_short!("accrued")), (referrer, reward));
        }
        reward
    }

    pub fn get_pending_reward(env: Env, referrer: Address, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::PendingReward(referrer, token))
            .unwrap_or(0)
    }

    /// Claim all pending rewards in `token`. Requires this contract to
    /// actually hold the tokens — the pool contract transfers each
    /// referrer's cut here at the moment `record_activity` credits it.
    pub fn claim_rewards(env: Env, referrer: Address, token: Address) -> i128 {
        referrer.require_auth();
        require_not_paused(&env);
        let reward_key = DataKey::PendingReward(referrer.clone(), token.clone());
        let mut amount: i128 = env.storage().persistent().get(&reward_key).unwrap_or(0);
        if amount <= 0 {
            return 0;
        }

        let token_client = token::Client::new(&env, &token);
        let balance = token_client.balance(&env.current_contract_address());
        // The actual amount to claim is limited by both the pending reward and the contract's balance
        let actual_claim_amount = if amount > balance { balance } else { amount };

        if actual_claim_amount <= 0 {
            return 0;
        }

        // Deduct the claimed amount from pending rewards
        let current_pending: i128 = env.storage().persistent().get(&reward_key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&reward_key, &(current_pending - actual_claim_amount));
        env.storage()
            .persistent()
            .extend_ttl(&reward_key, REGISTRY_TTL, REGISTRY_TTL);
        bump_instance(&env);

        token_client.transfer(
            &env.current_contract_address(),
            &referrer,
            &actual_claim_amount,
        );

        env.events().publish(
            (EVT, symbol_short!("claimed")),
            (referrer, token, actual_claim_amount),
        );
        actual_claim_amount
    }

    pub fn get_stats(env: Env, referrer: Address) -> ReferralStats {
        let referral_count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::ReferralCount(referrer.clone()))
            .unwrap_or(0);
        ReferralStats {
            referrer,
            referral_count,
        }
    }

    /// #943: top referrers by referral_count, descending. `limit` caps the
    /// number of rows returned; 0 (or a value larger than the tracked set)
    /// returns the full tracked leaderboard, which holds at most
    /// MAX_LEADERBOARD_SIZE entries.
    pub fn get_top_referrers(env: Env, limit: u32) -> Vec<LeaderboardEntry> {
        let board: Vec<LeaderboardEntry> = env
            .storage()
            .persistent()
            .get(&DataKey::TopReferrers)
            .unwrap_or(Vec::new(&env));
        let take = if limit == 0 || limit > board.len() {
            board.len()
        } else {
            limit
        };
        let mut result = Vec::new(&env);
        for i in 0..take {
            result.push_back(board.get(i).unwrap());
        }
        result
    }
}

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod test {
    // Unit tests live in tests/lifecycle_tests.rs.
}
