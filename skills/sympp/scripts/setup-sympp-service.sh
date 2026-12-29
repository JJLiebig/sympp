#!/usr/bin/env bash
set -euo pipefail

# Skills contains procedures, not a compiler/release. Build an official checkout.
source_root="${XDG_DATA_HOME:-$HOME/.local/share}/symphony-plus-plus/source"
case "${SYMPP_SERVICE_ENGINE:-elixir}" in
  elixir) ref="${SYMPP_SERVICE_REF:-main}" ;;
  blood) ref="${SYMPP_SERVICE_REF:-blood}" ;;
  *) echo 'Set SYMPP_SERVICE_ENGINE to blood or elixir.' >&2; exit 1 ;;
esac
export SYMPP_HOME="${SYMPP_HOME:-$HOME/.agents/splusplus}"
mkdir -p "$SYMPP_HOME/service"
exec {SYMPP_UPDATE_LOCK_FD}>>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sympp-factory-update.lock"
export SYMPP_UPDATE_LOCK_FD
flock -n "$SYMPP_UPDATE_LOCK_FD" || { echo 'Another factory update is running. Retry later.' >&2; exit 1; }
if [[ ! -d "$source_root/.git" ]]; then
  git clone --depth 1 --branch "$ref" https://github.com/JJLiebig/sympp.git "$source_root"
else
  [[ -z "$(git -C "$source_root" status --porcelain)" ]] || { echo 'Service source checkout has local changes.' >&2; exit 1; }
  git -C "$source_root" fetch origin "$ref"
  git -C "$source_root" checkout --detach FETCH_HEAD
fi
if [[ "${SYMPP_SERVICE_ENGINE:-}" == blood && ! -f "$source_root/scripts/install-sympp-blood.sh" ]]; then
  echo 'The selected ref cannot install Blood. Set SYMPP_SERVICE_REF to a revision with Blood service support.' >&2
  exit 1
fi
export SYMPP_SERVICE_REF="$ref"
exec bash "$source_root/scripts/install-sympp-checkout.sh" --setup
