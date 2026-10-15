#!/usr/bin/env bash
# Opens the demo PR: 6 hidden risks, tests still green. Expected findings: eval/golden/hidden-risk.
# Requires git and gh (authenticated) with push access.
set -euo pipefail

BRANCH="${1:-feature/order-totals-refactor}"
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

git checkout master
git pull --ff-only
git fetch --prune origin
git checkout -B "$BRANCH"

cp demo/hidden-risk/src/orders.js src/orders.js
cp demo/hidden-risk/src/config.js src/config.js
cp demo/hidden-risk/test/orders.test.js test/orders.test.js
cp demo/hidden-risk/test/server.test.js test/server.test.js
cp demo/hidden-risk/test/config.test.js test/config.test.js
cp demo/hidden-risk/infra/iam/orders-api-policy.json infra/iam/orders-api-policy.json

npm test   # still green: that is the point of the demo

git add src/orders.js src/config.js test/orders.test.js test/server.test.js \
  test/config.test.js infra/iam/orders-api-policy.json
git commit -m "refactor: clearer order totals for invoice service"
git push -u origin "$BRANCH" --force-with-lease

gh pr create \
  --base master \
  --head "$BRANCH" \
  --title "refactor: clearer order totals for invoice service" \
  --body-file demo/pr-body.md

echo "PR opened. Watch the 'Kiro AI review' check and the PR comment."
