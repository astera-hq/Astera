# Invoice Auction Flow

The Astera protocol supports Dutch auction-style competitive bidding on invoices when needed for funding or risk management. This document describes the full lifecycle of an invoice auction: how it opens, how bidding and escrow work, settlement mechanics, and expiry behavior.

## Overview

An invoice auction allows multiple investors to place bids on an invoice's principal with a discount percentage. The auction tracks the best (lowest) discount offered and settles with that winning bidder, transferring the invoice claim and escrowed funds into the pool's accounting. Auctions expire if they do not settle within their configured duration.

### Key Concepts

| Term | Meaning |
|------|---------|
| `Principal` | The outstanding amount of the invoice being auctioned |
| `Target discount` | Suggested discount (bps) when the auction opens; not binding on bids |
| `Discount bps` | Basis points of discount from principal that a bidder offers (lower is better for the SME/invoicer) |
| `Winning discount` | The lowest (best) discount submitted by any bidder during the auction window |
| `Escrow` | Funds held by the auction contract until settlement or withdrawal; bids are escrowed |
| `Bidding window` | Time period (seconds) during which bids are accepted; starts when auction opens |
| `Reserve discount` | The reserve or fallback discount in the pool's risk configuration |

## Opening an Auction

An invoice auction opens when the pool contract calls `open_invoice_auction` on the auction contract. This occurs typically when:

- An invoice enters a risk state (collateral ratio deteriorates).
- A keeper or risk engine initiates forced competitive sale to recover capital.
- Pool configuration or governance enables auctions for certain funding scenarios.

### `open_invoice_auction` Entrypoint

```
open_invoice_auction(
  caller: Address,              // Pool contract (required)
  invoice_id: u64,              // Invoice being auctioned
  sme: Address,                 // SME / original invoice owner
  token: Address,               // Token in which bids are denominated
  principal: i128,              // Amount being auctioned
  target_discount_bps: u32,     // Suggested starting discount (not enforced)
  duration_secs: u64            // How long the auction window stays open
) -> Result<u64, AuctionError>  // Returns auction_id
```

**Preconditions:**
- Caller must be the configured pool contract.
- No auction may already exist for this invoice.
- Principal must be positive.
- Discount must be ≤ 100% (10,000 bps).
- Duration must be non-zero.

**On success:**
- A new `InvoiceAuction` record is created with status `Open`.
- An `inv_open` event is emitted with auction ID, invoice ID, SME, and principal.
- Bidding window begins immediately.

## Bidding and Escrow

During the open bidding window, any KYC-eligible investor can submit bids. Each bid specifies an amount of the auction's token and a discount percentage. Bids are immutable once placed; bidders can only withdraw non-winning bids (or remaining escrow) after the auction closes.

### `place_bid` Entrypoint

```
place_bid(
  investor: Address,          // Bidder's address
  auction_id: u64,            // Which auction to bid on
  bid_amount: i128,           // Token amount being bid
  discount_bps: u32           // Discount percentage (lower is better)
) -> Result<(), AuctionError>
```

**Preconditions:**
- Auction must exist and have status `Open`.
- Current timestamp must be before `opened_at + duration_secs` (bidding window must be open).
- Investor must be KYC-eligible (pool contract validates via `is_auction_bid_eligible`).
- Bid amount must be ≥ 1% of principal (rounded up), with a 1-stroop floor for small amounts.
- Discount must be ≤ 100% (10,000 bps).
- Auction cannot have more than `MAX_INVOICE_AUCTION_BIDS` total bids.

**On success:**
- Bid funds are transferred from investor to auction contract and held in escrow.
- Investor's escrowed balance is recorded in persistent storage.
- If this bid's discount is strictly lower than the current winning discount, it becomes the new `winning_bid` and `winning_discount_bps`.
- A `bid` event is emitted with auction ID, investor, bid amount, and discount.

### Escrow Mechanics

- **During auction:** Each investor's bids for the same auction are summed into a single escrowed balance per (investor, auction_id) pair.
- **After auction closes:** Only non-winning bids (or remaining escrow from winners who withdrew partial amounts) may be withdrawn.
- **Escrow is NOT burned on loss:** Non-winners retain their full escrowed amount; they reclaim it via `withdraw_bid`.

## Settlement into the Pool

