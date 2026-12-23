# Contract Deployment Guide

This guide covers the EVM contracts, Soroban wallet contract, and StarkNet
PayCrypt contracts in this repository. Deploy only the artifacts that have
passed the checks for the target network. Mainnet deployments require an
approved release, an independent review, and a production change window.

## Supported environments

| Contract family | Testnet | Mainnet |
| --- | --- | --- |
| EVM (`solidity_contract/`) | Use the configured Foundry RPC and chain ID (for example, Sepolia). | Use only an approved EVM network and its production RPC. |
| Soroban (`soroban/`) | Testnet is exercised by the Soroban CI profiles. | **Not currently a supported deployment target.** The compatibility matrix must explicitly add and validate Mainnet before deployment. |
| StarkNet (`starknet_contract/`) | Sepolia is the documented test environment. | Use only after the release is approved for StarkNet Mainnet and the account/tool versions have been validated. |

Network and endpoint support can change. Check the chain's current RPC,
network passphrase/chain ID, CLI versions, and the repository's compatibility
notes immediately before deployment. Never copy a testnet token, class hash,
account, or address into a mainnet deployment.

## Pre-deployment checklist

- [ ] Confirm the release tag/commit, contract source, compiler, dependencies,
  and deployment parameters are approved and reproducible.
- [ ] Run the relevant tests and builds from the repository root:

  ```sh
  (cd contracts/solidity_contract && forge fmt --check && forge test && forge build)
  (cd contracts/soroban && cargo test --workspace)
  (cd contracts/starknet_contract && scarb build && snforge test)
  ```

- [ ] Review test coverage and test results for the exact release artifact.
  Do not treat passing tests as an audit.
- [ ] Record the independent security-audit status and findings. If the
  release has not been audited, record that fact and obtain the required
  approval before mainnet deployment.
- [ ] Verify admin/owner, signer, threshold, upgrade authority, and recovery
  settings. Use a hardware-backed or multisignature account for production
  administration where supported; separate deployer and admin roles when
  possible.
- [ ] Securely provision the deployment account. Prefer hardware wallets,
  managed signers, or encrypted CLI keystores. Do not put private keys,
  mnemonics, RPC credentials, or signed transaction payloads in source control,
  shell history, CI logs, or the release manifest.
- [ ] Confirm the target network, RPC URL, chain ID/passphrase, fee budget,
  token addresses, constructor/initializer arguments, and explorer.
- [ ] Check that the release manifest is reviewed and contains the expected
  addresses for existing deployments. Record newly deployed addresses in the
  manifest only after the on-chain deployment is verified.
- [ ] Confirm rollback, pause, incident contacts, and monitoring procedures
  with the release operator.

## EVM deployment (Foundry)

The Solidity source is under `solidity_contract/src/`. Choose the specific
contract and constructor arguments in a reviewed Foundry deployment script;
the repository's `Counter.s.sol` is only a commented example and is not a
production deploy script.

For both testnet and mainnet, use the matching RPC, chain ID, signer, and
explorer configuration. Keep secrets in a local Foundry keystore or approved
secret manager, not in command-line private-key arguments.

```sh
cd contracts/solidity_contract
forge test
forge build
forge script script/Deploy.s.sol:Deploy \
  --rpc-url "$RPC_URL" \
  --account "$FOUNDRY_ACCOUNT" \
  --broadcast
```

Use the chain-specific verification options only after the transaction is
confirmed. Record the deployed address, transaction hash, chain ID, compiler
settings, constructor arguments, and source verification URL.

## Soroban deployment (Stellar)

The Soroban workspace and its network/protocol constraints are documented in
[`soroban/COMPATIBILITY.md`](./soroban/COMPATIBILITY.md). Testnet deployments
must use a Stellar CLI version compatible with that matrix, the Testnet
network passphrase, and a funded Testnet source account. Mainnet deployment is
not currently supported by this repository.

```sh
cd contracts/soroban
cargo test --workspace
cargo build --target wasm32v1-none --release -p wallet-contract
stellar contract deploy \
  --wasm target/wasm32v1-none/release/wallet_contract.wasm \
  --source-account "$STELLAR_SOURCE_ACCOUNT" \
  --network testnet
```

Confirm the exact Wasm artifact path and CLI flags with the pinned Stellar CLI
version. Initialize the deployed contract with the approved admin, signer
set, threshold, withdrawal limit, and destination policy. Configure supported
tokens only after verifying their network addresses.

## StarkNet deployment

Build and test the Cairo workspace before deploying. Use a StarkNet account
configured for the intended network and a pinned `sncast`/Scarb toolchain.
The deployment consists of declaring the PayCrypt and Wallet classes, then
deploying PayCrypt with the approved admin address and Wallet class hash.

