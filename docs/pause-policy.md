# Pause Policy for Astera Contracts

This document describes the pause policy for each Astera contract: which entrypoints are pause-blocked, which are exempt, and the operational rationale behind each exemption. See [Trust Model](./trust-model.md) for the broader governance and administration context.

## Overview

A paused contract blocks user-facing operations (deposits, withdrawals, funding, bidding, etc.) while allowing critical admin and recovery functions to remain available. This design ensures that emergency pause does not create deadlocks or prevent legitimate recovery workflows.

## Pool Contract

### Pause Blocks

User-facing operations that mutate state or consume liquidity:

| Entrypoint | Reason |
|---|---|
| `deposit` | New capital injections are halted; no new investors enter while paused |
| `request_withdrawal` | Withdrawal requests are queued; halt prevents lockup of capital requests during incident |
| `withdraw` | Direct withdrawals (non-queued) are blocked |
| `fund_invoice` | Invoice funding is blocked; prevents new capital deployment during pause |
| `estimate_repayment` | Estimation is a read-only query; not paused (see exceptions below) |
| `market_settle_listing` | Secondary market settlement is blocked; prevents position transfers |
| `risk_liquidate_collateral` | Liquidation execution is blocked (admin can re-enable via unpause) |
| `place_bid` | Invoice auction bidding is blocked |
| `co_fund_invoice_request` | Co-funding requests are blocked |

### Pause Exempts

Critical operations that must remain available:

| Entrypoint | Reason |
|---|---|
| `repay_invoice` | **Exempt (critical)** — Invoice repayment must proceed regardless of pause status. Pausing repayments would trap investor capital and trigger cascading failures. Repayment is read-only on pool state (delegated to invoice contract verification) and only credits yield/principal. |
| `mark_paid` | **Exempt (critical)** — Must be callable by keeper or pool to finalize invoice state; blocks if paused, prevents accounting closure |
| `mark_defaulted` | **Exempt (critical)** — Default marking (insurance, collateral recovery) must proceed during pause to mitigate loss |
| `set_investor_kyc` | **Exempt (admin)** — KYC eligibility updates are administrative corrections; not user-initiated |
| `set_yield` | **Exempt (admin)** — Yield claim updates are housekeeping; non-critical but admin-controlled |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause state |
| `is_paused` | **Exempt (query)** — Query-only; no state mutation |
| `get_*` queries | **Exempt (read-only)** — All read-only entrypoints (get_account, get_invoice, get_config, etc.) are unaffected by pause |
| `propose_operation` | **Paused** — Prevents new timelocked operations during incident (exceptions below) |
| `execute_operation` | **Paused** — Prevents queued operation execution during pause |

#### Special Cases

- **Admin-forced operations during incident:** `set_operation_delay`, `set_risk_contract`, and other admin-only paths that do not require `require_not_paused` are callable while paused, allowing emergency reconfiguration.
- **Withdrawal queue drains via repayment:** When `repay_invoice` succeeds, it opportunistically drains queued withdrawals (non-blocking, best-effort). This is pause-exempt because repayment itself is exempt.

## Invoice Contract

### Pause Blocks

| Entrypoint | Reason |
|---|---|
| `create_invoice` | Creation is halted; no new invoices issued during pause |
| `update_invoice_metadata` | Metadata updates blocked; prevents state change noise during incident |
| `request_dispute` | Dispute workflow is blocked (can be recovered post-pause) |
| `mark_expired` | Expiry marking is blocked (defer until after unpause) |
| `extend_due_date` | Due date changes blocked; prevents lifecycle mutations during pause |
| `cancel_invoice` | Cancellation blocked; prevents state destruction during pause |
| `co_fund_round_*` | All co-funding entrypoints blocked |
| `auction_*` | Auction settlement and state mutations blocked |

### Pause Exempts

| Entrypoint | Reason |
|---|---|
| `mark_paid` | **Exempt (critical)** — Pool repayment settlement must finalize invoice state; pause must not prevent closure |
| `mark_defaulted` | **Exempt (critical)** — Default recording must proceed for insurance and collateral workflows |
| `get_repayment_schedule` | **Exempt (query)** — Read-only |
| `is_paused` | **Exempt (query)** — Read-only status check |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause |
| `pause` | **Exempt (admin)** — Admin must be able to trigger pause |
| All `get_*` queries | **Exempt (read-only)** — Retrieve invoice data, settings, etc. |

## Governance Contract

### Pause Blocks

| Entrypoint | Reason |
|---|---|
| `create_proposal` | New proposals halted; prevents decision workflow during incident |
| `vote` | Voting blocked; no new votes counted during pause |
| `execute_proposal` | Proposal execution blocked; prevents governance-initiated state changes |
| `cancel_proposal` | Cancellation blocked; deferred until unpause |

### Pause Exempts

| Entrypoint | Reason |
|---|---|
| `is_paused` | **Exempt (query)** — Read-only status |
| `get_proposal` | **Exempt (query)** — Retrieve proposal data |
| `get_config` | **Exempt (query)** — Retrieve governance settings |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause |

