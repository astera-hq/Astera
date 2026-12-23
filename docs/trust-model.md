# Cross-contract trust model and threat model

This document records the pool's contract-to-contract trust boundaries visible in the current implementation. It is intended as an audit map: a configured address is an authority boundary, not proof that the target's implementation or administrator is safe.

## Trust-boundary inventory

| Edge / configured dependency | Pool entrypoints and direction | What the pool verifies | Assumption and compromise impact |
|---|---|---|---|
| Invoice contract (pool calls invoice) | `fund_invoice` checks `get_authorized_pool`; `liquidate_invoice` checks `is_invoice_defaulted`; other invoice reads support lifecycle decisions | The configured invoice address is used; funding rejects unless its authorized pool equals this pool. Default checks fail closed when the call errors. | The pool relies on invoice status and authorization answers. A malicious/compromised invoice implementation can misreport authorization/status and affect funding or collateral seizure. |
| Share token (pool calls share) | Deposit mint; withdrawal burn; share balance and supply reads; reward calculations | Address must be configured for the accepted token; calls execute as contract invocations. | Share balances/supply are foundational to NAV ownership and reward allocation. A malicious share token can mint/burn incorrectly or lie about balances/supply, corrupting ownership and enabling loss or denial of withdrawals. |
| Secondary market (market calls pool) | `market_settle_listing` | Requires caller auth and exact match with `SECONDARY_MARKET_CONTRACT`; checks buyer/seller compliance and KYC, self-trade, buyer available funds, seller position/listing balance, and transfer limits. | The pool trusts the configured market to authorize the settlement intent and provide the settlement payload. Compromise can trigger unauthorized position/share transfers or manipulate market settlement, bounded by the pool's own balance, compliance, KYC, and position checks. |
| Auction / risk-response contract (risk contract calls pool) | `risk_liquidate_collateral` | Requires caller auth and exact match with configured `RISK_CONTRACT`; rejects missing/settled collateral and applies pause/reentrancy checks. | The pool explicitly trusts the risk contract's liquidation decision; it does not independently re-run the risk engine's eligibility decision here. Compromise can seize eligible unsettled collateral prematurely and route recovered collateral through the pool's accounting/transfer path. |
| Insurance contract (insurance calls pool) | `receive_insurance_payout` | Requires caller auth, exact match with `INSURANCE_CFG`, and a positive amount. | The pool treats the configured insurance contract as the source of valid payout claims. A compromised insurance contract can credit fictitious recoveries to NAV (without itself proving an external token transfer in this entrypoint), creating accounting insolvency or false investor value. |
| Oracle registry / price source (pool reads oracle data) | Collateral valuation and risk-related price reads | Pool-side price retrieval applies the configured feed and staleness/availability checks; cross-asset collateral valuation rejects when a usable price is unavailable. | Correctness depends on feed configuration, oracle quorum/administration, and price freshness. A compromised feed/admin can distort collateral valuations, causing under-collateralized funding or incorrect risk decisions. |
| Governance contract (governance calls pool) | `*_via_governance` configuration entrypoints | Governance-gated setters require the configured governance address and typed/validated parameter values. | The configured governance contract is a privileged principal. A malicious governance implementation or captured voting/admin process can change risk limits, fees, rates, collateral parameters, and other supported settings; blast radius is protocol-wide. |
| Access-control contract (pool reads/uses roles) | `*_via_ac` admin/configuration entrypoints | Access-control-gated paths delegate role membership/authorization to the configured access-control contract and reject when it is absent or invalid. | A compromised access-control contract or its role administrators can grant privileged roles or deny legitimate operators, affecting all operations protected by those roles. |

## Administrative trust roots

