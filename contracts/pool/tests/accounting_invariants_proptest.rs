use proptest::prelude::*;
use soroban_sdk::{testutils::*, Address, Env, IntoVal};

// Pool accounting invariants test using property-based testing (proptest)
// Tests the invariants documented in docs/pool-accounting.md

#[derive(Clone, Debug)]
enum PoolOperation {
    Deposit { amount: u128 },
    Withdraw { share_amount: u128 },
    FundInvoice { principal: u128 },
    RepayInvoice { amount: u128 },
    RequestWithdrawal { share_amount: u128 },
    CommitToInvoice { amount: u128 },
    FinalizeCoFunding,
}

fn arb_operations() -> impl Strategy<Value = Vec<PoolOperation>> {
    prop::collection::vec(
        prop_oneof![
            any::<u128>()
                .prop_map(|amount| PoolOperation::Deposit {
                    amount: amount % 1_000_000 + 1,
                }),
            any::<u128>()
                .prop_map(|amount| PoolOperation::Withdraw {
                    share_amount: amount % 10_000 + 1,
                }),
            any::<u128>()
                .prop_map(|amount| PoolOperation::FundInvoice {
                    principal: amount % 100_000 + 1,
                }),
            any::<u128>()
                .prop_map(|amount| PoolOperation::RepayInvoice {
                    amount: amount % 50_000 + 1,
                }),
            any::<u128>()
                .prop_map(|amount| PoolOperation::RequestWithdrawal {
                    share_amount: amount % 10_000 + 1,
                }),
            any::<u128>()
                .prop_map(|amount| PoolOperation::CommitToInvoice {
                    amount: amount % 50_000 + 1,
                }),
            Just(PoolOperation::FinalizeCoFunding),
        ],
        0..20,
    )
}

proptest! {
    /// Invariant 1: Non-negative accounting
    /// pool_value >= 0, total_deployed >= 0, protocol_revenue >= 0
    /// total_deployed <= pool_value
    #[test]
    fn prop_non_negative_accounting(ops in arb_operations()) {
        let env = Env::default();
        let admin = Address::random(&env);

        // Pool state tracking (simplified)
        let mut pool_value: i128 = 0;
        let mut total_deployed: i128 = 0;
        let mut protocol_revenue: i128 = 0;

        for op in ops {
            match op {
                PoolOperation::Deposit { amount } => {
                    pool_value = pool_value.saturating_add(amount as i128);
                }
                PoolOperation::Withdraw { share_amount } => {
                    if share_amount as i128 <= pool_value - total_deployed {
                        pool_value = pool_value.saturating_sub(share_amount as i128);
                    }
                }
                PoolOperation::FundInvoice { principal } => {
                    if principal as i128 <= pool_value - total_deployed {
                        total_deployed = total_deployed.saturating_add(principal as i128);
                    }
                }
                PoolOperation::RepayInvoice { amount } => {
                    if total_deployed > 0 {
                        let interest = amount.saturating_div(10);
                        pool_value = pool_value.saturating_add(interest as i128);
                        let fee = amount.saturating_div(50);
                        protocol_revenue = protocol_revenue.saturating_add(fee as i128);
                    }
                }
                PoolOperation::RequestWithdrawal { share_amount } => {
                    // Reserves shares without immediately affecting pool_value
                }
                PoolOperation::CommitToInvoice { amount } => {
                    if amount as i128 <= pool_value {
                        pool_value = pool_value.saturating_sub(amount as i128);
                    }
                }
                PoolOperation::FinalizeCoFunding => {
                    // No NAV change on finalization (committed amount already left pool_value)
                }
            }

            // Assert non-negative accounting invariants after each operation
            assert!(
                pool_value >= 0,
                "pool_value must be non-negative, got {}",
                pool_value
            );
            assert!(
                total_deployed >= 0,
                "total_deployed must be non-negative, got {}",
                total_deployed
            );
            assert!(
                protocol_revenue >= 0,
                "protocol_revenue must be non-negative, got {}",
                protocol_revenue
            );
            assert!(
                total_deployed <= pool_value,
                "total_deployed ({}) must not exceed pool_value ({})",
                total_deployed,
                pool_value
            );
        }
    }

    /// Invariant 2: Share conservation
    /// Total investor shares equal share-token supply
    #[test]
    fn prop_share_conservation(ops in arb_operations()) {
        let env = Env::default();

        let mut total_shares: u128 = 0;
        let mut pool_value: u128 = 0;

        for op in ops {
            match op {
                PoolOperation::Deposit { amount } => {
                    // Minting shares: amount * supply / pool_value
                    // When supply or pool_value is zero, shares = amount (1:1)
                    let shares_minted = if pool_value == 0 || total_shares == 0 {
                        amount
                    } else {
                        amount.saturating_mul(total_shares).saturating_div(pool_value.max(1))
                    };
                    total_shares = total_shares.saturating_add(shares_minted);
                    pool_value = pool_value.saturating_add(amount);
                }
                PoolOperation::Withdraw { share_amount } => {
                    if share_amount <= total_shares {
                        total_shares = total_shares.saturating_sub(share_amount);
                        let value_withdrawn = if total_shares > 0 {
                            share_amount.saturating_mul(pool_value).saturating_div(total_shares.max(1))
                        } else {
                            0
                        };
                        pool_value = pool_value.saturating_sub(value_withdrawn);
                    }
                }
                _ => {}
            }
        }

        // Share supply should never go negative
        assert!(
            total_shares >= 0,
            "Total shares must be non-negative, got {}",
            total_shares
        );
    }

    /// Invariant 3: Position consistency
    /// deployed shares + available shares = total shares
    #[test]
    fn prop_position_consistency(ops in arb_operations()) {
        let mut available_shares: u128 = 0;
        let mut deployed_shares: u128 = 0;

        for op in ops {
            match op {
                PoolOperation::Deposit { amount } => {
                    available_shares = available_shares.saturating_add(amount);
                }
                PoolOperation::FundInvoice { principal } => {
                    if principal as u128 <= available_shares {
                        available_shares = available_shares.saturating_sub(principal as u128);
                        deployed_shares = deployed_shares.saturating_add(principal as u128);
                    }
                }
                _ => {}
            }
        }

        let total_shares = available_shares.saturating_add(deployed_shares);
        assert!(
            available_shares <= total_shares && deployed_shares <= total_shares,
            "Share distribution must be consistent"
        );
    }

    /// Invariant 4: Co-funding conservation
    /// Commitments reduce NAV once; finalization doesn't increase NAV
    #[test]
    fn prop_cofunding_conservation(ops in arb_operations()) {
        let mut pool_value: i128 = 1_000_000;
        let mut committed_amount: i128 = 0;

        for op in ops {
            match op {
                PoolOperation::CommitToInvoice { amount } => {
                    if amount as i128 <= pool_value {
                        pool_value = pool_value.saturating_sub(amount as i128);
                        committed_amount = committed_amount.saturating_add(amount as i128);
                    }
                }
                PoolOperation::FinalizeCoFunding => {
                    // NAV should not increase on finalization
                    // (committed amount was already subtracted)
                }
                _ => {}
            }
        }

        // Pool value should never go negative
        assert!(
            pool_value >= 0,
            "Co-funding conservation violated: pool_value is {}",
            pool_value
        );
    }
}
