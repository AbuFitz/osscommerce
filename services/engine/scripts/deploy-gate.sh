#!/usr/bin/env bash
# Run before deploying the engine to ANY environment, and before merging a Vendure upgrade. Exits non-zero unless every tenant-isolation suite passes on a real PostgreSQL.
# It does not deploy anything. A deployment that has not passed this gate on the exact commit being shipped is not allowed.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/test-postgres.sh start
npx tsc --noEmit
npx tsx --test --test-concurrency=1 src/identity/*.test.ts src/isolation/*.test.ts src/cell/payments-isolation.pg.test.ts src/cell/tenancy.test.ts src/cell/adversarial.test.ts
echo "tenant isolation gate: PASSED for $(git rev-parse --short HEAD 2>/dev/null || echo 'uncommitted tree')"
