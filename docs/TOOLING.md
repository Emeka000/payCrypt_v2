# Toolchain versions

payCrypt_v2 spans several toolchains. To get reproducible builds across machines
and CI, every supported tool version is pinned in machine-readable files at the
repository root:

| Tool        | Version file      | Pinned version | Install helper                         |
|-------------|-------------------|----------------|----------------------------------------|
| Node.js     | `.nvmrc`          | `20` (20.18.0) | `nvm install` / `asdf install`        |
| npm         | (implied by node) | bundled w/ 20  | —                                      |
| Foundry     | `.tool-versions`  | `1.0.0`        | `foundryup -v 1.0.0`                   |
| Scarb       | `.tool-versions`  | `2.11.4`       | `asdf install scarb 2.11.4`            |
| Cairo       | `.tool-versions`  | `2.11.4`       | `asdf install cairo 2.11.4`            |
| Starknet Foundry (snforge) | `contracts/starknet_contract/Scarb.toml` (`snforge_std`) | `0.43.1` | `snfoundryup -v 0.43.1` |

The Cairo contract also pins its dependencies in `contracts/starknet_contract/Scarb.lock`,
which is committed so `scarb build` resolves identical dependencies offline.

## Using asdf (recommended)

```bash
asdf install            # reads .tool-versions
```

## Using nvm

```bash
nvm install              # reads .nvmrc
nvm use
```

## Verifying versions

`scripts/check-versions.sh` compares the installed toolchain against the pinned
values and fails with the expected vs. actual version on any mismatch:

```bash
bash scripts/check-versions.sh
```

## Solidity contracts (Foundry)

The EVM contracts in `contracts/solidity_contract/` are built and tested with
Foundry. Config lives in `contracts/solidity_contract/foundry.toml`; tests live in
`contracts/solidity_contract/test/`. Fuzz runs default to 1000 and invariant runs
to 100 (depth 15).

Clone the dependency submodules before the first build or test:

```bash
git submodule update --init --recursive contracts/solidity_contract/lib/forge-std contracts/solidity_contract/lib/openzeppelin-contracts
```

Run the suite from the contract directory:

```bash
cd contracts/solidity_contract
forge build                  # compile
forge test -vvv              # unit, fuzz and invariant tests
forge test --match-path test/TaggedEscrow.t.sol   # single file
forge coverage               # line/branch coverage report
forge fmt --check            # formatting check
```

Test naming follows Foundry conventions: `test_*` for unit tests, `testFuzz_*`
for fuzz tests (arguments are randomized), and `invariant_*` for invariant tests
(checked after random sequences of calls). Fund-conservation invariants
(total deposited = total withdrawn + fees + balance) belong in `invariant_*` tests.

### Security audit gate

No Solidity contract may be deployed to mainnet until an external security audit
has been completed and its findings are resolved or explicitly accepted. Record
the auditor, scope (commit hash), report link, and open findings in
`contractAddress.md` or the release record before deploying. Testnet deployments
are not gated on the audit.

## CI

CI runs `bash scripts/check-versions.sh` before building so an outdated runner
fails fast with a clear message instead of producing a subtly different build.

# Frontend bundle budget

The Vite frontend is checked against a size budget on every PR that touches
frontend sources (`.github/workflows/frontend-bundle-size.yml`). The job runs
`npm run build` followed by `npm run check:bundle` (`scripts/check-bundle-size.js`)
and fails if any budget is exceeded.

| Check                         | Budget             | Measured as                                  |
|-------------------------------|--------------------|----------------------------------------------|
| Initial JS                    | < 250 KB gzipped   | Entry chunk + chunks preloaded by `dist/index.html` |
| Total JS                      | < 500 KB gzipped   | Sum of every emitted `.js` file              |
| Per-chunk (`vendor-*`, `index`) | See `BUNDLE_BUDGET` | Raw bytes, before gzip                     |

The budgets live in `scripts/check-bundle-size.js` (`GZIP_BUDGET` and
`BUNDLE_BUDGET`). Change them there, in the same PR that justifies the change.

Run locally after a build:

```bash
npm run build:analyze   # build + budget check
```

## Code-splitting strategy

- **Route-level lazy chunks.** Every page view in `src/App.tsx` is loaded with
  `React.lazy`. Dashboard (`components/Dashboard/UserDashboard`), Auth
  (`components/Auth/AuthPage`) and the Admin views (`components/Admin/*`) each
  emit their own chunk, so non-admin users never download the admin code.
  New route views should follow the same pattern.
- **Vendor chunks.** `vite.config.ts` (`manualChunks`) splits stable and
  heavy libraries into `vendor-*` chunks: React, router, charts, QR, forms,
  Stellar SDK, date utilities, and toast UI. Pages that need a heavy library
  (e.g. recharts, Stellar SDK) pull in its chunk only when visited.
- **Eagerly loaded code** is limited to the app shell (`index`), layout
  components, and the vendor chunks above. Keep new code out of the shell
  unless it is needed on every page.

When the initial JS budget fails, the first fix is usually to lazy-load a
route or move a heavy import behind a dynamic `import()`, not to raise the budget.

## StarkNet contract tests

The Cairo contract in `contracts/starknet_contract/` is tested with Starknet Foundry
(`snforge`). Tests live in `contracts/starknet_contract/tests/`.

### Run locally

Install the pinned toolchain first (Scarb 2.11.4 and snforge 0.43.1, see the table above), then:

```bash
bash scripts/build-starknet.sh   # compile (optional; the test script also compiles)
bash scripts/test-starknet.sh    # build with --locked, then run snforge test
```

`scripts/test-starknet.sh` stores the Scarb cache in `.cache/scarb` (override with
`SCARB_CACHE_DIR`) and fails fast if `scarb` or `snforge` is missing from `PATH`.

You can also run the suite directly from the contract directory:

```bash
cd contracts/starknet_contract && snforge test
```

### Local devnet (optional)

The snforge tests run in Starknet Foundry's built-in test environment, so the test
suite does not need a running devnet. If you want a local network for manual checks
with `sncast` (for example, declaring or deploying `PayCrypt` and `Wallet`), install
[starknet-devnet](https://github.com/0xSpaceShard/starknet-devnet-rs) and start it on
a local port:

```bash
starknet-devnet --port 5050
```

Point `sncast` at `http://127.0.0.1:5050` with a `[sncast.<profile>]` entry in
`contracts/starknet_contract/snfoundry.toml`. Nothing in CI uses this devnet.

### CI

`.github/workflows/starknet-tests.yml` runs `bash scripts/test-starknet.sh` on every
pull request. It installs the same pinned Scarb and snforge versions and prints them
before running the suite.
