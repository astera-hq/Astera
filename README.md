# Astera

[![Soroban Contracts CI](https://github.com/astera-hq/Astera/actions/workflows/contracts.yml/badge.svg?branch=main)](https://github.com/astera-hq/Astera/actions/workflows/contracts.yml)
[![codecov](https://codecov.io/gh/astera-hq/Astera/branch/main/graph/badge.svg)](https://codecov.io/gh/astera-hq/Astera)

**Real World Assets on Stellar. Invoice financing for emerging markets.**

Astera lets SMEs tokenize unpaid invoices as Soroban-based RWA tokens. Community investors
fund a USDC liquidity pool. Smart contracts handle escrow, repayment, and yield distribution.
Every paid invoice builds an on-chain credit history.

---

## Architecture

Astera is organized into on-chain Soroban contracts, a Next.js application,
off-chain services, and a reusable TypeScript SDK.

```mermaid
flowchart TB
  User[SMEs / Investors / Admins] --> Frontend[Next.js frontend]
  Frontend --> SDK[packages/sdk]
  SDK --> Contracts[Soroban contracts]
  Contracts --> Invoice[invoice]
  Contracts --> Pool[pool]
  Contracts --> Risk[auction / insurance]
  Services[indexer / oracle-service / compliance-service] <--> Contracts
  Frontend --> Services
```

| Component | Purpose |
| --- | --- |
| `contracts/invoice` | Issues invoice records and manages verification, funding, repayment, and default states |
| `contracts/pool` | Manages liquidity, deposits, invoice funding, repayment, collateral, and yield accounting |
| `contracts/oracle_registry` | Coordinates stake-weighted oracle verification and consensus |
| `contracts/credit_score` | Stores borrower credit data and computes on-chain credit scores |
| `contracts/share` | Represents investor pool ownership and share balances |
| `contracts/governance` | Coordinates governance proposals, voting, and execution |
| `contracts/access_control` | Provides role-based and multisignature authorization |
| `contracts/compliance` | Stores compliance decisions used to gate protocol actions |
| `contracts/insurance` | Manages the default-insurance reserve, coverage, and claims |
| `contracts/referral` | Tracks referrals and referral rewards |
| `contracts/secondary_market` | Supports secondary-market listings and settlement of pool positions |
| `contracts/auction` | Runs invoice-auction clearing and Dutch auctions for collateral sales |
| `contracts/tranche` | Manages tranche-based funding, deposits, and withdrawals |
| `contracts/arbitration` | Handles structured dispute resolution and arbitration outcomes |
| `frontend` | Next.js web application for SMEs, investors, and protocol operators |
| `indexer` | Ingests and exposes indexed Stellar contract events and protocol activity |
| `oracle-service` | Supplies off-chain oracle data to the on-chain oracle workflows |
| `compliance-service` | Performs off-chain screening and compliance checks |
| `packages/sdk` | Typed TypeScript clients, generated contract bindings, and shared helpers for integrations |

## Contracts

### Invoice Contract

- `create_invoice` — SME mints an invoice token with amount, debtor, due date
- `mark_funded` — Called by pool when invoice is funded
- `mark_paid` — SME or pool marks invoice as repaid
- `mark_defaulted` — Pool flags missed repayment

### Pool Contract

- `initialize` — Sets admin, first accepted stablecoin (`initial_token`), and invoice contract
- `add_token` / `remove_token` — Admin maintains a whitelist of accepted stablecoin SAC addresses
- `deposit` — Investor deposits a whitelisted stablecoin into the pool (positions are per token)
- `init_co_funding` — Admin opens an invoice for co-funding in a specific stablecoin
- `commit_to_invoice` — Investors commit **available balance in that invoice’s token** until the principal target is met
- `repay_invoice` — SME repays principal + simple interest (8% APY default) **in the same token the invoice was funded with**
- `withdraw` — Investor withdraws available (undeployed) balance **in the chosen token**

### Oracle Registry Contract

N-of-M staked oracle consensus network for invoice verification (opt-in — the invoice
contract's original 1-of-2 primary/secondary oracle flow keeps working unmodified
unless an admin sets `require_consensus_verification`).

- `register_oracle` / `deregister_oracle` — stake-backed oracle registration, with a
  configurable cooldown before stake is returned
- `open_verification_round` — anyone can open a `VerificationRound` for an invoice
  awaiting verification
- `submit_vote` — stake-weighted vote; once approving or rejecting weight crosses the
  quorum threshold, the registry calls back into the invoice contract's `consensus_verify`
- `expire_round` / `admin_resolve_round` — a round that never reaches quorum expires
  rather than blocking the invoice forever, and an admin fallback resolves it
- `slash_oracle` — admin/governance penalty for a proven-bad verdict

---

## Getting Started

Start with the guide that matches how you want to work:

- [Local Development with Docker Compose](docs/local-development.md)
- [Windows/WSL2 Setup Guide](docs/windows-wsl-setup.md)
- [Testnet Deployment Guide](docs/deployment.md)
- [Smart Contract Interaction Guide](docs/interacting-with-contracts.md)
- [Co-funding Lifecycle and Refund Semantics](docs/co-funding.md)

### Rapid Local Development (Docker Compose)

We provide a Docker Compose workflow for the Stellar local network, the Next.js
frontend, a contracts development shell, mock services, and the optional local
indexer.

```bash
docker compose up --build
```

After the stack is ready:

- **Frontend** is available at http://localhost:3000
- **Stellar Horizon/RPC** is available at http://localhost:8000
- **Mock Services** are available at http://localhost:4000

Read the full [local development guide](docs/local-development.md) before the
first run. It explains the required frontend env file, manual contract workflow,
common failures, and reset commands.

---

### Manual Setup

### Prerequisites

If you are on Windows, we strongly recommend using WSL2. See our [Windows/WSL2 Setup Guide](docs/windows-wsl-setup.md) for details.

- [Rust + Cargo](https://rustup.rs/)
- [Stellar CLI](https://developers.stellar.org/docs/tools/developer-tools/stellar-cli)
- [Node.js 20+](https://nodejs.org/)
- [Freighter wallet](https://www.freighter.app/) browser extension

### 1. Build contracts

```bash
cd astera
cargo build --target wasm32-unknown-unknown --release
```

### 2. Deploy to Testnet

```bash
# Fund a testnet account
stellar keys generate --global deployer --network testnet
stellar keys fund deployer --network testnet

# Deploy invoice contract
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/invoice.wasm \
  --source deployer \
  --network testnet

# Deploy pool contract
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/pool.wasm \
  --source deployer \
  --network testnet
```

### 3. Initialize contracts

```bash
# Initialize invoice contract
stellar contract invoke \
  --id <INVOICE_CONTRACT_ID> \
  --source deployer \
  --network testnet \
  -- initialize \
  --admin <YOUR_ADDRESS> \
  --pool <POOL_CONTRACT_ID>

# Initialize pool contract
stellar contract invoke \
  --id <POOL_CONTRACT_ID> \
  --source deployer \
  --network testnet \
  -- initialize \
  --admin <YOUR_ADDRESS> \
  --usdc_token <USDC_TOKEN_ID> \
  --invoice_contract <INVOICE_CONTRACT_ID>
```

### 4. Run frontend

```bash
cd frontend
cp .env.example .env.local
# Fill in contract IDs in .env.local

npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## User Flows

### SME Flow

1. Connect Freighter wallet
2. Go to **New Invoice** — fill debtor, amount, due date
3. Sign transaction — invoice minted on Stellar
4. Monitor status on **Dashboard** — see funding, credit score
5. When customer pays, call `repay_invoice` to settle

### Investor Flow

1. Connect Freighter wallet
2. Go to **Invest** — choose a whitelisted stablecoin and deposit into the pool
3. Pool admin deploys liquidity to approved invoices
4. When invoices are repaid, yield accumulates in the pool
5. Withdraw available balance anytime

---

## Testnet USDC

Use the Stellar testnet USDC asset or deploy a mock token:

```bash
stellar contract invoke \
  --id <TOKEN_ID> \
  --source deployer \
  --network testnet \
  -- mint \
  --to <YOUR_ADDRESS> \
  --amount 1000000000000
```

---

## Deployment

### Frontend Deployment

Deploy your own instance of the Astera frontend with one click:

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/astera-hq/Astera&root-directory=frontend&env=NEXT_PUBLIC_NETWORK,NEXT_PUBLIC_INVOICE_CONTRACT_ID,NEXT_PUBLIC_POOL_CONTRACT_ID,NEXT_PUBLIC_USDC_TOKEN_ID)

For detailed instructions on various hosting options, see the [Frontend Deployment Guide](docs/frontend-deployment.md).

### Testnet Deployment

For development and testing, see the [Testnet Deployment Guide](docs/deployment.md) for step-by-step instructions.

### Mainnet Deployment

For production deployment, see the comprehensive [Mainnet Deployment Guide](docs/mainnet-deployment.md) which includes:

- Pre-deployment security checklist
- Contract verification procedures
- Monitoring and alerting setup
- Rollback and emergency procedures
- Post-deployment verification steps

For upgrade runbooks and migration safety checks, see the [Contract Upgrade Guide](docs/contract-upgrade-guide.md).

For safely testing contract upgrades before deployment, see the [Upgrade Dry-Run Guide](docs/upgrade-dry-run.md).

**⚠️ Important:** Mainnet deployment involves real assets. Complete all security audits and testing before deploying to production.

---

## Network Information

### Testnet

- **RPC:** https://soroban-testnet.stellar.org
- **Horizon:** https://horizon-testnet.stellar.org
- **Explorer:** https://stellar.expert/explorer/testnet

### Mainnet

- **RPC:** https://soroban-mainnet.stellar.org
- **Horizon:** https://horizon.stellar.org
- **Explorer:** https://stellar.expert/explorer/public

---

## Continuous Integration

The [`contracts.yml`](.github/workflows/contracts.yml) workflow runs on every push
to `main` and on every pull request targeting `main`. It:

- Installs Rust stable with the `wasm32-unknown-unknown` target
- Caches `~/.cargo/registry` and `target/` via `Swatinem/rust-cache`
- Builds the workspace with `cargo build --target wasm32-unknown-unknown --release`
- Runs `cargo test` for each contract (`invoice`, `pool`, `credit_score`)

### Branch protection

Branch protection for `main` should be configured so that:

- Pull requests cannot be merged unless the **`Build & test Soroban contracts`** check passes.
- Direct pushes to `main` are disabled (PRs only).

To apply, in GitHub: **Settings → Branches → Branch protection rules → Add rule** for
`main`, enable **Require status checks to pass before merging**, and select
`Build & test Soroban contracts` from the list of checks.

### Code coverage

CI uploads coverage to [Codecov](https://codecov.io/gh/astera-hq/Astera) as two independent
flags, each with its own PR status check (configured in [`codecov.yml`](codecov.yml)):

| Flag        | Source                               | Target |
| ----------- | ------------------------------------- | ------ |
| `contracts` | `cargo llvm-cov` over the whole Rust workspace | 80% |
| `frontend`  | `next test -- --coverage` (Jest)      | 70%    |

A PR fails the corresponding status check if it drops a flag's coverage by more than the
configured 1% threshold. Uploading requires a `CODECOV_TOKEN` repository secret from
codecov.io; until that secret is set, the upload steps no-op (`fail_ci_if_error: false`)
rather than failing CI outright.

---

## 🤝 Contributing

We welcome contributions from developers of all experience levels! Whether you're fixing bugs, improving documentation, adding features, or participating in the Wave Program, your work helps advance tokenized RWA solutions on Stellar.

**Getting started:**
- Read our [CONTRIBUTING.md](CONTRIBUTING.md) for a complete guide on how to set up your environment, run tests, and submit pull requests
- Check out [good first issue](https://github.com/astera-hq/Astera/labels/good%20first%20issue) labels for beginner-friendly tasks
- See the [security checklist](CONTRIBUTING.md#-security-checklist) before submitting smart contract changes
- Report vulnerabilities privately using the [security policy](SECURITY.md)

For more details on issue labels, workflow, and coding standards, please refer to [CONTRIBUTING.md](CONTRIBUTING.md).

---

- **Task:** Add SME onboarding verification — prevent duplicate SME accounts
- **Reward:** $10
- **Source:** GitHub-Paid
- **Date:** 2026-04-27
