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

## A decision only you can make
- **Do customers carry across stores?** Vendure treats a customer as one identity per email address across every store in the same engine. In our design each store has its own engine, so this only matters if two stores ever share an engine. Today each merchant's cell is separate, so it does not bite; if you ever put several merchants on one engine, customer creation at checkout needs the same store-only handling the importer has.

## Decisions I made that you can change
- **Analytics:** cookieless, aggregate, no personal data, hashes deleted after two days.
- **Reviews:** every review waits for merchant approval; one per person per product; plain text only.
- **Trade pricing:** a percentage off the basket for customers marked as trade (not per-product prices).
- **Staff access:** four roles (owner, manager, fulfilment, view-only), email invitation with a verified link, no shared passwords.
- **Account emails** (invitations, resets) always on and sent from the platform, not editable by a store.
