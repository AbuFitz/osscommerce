# What I need from you

Everything else is built and tested. Each row is an account, a choice or a setting that only you can provide. Nothing here blocks the code; it blocks switching things on. Do them in any order; the first three unlock the most.

| # | What | Why it matters | How (short) | When it's done, say |
|---|---|---|---|---|
| 1 | **Resend** (email) | Staff invitations, password resets, order emails, and campaigns all need it. Queued campaigns wait until the worker is running with Resend. | `docs/deploy/resend-setup.md` (ten steps) | "Resend is set up" |
| 2 | **Stripe** (payments) | Checkout, payouts, merchant Connect, platform billing, subscriptions. Sandbox first. | Create the account, then I ask for the keys through the secure credential form | "Stripe sandbox is ready" |
| 3 | **Control plane database** | The portal's Preferences, payment setup, content, pages and menus, and enquiries need it. | A paid Postgres project; apply migrations through `0019` (they now apply cleanly from empty) | "Control plane is ready" |
| 4 | **Portal address** (`PORTAL_URL`) and **gateway deploy** | Emailed links need somewhere to point; reviews and visit counts reach storefronts only through the gateway. | Set `PORTAL_URL` on each engine; redeploy `apps/gateway` | "Portal and gateway are deployed" |
| 5 | **Sentry** | Error reports from the engine, portal and site. | Create a project, give me the DSN (a DSN is a write-only address; safe to share by the form) | "Sentry DSN ready" |
| 6 | **Domain DNS** | `commerce.onesimplesite.co.uk` is not resolving yet; Vercel shows it misconfigured. | Add the records Vercel lists at the nameservers it names | "DNS is added" |
| 7 | **R2 bucket** (Cloudflare) | Production photo storage. Staging already works. | Enable R2 in the Cloudflare dashboard, create the production bucket | "R2 is enabled" |
| 8 | **Carrier choice** | Shipping labels and tracking. | Pick one (Royal Mail Click and Drop, a label service such as Shippo or Sendcloud, or Parcelforce) | "Use <carrier>" |
| 9 | **Legal review** | Legal pages are drafts; the marketing site says so until reviewed. | Have an adviser review privacy, terms, returns, shipping and the cookieless-analytics and consent wording; then set `NEXT_PUBLIC_LEGAL_REVIEWED=1` | "Legal is reviewed" |
| 10 | **Vercel plan** | Commercial projects should not run on Hobby. | Move the portal and site projects to a paid plan | "Vercel is upgraded" |
| 11 | **Contact email** | The site shows a provisional address that must be your real one before launch. | Tell me the address | the address |
| 12 | **Test on a real storefront** | Trade pricing, reviews, visits and search are proven on the engine, not yet through a live storefront checkout. | Once a bespoke storefront exists, I run the end-to-end pass | "A storefront is ready" |

## A decision only you can make: do shoppers' accounts carry across merchants?
Vendure keeps one account per email address across **every store that shares an engine**. Tested on a real engine with two stores: a shopper who registers an account at store A cannot be added as a customer at store B (a hand-made order or guest checkout for that email fails with "The email address is not available"), and the message tells store B that the address has an account somewhere. Nothing is merged or leaked beyond that, and the customer importer avoids the problem, but it is a real limit if several merchants share one engine.
Options: (1) **one engine per merchant** (already how a cell is described; no cross-store accounts at all, simplest and safest); (2) keep a shared engine and **namespace shopper logins per store** (a store-specific identifier behind the scenes, so the same email can have separate accounts at each store); (3) accept shared accounts and rewrite the message. I recommend (1) for launch, or (2) if you want many small merchants on one engine. Tell me which and I will build or confirm it.

## Decisions I made that you can change
- **Analytics:** cookieless, aggregate, no personal data, hashes deleted after two days.
- **Reviews:** every review waits for merchant approval; one per person per product; plain text only.
- **Trade pricing:** a percentage off the basket for customers marked as trade (not per-product prices).
- **Staff access:** four roles (owner, manager, fulfilment, view-only), email invitation with a verified link, no shared passwords.
- **Account emails** (invitations, resets) always on and sent from the platform, not editable by a store.


## Payments on shared cells (Phase 2)
- When Stripe is set up: one Connect webhook endpoint per **cell** at `/webhooks/stripe` (events from connected accounts). Its signing secret goes in `STRIPE_WEBHOOK_SECRET`; during a rotation keep the old one in `STRIPE_WEBHOOK_SECRET_PREVIOUS`.
- Each merchant's connected account is registered on its cell through the signed `/control/merchant` route (the control plane will do this during provisioning). Nothing is set per merchant in environment variables on a shared cell.
- `FEE_BP` is no longer read anywhere and can be deleted from existing Railway services at the next deploy you approve.

## Cells and orchestration (Phase 4)
- **Approval to run a staging cell fleet** for Phase 5 (two shared cells and one dedicated cell on Railway + Neon, synthetic data only). Nothing has been created.
- **Load-test results become capacity profiles.** Until a profile exists for an engine version and plan, no shared cell will accept a merchant by design.
- **Decide the id-range size** (ids per table per cell). Trade-off: more cells versus more rows per cell. Recommendation: decide after Phase 5 measures how many orders and order lines a cell actually reaches.
- **Per-cell control secrets** (`CONTROL_SECRET`) and database URLs for the mover must live in the platform vault, never in the control-plane database.
