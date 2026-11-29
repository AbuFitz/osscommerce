# Multi-tenant payments

Status: implemented and tested on one engine with real PostgreSQL and two merchants (`services/engine/src/cell/payments-isolation.pg.test.ts`). Not deployed. Phase 2 of the shared-cell direction (ADR 0001, reopened note).

## What changed
Nothing merchant-specific lives in process-wide configuration any more. `CellPlugin` used to hold one connected account, one publishable key, one store id, one checkout gate and one order adapter; those were per cell by construction and so were single-merchant. They are now resolved **per request, event or job** from a trusted key.

| Concern | Before | Now |
|---|---|---|
| Connected account, publishable key, store id | `CellPlugin.options` (one value per process) | `MerchantDirectory`, keyed by the request's channel, or by the connected account on a signature-verified event |
| Checkout availability | one gate for the process | `CheckoutGates.for(storeId)`: independent reasons per merchant |
| Webhook secret | one per cell | one per Connect **endpoint** (platform-level, several only while rotating). The signed `account` selects the merchant |
| Order lookups for webhooks | by order code across the whole database | scoped to the merchant's channel on every read and write |
| Payment and refund handler | closed over one account | resolves the merchant from `ctx.channelId` on every call |
| Outbox / background jobs | stamped with the cell's store id | stamped with the merchant that owns the order's channel; a sweep over the whole cell attributes every event correctly |
| Staff invitations | cell store id | merchant of the request's channel |
| Control routes | one cell-wide checkout switch | `storeId` required; sequence ordering per (merchant, source); unknown store is a 404 and creates nothing |

## Where the merchant comes from (and where it cannot)
- **Requests:** the channel Vendure resolves from the `vendure-token`. A shopper's basket belongs to that channel's session, so a basket cannot be paid through another merchant's channel. No argument, header or body field can name a merchant or an account.
- **Stripe events:** the connected account inside the payload, only after the signature has verified. Unknown account, no account, or an event whose `storeId` metadata names another store: refused (400), nothing applied.
- **Control routes:** HMAC-signed with the cell's control secret. The portal sends the signed-in merchant's own store id.

## Data
`oss_merchant` (migration `merchants`): `storeId` primary key, `channelId` unique, `account` unique, `publishableKey`. A connected account can belong to one merchant and a merchant cannot be moved to another channel; the database enforces the first, the registry refuses the second. `/control/merchant` (signed) registers or updates a merchant. A cell created before this keeps working: at boot, `STRIPE_CONNECTED_ACCOUNT_ID` / `STORE_ID` / `CHANNEL_TOKEN` register its single merchant and legacy checkout keys are re-keyed to that store (idempotent).

## Layers of defence on a payment
1. Stripe refuses to show an account another account's PaymentIntent (the request is made with the merchant's own `Stripe-Account`).
2. The intent must carry **this** store's id and **this** order's code, and the right amount and currency, or the payment is declined.
3. No platform fee may be attached (ADR 0012).
4. Refunds re-read the payment from the merchant's own account and re-check store and order before Stripe is asked, then refuse amounts above the charge.
Layers 2 and 4 are tested with the processor deliberately "leaking" across accounts, so they hold even if layer 1 were wrong. Each was verified by removing it and watching a test fail.

## Hostile scenarios covered (all in `payments-isolation.pg.test.ts`)
Payment intents: other merchant's intent used to pay; a forged intent on the attacker's own account naming the victim's order. Connected account ids: unknown, missing, and a registered account with an event naming the other store; an account cannot be attached to two merchants; a merchant cannot change channel. Order ids: a signed event from account A naming merchant B's order changes nothing. Refund requests: refund goes to the right account; a payment tampered to point at the other merchant's charge is refused before Stripe is asked; a merchant admin cannot refund another merchant's order. Webhook replay: applied once; dedupe is per (account, event id); a late "paid" cannot undo a refund. Forged context: bad signature, wrong secret, unsigned and wrongly signed control calls, stale control sequence. Background jobs: outbox attribution across both merchants. Reconciliation is per merchant (`packages/payments`).

## Limits and follow-ups
- Stripe Connect webhook events share one endpoint per **cell**; Stripe delivers one signing secret per endpoint. Operators must create the endpoint once per cell (see `docs/needs-from-you.md`).
- Rate-limiting and visitor hashing were already merchant-keyed (Phase 3 audit will re-check every other shared resource).
- The control plane does not yet call `/control/merchant` automatically; that is part of cell provisioning (Phase 4).
- `STRIPE_WEBHOOK_SECRET_PREVIOUS` is accepted for secret rotation.