- The pool's bootstrap/admin identity can configure trusted contract addresses, accepted tokens, share-token mappings, oracle settings, and protocol parameters. A compromised admin can replace a trust anchor with an attacker-controlled contract.
- Several high-impact configuration changes are routed through proposal/timelock or governance entrypoints; the exact path varies by setting (see [Privileged setters](#privileged-setters)). A timelock reduces immediate key-compromise risk but does not make a malicious approved change safe.
- The risk-contract setter requires a timelocked admin operation or a governance proposal; the direct admin call always rejects. Insurance and secondary-market addresses are also trust anchors.
- Contract upgrade authority is a separate trust root: a valid upgrade can replace code while retaining the contract address and its downstream trust relationships. Review upgrade proposals, wasm hashes, timelocks, and authorization independently.
- Operators, keepers, relayers, and frontends are not inherently trusted merely because they submit transactions. Contract authorization and state validation must remain authoritative on-chain.

## Privileged setters

These tables list every entrypoint that changes configuration, a trusted address, a role or registry entry, or pause state. They reflect the current source. **Immediate** flags a setter that takes effect in the same transaction, with no on-chain review window.

The tables leave out initialization, migration, contract upgrades, proposal cancellation, and operational actions such as funding, liquidation, and revenue withdrawal. Review those separately.

**Auth** values:

- **Admin**: the admin address stored in that contract.
- **Access-control**: the configured `access_control` contract, acting on an approved multisig proposal.
- **Governance**: the configured `governance` contract, acting on a passed vote.

**Delay** values:

- **Immediate**: no delay.
- **Timelock**: the contract itself enforces the wait between proposal and execution.
- **Access-control delay**: the execution timelock set when `access_control` is initialized. It starts when a proposal reaches its approval threshold and has no enforced minimum. A role with a threshold of 1 gets no delay, because its proposals are approved on creation.
- **Governance delay**: the voting period (7 days default, 1 day minimum) plus the execution delay (48 h default, any value above 0 allowed). The governance admin can change both immediately, for proposals created afterwards.

The target contract does not enforce the last two delays. It only checks the caller's address, so the delay is only as strong as the configured `access_control` or `governance` contract. The admin can replace either address immediately with `set_access_control` or `set_governance_address`, where the contract has them.

Highest-impact immediate setters:

- `pool.set_exchange_rate` and `pool.set_rate_bounds` can reprice non-USDC deposits and withdrawals (#1904).
- `pool.set_secondary_market_contract` and `pool.set_insurance_contract` replace contracts that can move positions or credit payouts (#1908). `set_secondary_market_contract` also emits no event.
- `set_upgrade_timelock`, `pool.set_operation_delay`, and `pool.set_yield_change_policy` can shorten later timelocks, down to 1 hour.
- `pool.set_yield` changes the yield without the timelock that `propose_yield_change` applies.

### `pool`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `add_token` | Admin | **Immediate** |
| `remove_token` | Admin | Direct call always rejects. Use `propose_operation` / `execute_operation`. Timelock: operation delay (24 h default, 1 h minimum) |
| `set_tranche_contract` | Admin | **Immediate** |
| `set_collateral_config` | Admin | Direct call always rejects. Use `propose_operation` / `execute_operation`. Timelock: operation delay (24 h default, 1 h minimum) |
| `set_risk_contract` | Admin | Direct call always rejects. Use `propose_operation` / `execute_operation`. Timelock: operation delay (24 h default, 1 h minimum) |
| `set_yield` | Admin | **Immediate**, limited by the change cooldown (24 h default) and maximum step (200 bps default) |
| `propose_yield_change` / `execute_yield_change` | Admin proposes; anyone executes | Timelock: yield timelock (48 h default, 1 h minimum), plus the cooldown and maximum step of `set_yield` |
| `set_yield_change_policy` | Admin | **Immediate** |
| `propose_rate_model_change` / `execute_rate_model_change` | Admin proposes; anyone executes | Timelock: the longer of the yield timelock and the operation delay, plus the change cooldown |
| `set_factoring_fee` | Admin | **Immediate** |
| `set_fee_tier` | Admin | **Immediate** |
| `remove_fee_tier` | Admin | **Immediate** |
| `set_credit_score_contract` | Admin | **Immediate** |
| `set_insurance_contract` | Admin | **Immediate** (#1908) |
| `set_compound_interest` | Admin | **Immediate** |
| `set_min_deposit` | Admin | **Immediate** |
| `set_max_investor_concentration` | Admin | **Immediate** |
| `set_treasury` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_governance_address` | Admin | **Immediate** |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_yield_via_ac` | Access-control | Access-control delay, plus the cooldown and maximum step of `set_yield` |
| `set_treasury_via_ac` | Access-control | Access-control delay |
| `set_oracle_contract_via_ac` | Access-control | Access-control delay |
| `set_kyc_required_via_ac` | Access-control | Access-control delay |
| `set_investor_kyc_via_ac` | Access-control | Access-control delay |
| `set_max_utilization_via_ac` | Access-control | Access-control delay |
| `set_yield_via_governance` | Governance | Governance delay |
| `set_treasury_via_governance` | Governance | Governance delay |
| `set_max_utilization_gov` | Governance | Governance delay |
| `set_oracle_contract_gov` | Governance | Governance delay |
| `set_kyc_required_via_governance` | Governance | Governance delay |
| `set_compliance_registry_gov` | Governance | Governance delay |
| `set_require_compliance_check_gov` | Governance | Governance delay |
| `set_referral_registry_gov` | Governance | Governance delay |
| `set_credit_score_contract_gov` | Governance | Governance delay |
| `set_insurance_contract_gov` | Governance | Governance delay |
| `set_compound_interest_gov` | Governance | Governance delay |
| `set_secondary_market_gov` | Governance | Governance delay |
| `set_risk_contract_via_governance` | Governance | Governance delay |
| `set_min_deposit_via_governance` | Governance **and** admin | Governance delay |
| `set_max_investor_conc_gov` | Governance | Governance delay |
| `set_upgrade_timelock_gov` | Governance **and** admin | Governance delay |
| `set_operation_delay_gov` | Governance **and** admin | Governance delay |
| `set_yield_change_policy_gov` | Governance | Governance delay |
| `set_factoring_fee_via_governance` | Governance | Governance delay |
| `set_withdrawal_limits_gov` | Governance | Governance delay |
| `set_max_wd_queue_age_gov` | Governance | Governance delay |
| `set_max_wd_queue_depth_gov` | Governance | Governance delay |
| `set_oracle_stale_thresh_gov` | Governance | Governance delay |
| `set_fee_tier_via_governance` | Governance | Governance delay |
| `set_loyalty_tiers_via_governance` | Governance | Governance delay |
| `set_fallback_price_gov` | Governance | Governance delay |
| `set_rate_bounds_via_governance` | Governance | Governance delay |
| `set_exchange_rate_via_governance` | Governance | Governance delay |
| `set_collateral_config_gov` | Governance | Governance delay |
| `set_loyalty_tiers` | Admin | **Immediate** |
| `set_withdrawal_limits` | Admin | **Immediate** |
| `set_max_withdrawal_queue_age` | Admin | **Immediate** |
| `set_max_withdrawal_queue_depth` | Admin | **Immediate** |
| `set_oracle_contract` | Admin | **Immediate** |
| `set_oracle_stale_threshold` | Admin | **Immediate** |
| `set_fallback_price` | Admin | **Immediate** |
| `set_max_utilization` | Admin | **Immediate** |
| `set_rate_bounds` | Admin | **Immediate** (#1904) |
| `set_exchange_rate` | Admin | **Immediate** (#1904) |
| `set_compliance_registry` | Admin | **Immediate** |
| `set_require_compliance_check` | Admin | **Immediate** |
| `set_referral_registry` | Admin | **Immediate** |
| `set_kyc_required` | Admin | **Immediate** |
| `set_investor_kyc` | Admin | **Immediate** |
| `approve_investor_kyc` | Admin | **Immediate** |
| `reject_investor_kyc` | Admin | **Immediate** |
| `set_upgrade_timelock` | Admin | **Immediate** |
| `propose_admin_change` / `finalize_admin_change` | Admin | Timelock: 48 h, fixed |
| `set_operation_delay` | Admin | **Immediate** |
| `set_secondary_market_contract` | Admin | **Immediate** (#1908) |

Setters marked "Governance **and** admin" require the caller to be both the configured governance contract and the pool admin. They reject governance calls unless the pool admin is the governance contract.

### `invoice`

| Setter | Auth | Delay |
|---|---|---|
| `register_debtor` | Admin | **Immediate** |
| `deactivate_debtor` | Admin | **Immediate** |
| `set_require_registered_debtor` | Admin | **Immediate** |
| `set_oracle_verified_funding_only` | Admin | **Immediate** |
| `pause` / `unpause` | Admin | **Immediate** |
| `set_oracle` | Admin | **Immediate** |
| `set_secondary_oracle` | Admin | **Immediate** |
| `set_oracle_registry` | Admin | **Immediate** |
| `set_consensus_required` | Admin | **Immediate** |
| `set_compliance_registry` | Admin | **Immediate** |
| `set_require_compliance_check` | Admin | **Immediate** |
| `add_keeper` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_governance_address` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_oracle_via_ac` | Access-control | Access-control delay |
| `register_debtor_via_ac` | Access-control | Access-control delay |
| `deactivate_debtor_via_ac` | Access-control | Access-control delay |
| `add_keeper_via_ac` | Access-control | Access-control delay |
| `set_grace_period_via_governance` | Governance | Governance delay |
| `set_max_invoice_amount_gov` | Governance | Governance delay |
| `set_max_sme_outstanding_via_governance` | Governance | Governance delay |
| `set_expiration_duration_via_governance` | Governance | Governance delay |
| `set_completed_invoice_ttl_via_governance` | Governance | Governance delay |
| `set_daily_invoice_limit_via_governance` | Governance | Governance delay |
| `set_dispute_window_via_governance` | Governance | Governance delay |
| `set_oracle_via_governance` | Governance | Governance delay |
| `set_secondary_oracle_via_governance` | Governance | Governance delay |
| `set_oracle_registry_via_governance` | Governance | Governance delay |
| `set_consensus_required_via_governance` | Governance | Governance delay |
| `set_compliance_registry_via_governance` | Governance | Governance delay |
| `set_require_compliance_check_via_governance` | Governance | Governance delay |
| `set_require_registered_debtor_via_governance` | Governance | Governance delay |
| `set_oracle_verified_funding_only_via_governance` | Governance | Governance delay |
| `set_arbitration_contract_via_governance` | Governance | Governance delay |
| `set_dispute_value_threshold_via_governance` | Governance | Governance delay |
| `set_metadata_image_uri_via_governance` | Governance | Governance delay |
| `set_min_due_date_window_via_governance` | Governance | Governance delay |
| `remove_keeper` | Admin | **Immediate** |
| `set_metadata_image_uri` | Admin | **Immediate** |
| `set_daily_invoice_limit` | Admin | **Immediate** |
| `set_dispute_window` | Admin | **Immediate** |
| `set_arbitration_contract` | Admin | **Immediate** |
| `set_dispute_value_threshold` | Admin | **Immediate** |
| `set_grace_period` | Admin | **Immediate** |
| `set_min_due_date_window` | Admin | **Immediate** |
| `set_max_invoice_amount` | Admin | **Immediate** |
| `set_max_sme_outstanding` | Admin | **Immediate** |
| `set_expiration_duration` | Admin | **Immediate** |
| `set_completed_invoice_ttl` | Admin | **Immediate** |
| `set_invoice_grace_period` | Admin | **Immediate** |
| `set_pool` | Admin | **Immediate** |
| `set_upgrade_timelock` | Admin | **Immediate** |
| `propose_admin_change` / `finalize_admin_change` | Admin | Timelock: 48 h, fixed |

### `credit_score`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `set_score_thresholds` | Admin | **Immediate** |
| `set_scoring_config` | Admin | **Immediate** |
| `set_invoice_contract` | Admin | **Immediate** |
| `set_pool_contract` | Admin | **Immediate** |
| `set_late_threshold` | Admin | **Immediate** |
| `set_max_payment_history` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_late_threshold_via_ac` | Access-control | Access-control delay |
| `set_score_thresholds_via_ac` | Access-control | Access-control delay |
| `register_attestor_via_ac` | Access-control | Access-control delay |
| `set_upgrade_timelock` | Admin | **Immediate** |
| `propose_admin_change` / `finalize_admin_change` | Admin | Timelock: 48 h, fixed |
| `register_attestor` | Admin | **Immediate** |
| `deactivate_attestor` | Admin | **Immediate** |

### `oracle_registry`

| Setter | Auth | Delay |
|---|---|---|
| `set_invoice_contract` | Admin | **Immediate** |
| `set_treasury` | Admin | **Immediate** |
| `set_registry_config` | Admin | **Immediate** |
| `set_quorum_tiers` | Admin | **Immediate** |
| `pause` / `unpause` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_governance_address` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `set_invoice_contract_via_ac` | Access-control | Access-control delay |
| `set_treasury_via_ac` | Access-control | Access-control delay |
| `set_registry_config_via_ac` | Access-control | Access-control delay |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_invoice_contract_gov` | Governance | Governance delay |
| `set_treasury_via_governance` | Governance | Governance delay |
| `set_registry_config_gov` | Governance | Governance delay |
| `set_quorum_tiers_via_governance` | Governance | Governance delay |

### `compliance`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `register_screener` / `confirm_screener_registration` | Admin | Timelock: screener timelock (24 h default). Immediate if it is set to 0 |
| `deregister_screener` | Admin | **Immediate** |
| `set_rescreening_interval` | Admin | **Immediate** |
| `set_screener_timelock` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_governance_address` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_rescreening_interval_gov` | Governance | Governance delay |
| `set_screener_timelock_gov` | Governance | Governance delay |
| `register_screener_via_ac` / `confirm_screener_via_ac` | Access-control | Access-control delay, then the same screener timelock |
| `deregister_screener_via_ac` | Access-control | Access-control delay |
| `set_rescreening_interval_via_ac` | Access-control | Access-control delay |
| `set_screener_timelock_via_ac` | Access-control | Access-control delay |

### `governance`

| Setter | Auth | Delay |
|---|---|---|
| `set_voting_period` | Admin | **Immediate** |
| `set_execution_expiry` | Admin | **Immediate** |
| `set_execution_delay` | Admin | **Immediate** |
| `set_paused` | Admin | **Immediate** |
| `set_governance_address` | Admin | **Immediate** |
| `update_config` | Admin | **Immediate** |
| `update_min_share_balance` | Admin | **Immediate** |
| `set_category_quorum` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `update_config_via_ac` | Access-control | Not reachable today; see the note below |
| `update_min_share_balance_via_ac` | Access-control | Not reachable today; see the note below |
| `set_category_quorum_via_ac` | Access-control | Access-control delay |
| `set_execution_delay_via_ac` | Access-control | Not reachable today; see the note below |

`access_control` has no action that calls `update_min_share_balance_via_ac` or `set_execution_delay_via_ac`. Its `UpdateGovernanceConfig` action passes an extra `execution_delay_secs` argument that `update_config_via_ac` does not accept, so that call fails.

### `referral`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `set_pool` | Admin | **Immediate** |
| `set_borrow_reward_bps` | Admin | **Immediate** |
| `set_deposit_reward_bps` | Admin | **Immediate** |
| `set_lifetime_reward_cap` | Admin | **Immediate** |
| `set_access_control` | Admin | **Immediate** |
| `set_access_control_via_ac` | Access-control | Access-control delay |
| `set_paused_via_ac` | Access-control | Access-control delay |
| `set_pool_via_ac` | Access-control | Access-control delay |
| `set_borrow_reward_bps_via_ac` | Access-control | Access-control delay |
| `set_deposit_reward_bps_via_ac` | Access-control | Access-control delay |

### `arbitration`

| Setter | Auth | Delay |
|---|---|---|
| `set_invoice_contract` | Admin or access-control | **Immediate** |
| `set_access_control` | Admin or access-control | **Immediate** |
| `set_config` | Admin or access-control | **Immediate** |
| `pause` / `unpause` | Admin or access-control | **Immediate** |

`access_control` has no action that targets `arbitration`, so only the admin can use these setters today.

### `insurance`

| Setter | Auth | Delay |
|---|---|---|
| `set_premium_config` | Admin | **Immediate** |
| `set_min_coverage_ratio` | Admin | **Immediate** |
| `set_credit_score_contract` | Admin | **Immediate** |
| `pause` / `unpause` | Admin | **Immediate** |
| `rotate_admin` | Current admin and new admin | **Immediate** |
| `set_min_reserve_amount` | Admin | **Immediate** |

### `auction`

| Setter | Auth | Delay |
|---|---|---|
| `set_admin` | Admin | **Immediate** |
| `set_collateral_risk_config` | Admin | **Immediate** |

### `secondary_market`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `set_treasury` | Admin | **Immediate** |
| `propose_trade_fee_bps` / `execute_trade_fee_bps` | Admin | Timelock: 24 h, fixed |

### `share`

| Setter | Auth | Delay |
|---|---|---|
| `pause` / `unpause` | Admin | **Immediate** |
| `set_admin` | Admin | **Immediate** |

### `tranche`

| Setter | Auth | Delay |
|---|---|---|
| `set_tranche_config` | Admin | **Immediate** |
| `open_tranche_for_token` | Admin | **Immediate** |
| `set_pool_caller` | Admin | **Immediate** |

### `access_control`

These are proposal actions, not direct entrypoints. A signer submits them with `propose_action`, and `execute_action` applies them.

| Setter | Auth | Delay |
|---|---|---|
| `AddSigner` | Access-control (SuperAdmin role) | Access-control delay |
| `RemoveSigner` | Access-control (SuperAdmin role) | Access-control delay |
| `SetThreshold` | Access-control (SuperAdmin role) | Access-control delay |
| `SetProposalExpiry` | Access-control (SuperAdmin role) | Access-control delay |

## Pause Policy and Emergency Controls

The protocol implements a layered pause mechanism to manage incidents: pausing user-facing operations (deposits, withdrawals, funding) while keeping critical paths open (repayment, default marking, admin recovery).

**See [Pause Policy](./pause-policy.md) for detailed pause semantics by contract, including which entrypoints are blocked and which are recovery-exempt.**

Emergency pause is not a firewall against attacks — a paused contract can still credit false insurance payouts or accept malicious liquidation decisions if those functions do not check pause status. Pause is instead a circuit-breaker for user-operation cascades and a tool to give admins time to investigate and respond to anomalies (e.g., suspicious market settlement). Always pair pause with independent incident review.

## Threat scenarios and required controls

1. **Trusted-address substitution:** compromise an admin/governance/access-control authority, replace a trusted contract address, then invoke the pool through the new contract. Mitigate with multi-party control, delayed changes, emitted configuration events, address allowlists where appropriate, and monitoring of every trust-anchor update.
2. **False settlement or liquidation:** compromise the market or risk satellite and submit a syntactically valid but economically malicious action. Keep independent pool-side balance, ownership, status, compliance, KYC, pause, and replay checks; add adversarial integration tests for each boundary.
3. **False recovery:** compromise insurance and report a payout that is not backed by an actual token transfer. Reconcile payout events against token transfers and require the insurance workflow to transfer funds atomically or provide verifiable evidence before NAV is credited.
4. **Oracle manipulation / stale data:** compromise an oracle reporter, registry administrator, or quorum. Enforce feed authorization, quorum, staleness, sane price bounds, and conservative behavior when the feed is unavailable.
5. **Governance capture / role escalation:** compromise governance voters, proposer controls, or access-control administrators. Require bounded parameter validation, timelocks, quorum, monitoring, and independent review for changes affecting solvency or privileged callers.
6. **Dependency reentrancy or malicious return values:** a configured dependency may re-enter or return inconsistent data. Preserve the pool's non-reentrancy guard around value-moving paths, check return values, and test rollback behavior with malicious mock contracts.

## Audit checklist

- Enumerate every configured address and identify who can set or rotate it.
- For every cross-contract call, record caller authorization, target authorization, argument validation, return-value handling, and whether errors fail open or closed.
- Check each privileged setter against the [Privileged setters](#privileged-setters) tables. Update the tables whenever a setter, its authorization, or its delay changes.
- Test compromised dependencies with mocks: unauthorized callers, false return values, stale prices, duplicate/replayed settlement, reentrancy, and failed token transfers.
- Reconcile emitted events and token transfers with all corresponding accounting mutations.
- Revisit this document whenever a new contract client, trusted address, or `*_via_governance` / `*_via_ac` entrypoint is added.

This is a source-oriented threat-model baseline, not a formal verification result or an independent security audit.
