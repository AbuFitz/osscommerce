# ADR 0012: One plan, no platform transaction fee

Status: accepted (2026-11-28). Supersedes the fee and tier parts of ADR 0002, 0008 and 0009.

## Decision
- One standard plan: **£39 per month** and a **£479 one-off website build fee**.
- **No platform transaction fee.** The earlier 0.5% fee and the tiered plans (Commerce, Plus, "from" prices) are removed.
- Merchants pay Stripe's standard processing fees directly on their own connected account.
- Exceptional infrastructure usage and bespoke enterprise requirements may be quoted separately.

## Consequences
- Charges are direct charges with no `application_fee_amount`. Payment verification rejects any payment that carries one, and ledger reconciliation flags it as `unexpected_application_fee`.
- Refunds return nothing to the merchant on our side; Stripe keeps its own processing fee.
- `packages/contracts/src/plans.ts` holds a single seed plan; the fee schedule and fee fields are gone, and agreements carrying them are refused.
- The marketing site calculator shows what the customer pays, Stripe's cost and what the merchant receives, with no platform line.
- Economics rest on subscription and build fee alone (`docs/economics`), so per-merchant infrastructure cost must stay well under £39: this is why the shared-cell direction (ADR 0001 reopened note) matters.
- Live Stripe products, prices and subscriptions are untouched by this change. The `FEE_BP` Railway variable is now unused and can be removed at the next approved deploy.
- Still to confirm: VAT, build scope, support allowance (`COMMERCIAL_CONFIRMED`).