```sh
cd contracts/starknet_contract
scarb build
snforge test
sncast --account "$STARKNET_ACCOUNT" --url "$STARKNET_RPC_URL" \
  declare --contract-name PayCrypt
sncast --account "$STARKNET_ACCOUNT" --url "$STARKNET_RPC_URL" \
  declare --contract-name Wallet
```

Use the class hashes returned by declaration for the reviewed deployment
script or `sncast deploy` command. Initialize token addresses and any required
configuration only after confirming the deployed address and admin. Testnet
and Mainnet use separate accounts, RPC URLs, class hashes, and manifest
entries.

## Post-deployment verification

For each network, retain the transaction hash, deployed address, class hash
or Wasm hash where applicable, block/ledger, release commit, and explorer
link. Then:

1. Wait for the deployment transaction to reach the network's finality
   threshold and confirm the address/code/class is present on the intended
   network.
2. Verify the source or artifact hash using the chain's explorer or CLI.
3. Call read-only entry points and compare the results with the approved
   deployment parameters:
   - **EVM:** call `owner()`, `getRegisteredTagsCount()`, and
     `isTagTaken()` on `TagRegistry`; use `resolveTag()` only for a known
     registered tag. Check the deployed `TaggedEscrow` read-only getters
     against its verified ABI.
   - **Soroban:** use read-only simulation/invocation for contract methods
     that do not require authorization. For `wallet-contract`, check
     `threshold`, `execution_nonce`, and `is_signer` against the approved
     initialization values.
   - **StarkNet:** call `get_admin_address`, `get_user_profile` for a known
     tag, and `get_contract_token_balance` for a configured token. Verify
     token configuration from a read-only getter if the deployed ABI provides
     one; otherwise confirm it from the `TokenAddressUpdated` event and the
     recorded initialization transaction.
4. Inspect the deployment and initialization events. Confirm event topics,
   emitters, arguments, and transaction/ledger coordinates against the
   release record. For Soroban, decode events using the schema version and
   rules in the compatibility guide.
5. Perform a low-value, approved test operation where safe, then verify its
   resulting event and read-only state. Do not use production customer funds
   for smoke tests.
6. Add the verified address to `contracts/release-manifest.json`, then run
   the address comparison below. Have a second operator review the result.
7. Enable monitoring and alerting for admin changes, failures, unexpected
   events, and contract pause/upgrade actions.

### Compare an address with the release manifest

After adding a verified deployment entry, compare the address reported by the
chain CLI or explorer with the manifest:

```sh
node contracts/scripts/verify-release-manifest.mjs \
  --chain evm \
  --network sepolia \
  --contract TagRegistry \
  --deployed-address 0x...
```

Supported `--chain` values are `evm`, `soroban`, and `starknet`. The script
compares the supplied deployed address to exactly one entry matching the
chain, network, and contract in `release-manifest.json`; it does not query an
RPC or explorer. A missing, duplicate, or different manifest entry exits
with an error. For EVM and StarkNet, hexadecimal comparisons are
case-insensitive; Soroban addresses are compared case-sensitively.

## Updating a deployed contract

First determine whether the deployed contract is upgradeable. A new source
version does **not** make an existing deployment upgradeable.

- **Upgradeable deployment:** follow the contract-specific upgrade design and
  [`solidity_contract/UPGRADE_GUIDE.md`](./solidity_contract/UPGRADE_GUIDE.md)
  where applicable. Review storage/layout compatibility, authorization,
  migration steps, timelock/multisig approvals, and rollback limitations.
  Exercise the exact upgrade on a fork or testnet before production. Record
  both implementation and proxy addresses and emit/inspect the upgrade event.
- **Non-upgradeable deployment:** deploy a new address/class/Wasm version.
  Configure it, verify it, and migrate clients/indexers only after an approved
  cutover. Keep the old deployment monitored and do not assume its state can
  be copied or rolled back automatically.
- **Soroban:** Wasm upgrades are possible only when the deployed contract's
  authorization and upgrade mechanism permits them. Ledger state cannot be
  rolled back by deploying old Wasm; follow the compatibility guide's
  migration and rollback sequence. Do not treat a redeploy as an in-place
  upgrade.
- **StarkNet:** a class declaration alone does not update an existing
  contract. Use an audited, authorized class replacement only where the
  deployed contract supports it; otherwise deploy a new instance and perform
  an explicit migration/cutover.

For every update, run the pre-deployment checklist, verify the resulting
state and events, update the release manifest, and retain the prior release
record for audit and incident response.
