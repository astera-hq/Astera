# Contract Upgrades & State Migrations

This document describes the operational upgrade paths for Astera Soroban
contracts and how their persistent storage layout is migrated after an upgrade.
At present, the supported in-place upgrade set is `invoice`, `pool`, and
`credit_score`; contracts outside that set must be redeployed. For the operational deploy runbook see
[`contract-upgrade-guide.md`](./contract-upgrade-guide.md); this document focuses
on the on-chain mechanism and the version/migration hooks added in #397.

## Overview

The supported upgradeable contracts use an in-place WASM upgrade behind a
24-hour timelock, plus a manually-invoked migration hook that transforms
persistent storage when the schema changes between versions. Two independent
version numbers are tracked:

| Function | Returns | Meaning |
| --- | --- | --- |
| `version()` | semantic version struct | The compiled package version (`CARGO_PKG_VERSION`), recorded at `initialize()`. |
| `migration_version()` | `u32` | The applied storage-schema migration level. Starts at `0`, advanced by `run_migration`. |

All upgrade and migration entry points are **admin-only** — the caller must be the
admin recorded at `initialize()` and must authorize the call.

## Upgrade flow (timelocked)

The WASM hash is proposed first and can only be executed once the timelock has
elapsed, giving stakeholders a window to react to a malicious or mistaken
proposal.

```text
admin ──propose_upgrade(wasm_hash)──▶ ProposedWasmHash + UpgradeScheduledAt stored
                                       (emits "upg_prop" with the unlock timestamp)
        ... 24h timelock (UPGRADE_TIMELOCK_SECS) ...
admin ──execute_upgrade()───────────▶ env.deployer().update_current_contract_wasm(hash)
                                       (emits "upgraded")
```

- `propose_upgrade(admin, wasm_hash)` — records the candidate WASM hash and the
  current ledger timestamp.
- `execute_upgrade(admin)` — reverts unless `now >= scheduled_at + 24h`, then
  swaps the contract's WASM via `env.deployer().update_current_contract_wasm`.

Re-proposing simply overwrites the pending hash and resets the timelock.

## Migration flow

After `execute_upgrade` installs new code, persistent storage written by the old
code may need transforming. `run_migration` performs that transformation:

```rust
pub fn run_migration(env: Env, admin: Address) /* -> Result<(), PoolError> in pool */ {
    admin.require_auth();
    // admin check
    let current = migration_version(); // defaults to 0
    if current >= CURRENT_MIGRATION_VERSION {
        return; // idempotent no-op once fully migrated
    }
    // migration arms (current -> current + 1) transform storage here
    set(MigrationVersion, CURRENT_MIGRATION_VERSION);
}
```

Properties:

- **Manual** — run once by the admin immediately after `execute_upgrade`. It is
  not triggered automatically by the upgrade.
- **Idempotent** — once `migration_version() == CURRENT_MIGRATION_VERSION`,
  further calls are a no-op, so it is safe to retry.
- **Forward-only** — each release bumps `CURRENT_MIGRATION_VERSION` by one and
  adds a migration arm transforming the previous layout to the new one.

### Adding a migration

When a release changes the persistent storage layout:

1. Bump `CURRENT_MIGRATION_VERSION` by one in the contract.
2. Add the transformation for the step `current -> current + 1` in
   `run_migration` (read old entries, write the new shape, remove stale keys).
3. Add a test that seeds old-shape state, runs the migration, and asserts the new
   shape and that unrelated state is preserved.

## Upgrade + migration runbook

```bash
# 1. Build and upload the new WASM, capture its hash
stellar contract install --wasm target/wasm32-unknown-unknown/release/<contract>.wasm

# 2. Propose the upgrade (starts the 24h timelock)
stellar contract invoke --id <CONTRACT_ID> --source admin -- \
  propose_upgrade --admin <ADMIN> --wasm_hash <WASM_HASH>

# 3. After 24h, execute the upgrade
stellar contract invoke --id <CONTRACT_ID> --source admin -- execute_upgrade --admin <ADMIN>

# 4. Run the storage migration
stellar contract invoke --id <CONTRACT_ID> --source admin -- run_migration --admin <ADMIN>

# 5. Verify
stellar contract invoke --id <CONTRACT_ID> -- version
stellar contract invoke --id <CONTRACT_ID> -- migration_version
```

## Per-contract status

| Contract | Upgrade path |
| --- | --- |
| `invoice` | Supported in-place WASM upgrade; 24-hour timelock and migration hooks |
| `pool` | Supported in-place WASM upgrade; 24-hour timelock and migration hooks |
| `credit_score` | Supported in-place WASM upgrade; 24-hour timelock and migration hooks |
| `governance`, `insurance`, `access_control`, `arbitration`, `auction`, `compliance`, `oracle_registry`, `referral`, `secondary_market`, `share`, `tranche`, and `types` | Redeploy; no supported in-place upgrade or state migration path in this runbook |

`CURRENT_MIGRATION_VERSION` is currently `1` in each contract that has one;
freshly initialized contracts start at `migration_version() == 0` until
`run_migration` is invoked.

### Redeploy procedure for contracts without an in-place upgrade path

For a contract outside the supported `invoice`, `pool`, and `credit_score`
upgrade set:

1. Build and upload the replacement WASM, then deploy a new contract instance
   and record its new contract ID.
2. Initialize the new instance with the same network configuration and
   authorized roles required by the contract.
3. Export, transform, and import persistent application state using the
   contract's deployment/migration tooling. Do not assume the old storage layout
   is compatible with the new instance.
4. Update dependent contract addresses and SDK/application configuration to the
   new contract ID.
5. Verify reads, authorization, and representative transactions on a non-production
   environment before switching production traffic.
6. Retire or pause the old instance after dependent systems are confirmed on the
   new instance.
