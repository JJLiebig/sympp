#!/usr/bin/env bash
set -euo pipefail

# SSH updates may have no shell profile. Keep build tools out of the unit's PATH.
export PATH="$PATH:$HOME/.local/bin"
cd "$(dirname "${BASH_SOURCE[0]}")/../blood"
make release
tar -xzf bin/sympp-linux-x86_64.tar.gz -C "$1"
# Exercise the staged binary and board on a fresh temporary ledger. The probe
# reads the packaged revision without the service's revision override.
ACCEPTANCE_CHECKOUT_SHA="$SYMPP_SOURCE_REVISION" node check_release.mjs "$1"