## Compliance Contract

### Pause Blocks

| Entrypoint | Reason |
|---|---|
| `screen_address` | Sanctions screening is blocked; prevents new eligibility determinations during pause |
| `request_kyc_review` | KYC review requests blocked; defer submissions until unpause |
| `set_paused_timeout` | Pause timeout updates blocked (can only be unpaused via dedicated call) |
| `update_screened_list` | List updates blocked (defer until after unpause) |

### Pause Exempts

| Entrypoint | Reason |
|---|---|
| `is_paused` | **Exempt (query)** — Status check |
| `get_screening_result` | **Exempt (query)** — Retrieve cached screening result (may be stale but not updated during pause) |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause |
| `pause` | **Exempt (admin)** — Admin must be able to trigger pause |

## Share Token (Pool Share Contract)

### Pause Blocks

| Entrypoint | Reason |
|---|---|
| `mint` | Minting blocked; share creation tied to pool deposits (which are paused) |
| `burn` | Burning blocked; share destruction tied to withdrawals (which are paused) |
| `transfer` | Transfers blocked; prevents position reshuffling during pause |
| `approve` | Allowance grants blocked; tied to future transfer eligibility |
| `transfer_from` | Delegated transfers blocked |

### Pause Exempts

| Entrypoint | Reason |
|---|---|
| `balance` | **Exempt (query)** — Read-only balance check |
| `total_supply` | **Exempt (query)** — Read-only supply |
| `allowance` | **Exempt (query)** — Read-only |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause |
| All `get_*` queries | **Exempt (read-only)** |

**Exception:** Pool contract's direct calls to `burn` and `mint` bypass pause checks because they are internal pool operations (repayment settlement, withdrawal execution post-queue-drain). These are executed when `repay_invoice` is running (which is pause-exempt).

## Arbitration Contract

### Pause Blocks

| Entrypoint | Reason |
|---|---|
| `submit_case` | Case submissions blocked; prevents new disputes during pause |
| `select_jurors` | Juror selection blocked (ongoing cases frozen) |
| `submit_vote` | Voting blocked; prevents juror decisions during pause |
| `tally_verdict` | Verdict tallying blocked (cases remain open until unpause) |
| `slash_juror` | Slashing blocked; defer until after pause resolution |

### Pause Exempts

| Entrypoint | Reason |
|---|---|
| `is_paused` | **Exempt (query)** — Status check |
| `get_case` | **Exempt (query)** — Retrieve case data |
| `unpause` | **Exempt (recovery)** — Must be callable to exit pause |

## Auction Contract

### Pause Blocks

The auction contract does not directly implement pause; instead, it is indirectly paused when the pool (which calls `open_invoice_auction`, `settle_invoice_auction`) is paused.

| Entrypoint | Effectively paused (via pool) | Reason |
|---|---|---|
| `open_invoice_auction` | Yes (pool cannot call during pause) | Pool is paused, cannot initiate auctions |
| `settle_invoice_auction` | Yes (pool cannot call during pause) | Pool is paused, cannot settle |

User-facing operations:

| Entrypoint | Pause status | Reason |
|---|---|---|
| `place_bid` | Direct pause check | Investor bidding is blocked during pause |
| `withdraw_bid` | Allowed | Investors must recover escrowed funds if auction is paused; withdrawal exempt |

## Implementation Guidelines

### For New Entrypoints

When adding a new entrypoint to any contract:

1. **Determine if it is user-facing or admin-only:**
   - **User-facing** (deposit, withdraw, bid, claim, etc.): Add `require_not_paused` guard.
   - **Admin-only** (set configuration, initialize, etc.): Omit pause guard unless specifically noted in design.

2. **Determine if it is a recovery or critical path:**
   - **Critical** (repayment, default marking, settlement): Exempt from pause.
   - **Routine** (liquidity queries, parameter reads): Query-only, implicitly exempt.

3. **Add a comment in the code if the exemption is non-obvious:**
   ```rust
   /// #779: repayment remains available while paused to prevent capital lockup.
   pub fn repay_invoice(...) -> Result<(), PoolError> {
       // No require_not_paused — this is a critical recovery path.
       ...
   }
   ```

4. **Document the entrypoint and exemption status in this file** when committing the change.

## Consistency Checks

The following invariants must hold:

- Every contract has a `pause` and `unpause` entrypoint controlled by admin or access control.
- Every contract has an `is_paused` query that returns the pause status.
- Every user-facing entrypoint that mutates state calls `require_not_paused` (unless explicitly exempt).
- Every admin-only entrypoint must be callable while paused (no `require_not_paused` guard).
- Every query entrypoint is callable regardless of pause status.

## Related Documentation

- [Trust Model](./trust-model.md) — Administrative authority and pause deployment scenarios.
- [Contract Upgrade Guide](./contract-upgrade-guide.md) — Paused state during contract upgrades.
- [Events](./events.md) — Pause/unpause event topics and payloads.
