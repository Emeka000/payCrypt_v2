#!/usr/bin/env bash
# test-starknet.sh — build and run the Cairo/Starknet contract test suite with
# Starknet Foundry (snforge), using the same project-owned Scarb cache as
# build-starknet.sh.
#
# Key points (see issue #1125):
#   * Tests run in snforge's in-process Starknet environment, so no external
#     devnet process is needed. See docs/TOOLING.md for optional devnet setup.
#   * XDG_CACHE_HOME points Scarb's cache at a directory we own (defaults to
#     <repo>/.cache/scarb), keeping it fully under CI control.
#   * `--locked` resolves dependencies from the committed Scarb.lock.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACT_DIR="$REPO_ROOT/contracts/starknet_contract"
CACHE_DIR="${SCARB_CACHE_DIR:-$REPO_ROOT/.cache/scarb}"
export XDG_CACHE_HOME="$CACHE_DIR"
export SCARB_TARGET_DIR="${SCARB_TARGET_DIR:-$REPO_ROOT/target/starknet}"

for tool in scarb snforge; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "==> '$tool' not found. Install the pinned version (see docs/TOOLING.md)." >&2
    exit 1
  fi
done

echo "==> Starknet tests (cache dir: $CACHE_DIR)"
echo "==> [dependency resolution] using Scarb.lock"

if (cd "$CONTRACT_DIR" && scarb build --locked && snforge test); then
  echo "==> Starknet contract tests passed."
  exit 0
fi

echo "==> Starknet contract tests failed." >&2
exit 1
