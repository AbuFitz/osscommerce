# Tenant isolation audit (shared cells)

Status: audited and under automated test on Vendure 3.8.2, real PostgreSQL, two merchants on one engine. Nothing deployed. Phase 3 of the shared-cell direction (ADR 0001 reopened note, ADR 0011).

## Result in one paragraph
One real defect was found and fixed (below), the rest of the surface held. Every table is classified, every Admin API operation is either allowlisted with an ownership check or refused by default, and the Shop API, search index, job queue, staff links and shared in-process state were each attacked from the other merchant's side. Everything runs in CI as a required gate before any engine change, Vendure upgrade or deployment.

## The defect this audit found
**A shop request with no channel token, or with the default channel token, returned every merchant's catalogue and printed the platform's default channel token.** Vendure assigns every product, collection and promotion of every channel to the default channel, and the Shop API falls back to it. On a dedicated cell that is the merchant's own channel and is correct. On a shared cell it is the platform's. Fix: `ShopChannelGuard` refuses every Shop API request that resolves to the default channel when `CELL_KIND=shared` (a shared cell also refuses to start without identity scoping). Regression test: `shop-isolation.pg.test.ts`, test 1 (no token, default token, made-up token; none may reveal a product or the default token).

## Schema audit (`classification.ts`, `schema-audit.pg.test.ts`)
All 103 tables are classified; an unclassified table fails the build, so a Vendure upgrade cannot add one silently.
| Kind | Tables | What keeps merchants apart |
|---|---|---|
| channel | products, variants, prices, collections, facets and values, assets, promotions, shipping and payment methods, stock locations, orders, customers, roles, api keys, sessions, search index, our `oss_*` per-store tables | a channel link table or channel column; reads are channel-scoped by Vendure, writes by id by the tenant guard |
| link | 16 `*_channels_channel` tables | audited: **no row is linked to two merchants** (the only exceptions are Vendure's SuperAdmin and Customer roles, and the single operator-made `stripe-connect` payment method, which holds no merchant data) |
| child | order lines, payments, refunds, fulfilments, addresses, history, stock levels, translations, join tables | reached only through a channel-owned parent |
| identity | user, administrator, authentication method | shoppers: identity scoping; administrators: channel-limited roles |
| platform | channel, zone, region, tax category/rate, seller, global settings, settings store, tag, customer group | closed to merchants by the allowlist (tax categories read-only) |
| cell / system | `oss_outbox`, `oss_processed_event`, `oss_cell_state`, `job_record`, `job_record_buffer`, `scheduled_task_record` | keyed by store/account; never exposed through an API |

## Application layers, each attacked from the other merchant
| Layer | Test | Result |
|---|---|---|
| Admin API, every operation | `admin-matrix.pg.test.ts` reads the real schema: every operation not on the merchant allowlist is called as a merchant owner | all refused before running (a deprecated Vendure field with no resolver returns null; nothing to leak) |
| Ownership of writes | the same test: every merchant-open mutation that takes an id has an ownership rule or a written reason | held; `translations[].id` on create inputs is ignored by Vendure |
| Allowlist drift | allowlists must name operations that exist | held |
| Catalogue, collections, search | storefront list, by id, by slug, by search, per merchant | held |
| Orders, baskets, sessions | other merchant's code, id, session token, variant and shipping method | held |
| Admin session across channels | A's session with B's token, the default token, no token | refused |
| Products, variants, customers, orders in the Admin API | list and by id | own records only |
| Jobs and workers | every job carries its channel; payloads hold only staff addresses; merchants cannot list or cancel jobs | held |
| Search index | per channel | held |
| Staff links | A's invitation cannot be accepted through B | held |
| Rate limits, visitor hashes | merchant-keyed | held (earlier work, re-checked) |
| Payments, identity | see `payments-multi-tenant.md`, `identity.md` | held |

## Upgrade gate
`REVIEWED_VENDURE_VERSION` is pinned in `classification.ts`. The first test fails when the installed Vendure differs, which forces the whole suite to be re-run and every new table and operation reviewed before the pin is bumped. CI job `tenant-isolation` runs all suites on PostgreSQL 16; `services/engine/scripts/deploy-gate.sh` runs the same before a deployment.

## Known limitations (not hidden)
- **No database-level second line of defence yet.** Row-level security keyed on the channel was considered and deferred: Vendure's connection layer does not set a per-request session variable, so policies would need a core-adjacent patch or a custom connection wrapper, which conflicts with the no-fork rule and would be fragile across upgrades. Isolation rests on Vendure's channel scoping, the tenant guard, identity scoping and these tests. Revisit before onboarding merchants at scale.
- **Administrator (staff) identities are platform-global.** An email can be staff at one merchant only, and inviting an address that already has an account elsewhere reports "already has an account", which tells the inviter the address exists on the platform. Shopper identities are not affected. Making staff merchant-scoped is a product decision (agencies and accountants work for several merchants).
- **Tags and customer groups are global rows in Vendure.** Merchants have no operations on either (default deny); asset tags exist only as links from a merchant's own assets.
- The operator (SuperAdmin) role is linked to every channel by Vendure. Operator credentials are the platform's crown jewels: rotate, keep out of merchant tooling, never share a session with a merchant UI.
- Cross-merchant timing and resource contention (noisy neighbours) are Phase 4/5 topics, not isolation-of-data topics.

## Running it
```
cd services/engine
npm run test:isolation        # starts a throwaway PostgreSQL 16 and runs every isolation suite
bash scripts/deploy-gate.sh   # typecheck + the same suites; run before deploying
```
