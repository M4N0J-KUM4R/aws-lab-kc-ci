#!/usr/bin/env bash
set -euo pipefail

version=0.1.1
prefix="${BLOOD_BROWSER_PREFIX:-$HOME/.local}"
binary="$prefix/bin/blood-browser"
url="${BLOOD_BROWSER_INSTALL_URL:-https://raw.githubusercontent.com/context-dot-dev/blood-browser/v${version}/install.sh}"

installed() {
  [[ -x "$binary" ]] && "$binary" version 2>/dev/null | grep -Eq "blood-browser ${version}([[:space:]]|$)"
}

if ! installed; then
  installer=$(mktemp)
  trap 'rm -f "$installer"' EXIT
  for attempt in 1 2 3 4; do
    : > "$installer"
    if curl -fSL --proto '=https' --proto-redir '=https' \
      --retry 5 --retry-all-errors --retry-delay 2 --max-time 60 \
      -o "$installer" "$url" \
      && [[ -s "$installer" ]] \
      && sh "$installer" --prefix "$prefix" --version "v${version}" \
      && installed; then
      break
    fi
    if (( attempt == 4 )); then
      echo "Blood Browser ${version} installation failed after ${attempt} attempts" >&2
      exit 1
    fi
    sleep "$((attempt * 3))"
  done
fi

if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$prefix/bin" >> "$GITHUB_PATH"
fi
"$binary" version
