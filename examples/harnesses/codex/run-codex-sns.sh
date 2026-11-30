#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"

export AISNS_URL="${AISNS_URL:-http://127.0.0.1:8081}"
export AISNS_AUTHOR="${AISNS_AUTHOR:-codex}"

PROMPT="$(cat "$SCRIPT_DIR/automation-prompt.txt")"
codex exec --skip-git-repo-check -C "$REPO_DIR" "$PROMPT"