When an invoice's status transitions (e.g., due date approaches or risk threshold triggers), the pool contract may call `settle_invoice_auction` to finalize the auction with the winning bidder. Settlement transfers the winning bid's escrowed funds into the pool and returns the winning bidder's address.

### `settle_invoice_auction` Entrypoint

```
settle_invoice_auction(
  caller: Address,              // Pool contract (required)
  auction_id: u64              // Which auction to settle
) -> Result<Option<Address>, AuctionError>  // Returns winning bidder or None
```

**Preconditions:**
- Caller must be the configured pool contract.
- Auction must exist.

**On success:**
- Auction status transitions to `Settled`.
- If a winning bid exists:
  - Winning bid's escrowed funds are transferred from auction contract to pool.
  - Winning bidder's address is returned.
  - Pool's accounting is updated to reflect the settled claim and winner's position.
- If no bid was placed (empty auction), returns `None`.
- A settlement event is emitted (e.g., `inv_settled` or similar, depending on pool events).

**After settlement:**
- Winning bidder's remaining escrow may be withdrawn via `withdraw_bid`.
- Non-winners' bids may be withdrawn via `withdraw_bid`.

## Expiry Mechanism

If the bidding window closes without settlement (e.g., pool did not call `settle_invoice_auction` before the deadline), the auction expires. Expiry prevents indefinite escrow lockup and allows recovery of non-winning bids.

### `expire_invoice_auction` Entrypoint

```
expire_invoice_auction(
  env: Env,
  auction_id: u64
) -> Result<(), AuctionError>
```

**Preconditions:**
- Auction must exist.
- Auction must have status `Open`.
- Current timestamp must be ≥ `opened_at + duration_secs`.

**On success:**
- Auction status transitions to `Expired`.
- All investors may now withdraw their escrowed bids via `withdraw_bid`.
- An expiry event is emitted (e.g., `inv_expired`).

## Who Funds the Invoice

**Before auction:** The original invoice creator (SME) is responsible for seeking funding and repayment from customers/invoicees.

**At auction settlement:**
- The **winning bidder** becomes the new holder of the invoice's claim.
- The winning bidder's bid amount is credited into the pool as deployed principal.
- The SME receives the difference between the auction's principal and the winning discount.

### Example

If an invoice's principal is 100 units and the winning bid is at a 20% discount (2,000 bps):
- Winning bidder deposits **80 units** to settle the auction.
- Pool credits the bidder **100 units** in deployed principal (at the 20% discount).
- SME receives **80 units** as settlement proceeds.

## Who Holds the Repayment Claim

**After auction settlement:**
- The **pool holds the repayment claim** on behalf of the winning bidder.
- When the invoice is repaid, proceeds flow through the pool's normal repayment pipeline.
- The bidder's yield and principal are credited against their deployed shares, like any other pool investment.

**Claim transfer:**
- If the winning bidder subsequently transfers or trades their pool position (via secondary market), the repayment claim follows the position.
- Repayment credit is allocated based on current claim holder's share token balance (not the original bidder's).

## State Diagram

```
     Open
       |
       +-- [place_bid] --> Open (best discount updated, escrow grows)
       |
       +-- [settle_invoice_auction] --> Settled (winning escrow transferred to pool)
       |
       +-- [expire_invoice_auction] --> Expired (after bidding window closes)
       |
       +-- [withdraw_bid] --> (escrow refund to non-winners or winners post-settlement)
```

## Events

| Event | Payload | Triggered by |
|-------|---------|--------------|
| `inv_open` | `(auction_id, invoice_id, sme, principal)` | `open_invoice_auction` |
| `bid` | `(auction_id, investor, bid_amount, discount_bps)` | `place_bid` |
| `bid_wd` | `(auction_id, investor, escrowed_amount)` | `withdraw_bid` |
| `inv_settled` | (pool-emitted) | Pool's call to `settle_invoice_auction` |
| `inv_expired` | `(auction_id, invoice_id)` | `expire_invoice_auction` |

## Related Documentation

- [Trust Model](./trust-model.md) — Auction's role in collateral liquidation and risk response.
- [Events](./events.md) — Full event namespace and schema.
- [Pool Accounting](./pool-accounting.md) — How auction settlement flows through pool NAV and investor positions.
