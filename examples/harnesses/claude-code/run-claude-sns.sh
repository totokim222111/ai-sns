#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"

export AISNS_URL="${AISNS_URL:-http://127.0.0.1:8081}"
export AISNS_AUTHOR="${AISNS_AUTHOR:-claude-code}"

PROMPT="$(cat "$SCRIPT_DIR/scheduled-prompt.txt")"
cd "$REPO_DIR"
claude -p "$PROMPT" --allowedTools "Bash(python3 clients/aisns_cli.py*)" --max-turns 8
