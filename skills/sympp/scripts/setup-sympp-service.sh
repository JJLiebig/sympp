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
  target="$(git -C "$source_root" rev-parse HEAD)"
else
  git_status="$(git -C "$source_root" status --porcelain)"
  [[ -z "$git_status" ]] || { echo 'Service source checkout has local changes.' >&2; exit 1; }
  git -C "$source_root" fetch origin "$ref"
  target="$(git -C "$source_root" rev-parse FETCH_HEAD^{commit})"
fi
if ! installer="$(git -C "$source_root" show "$target:scripts/install-sympp-release.sh" 2>/dev/null)"; then
  echo 'This ref lacks the release installer. Retry setup with SYMPP_SERVICE_REF=main.' >&2
  exit 1
fi
export SYMPP_SERVICE_REF="$ref"
exec bash -c "$installer" install-sympp-release.sh --managed "$target"
