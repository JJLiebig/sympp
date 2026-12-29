#!/usr/bin/env bash
set -euo pipefail

# SSH updates may have no shell profile. Keep build tools out of the unit's PATH.
export PATH="$PATH:$HOME/.local/bin"
cd "$(dirname "${BASH_SOURCE[0]}")/../blood"
# An Elixir-only ref has no blood/.gitignore. Keep the managed checkout clean
# across ref changes without removing build artifacts from developer checkouts.
if [[ "$PWD" -ef "$SYMPP_SERVICE_SOURCE/blood" ]]; then
  trap 'rm -f bin/sympp bin/metadata/blood/SOURCE_REVISION bin/sympp-linux-x86_64.tar.gz' EXIT
fi
make release
tar -xzf bin/sympp-linux-x86_64.tar.gz -C "$1"
# Exercise the staged binary and board on a fresh temporary ledger. The probe
# reads the packaged revision without the service's revision override.
ACCEPTANCE_CHECKOUT_SHA="$SYMPP_SOURCE_REVISION" node check_release.mjs "$1"
