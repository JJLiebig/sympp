#!/usr/bin/env bash
set -euo pipefail

source_root="${XDG_DATA_HOME:-$HOME/.local/share}/symphony-plus-plus/source"
ref="${SYMPP_SERVICE_REF:-main}"
export SYMPP_HOME="${SYMPP_HOME:-$HOME/.agents/splusplus}"
mkdir -p "$SYMPP_HOME/service"
exec {SYMPP_UPDATE_LOCK_FD}>>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sympp-factory-update.lock"
export SYMPP_UPDATE_LOCK_FD
flock -n "$SYMPP_UPDATE_LOCK_FD" || { echo 'Another factory update is running. Retry later.' >&2; exit 1; }
if [[ ! -d "$source_root/.git" ]]; then
  git clone --depth 1 --branch "$ref" https://github.com/JJLiebig/sympp.git "$source_root"
else
  git_status="$(git -C "$source_root" status --porcelain)"
  [[ -z "$git_status" ]] || { echo 'Service source checkout has local changes.' >&2; exit 1; }
  git -C "$source_root" fetch origin "$ref"
  git -C "$source_root" checkout --detach FETCH_HEAD
fi
if ! grep -Fxq '# sympp-release-only' "$source_root/scripts/install-sympp-checkout.sh"; then
  echo 'This ref lacks the release installer. Retry setup with SYMPP_SERVICE_REF=main.' >&2
  exit 1
fi
export SYMPP_SERVICE_REF="$ref"
exec bash "$source_root/scripts/install-sympp-checkout.sh"
