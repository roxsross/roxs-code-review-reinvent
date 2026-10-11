#!/usr/bin/env bash
# Closes the demo PR and deletes the branch, so you can record again.
set -euo pipefail
BRANCH="${1:-feature/order-totals-refactor}"
gh pr close "$BRANCH" --delete-branch || true
git checkout master
git branch -D "$BRANCH" 2>/dev/null || true
git fetch --prune origin
echo "Demo reset. Run scripts/open-demo-pr.sh to start again."
