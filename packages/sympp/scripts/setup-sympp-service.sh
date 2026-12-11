#!/usr/bin/env bash
set -euo pipefail

# Skills contains procedures, not a compiler/release. Build an official checkout.
export XDG_DATA_HOME="$(realpath -ms "${XDG_DATA_HOME:-$HOME/.local/share}")"
service_name="${SYMPP_SERVICE_NAME:-sympp}"
[[ "$service_name" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo 'Invalid service name.' >&2; exit 1; }
source_root="$XDG_DATA_HOME/symphony-plus-plus/source-$service_name"
ref="${SYMPP_SERVICE_REF:-main}"
export SYMPP_INSTALL_ORIGIN=https://github.com/JJLiebig/sympp.git
export SYMPP_HOME="${SYMPP_HOME:-$HOME/.agents/splusplus}"
mkdir -p "$SYMPP_HOME/service"
exec {SYMPP_UPDATE_LOCK_FD}>>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sympp-factory-update.lock"
export SYMPP_UPDATE_LOCK_FD
flock -n "$SYMPP_UPDATE_LOCK_FD" || { echo 'Another factory update is running. Retry later.' >&2; exit 1; }
if [[ ! -d "$source_root/.git" ]]; then
  git clone --depth 1 --branch "$ref" "$SYMPP_INSTALL_ORIGIN" "$source_root"
else
  [[ -z "$(git -C "$source_root" status --porcelain)" ]] || { echo 'Service source checkout has local changes.' >&2; exit 1; }
  git -C "$source_root" fetch "$SYMPP_INSTALL_ORIGIN" "$ref"
  git -C "$source_root" checkout --detach FETCH_HEAD
fi
export SYMPP_SERVICE_REF="$ref"
exec bash "$source_root/scripts/install-sympp-checkout.sh"
