# Tenancy and cell architecture: investigation and recommendation

Date: 28 November 2026. Status: **investigation complete, decision pending**. Nothing here was deployed, no production infrastructure was provisioned, and the engine was not rewritten.
Scope: Vendure 3.8.2 (the installed version), the repository as of this commit, a real engine on local Postgres 16 and real Vendure test engines.
Pricing used: **£39 per month and a £479 one-off build fee** (confirmed). The economics model now reflects this.

## 0. The short version

1. **The root cause of global shopper identity is application logic, not the database.** Vendure has *no* uniqueness constraint on `user.identifier` or `customer.emailAddress`. A single core function, `UserService.getUserByEmailAddress`, looks accounts up by email with no channel filter, and every login, registration, verification, reset and guest-checkout path goes through it. Vendure 3.7 added `CustomerChannelAssignmentStrategy` to keep customer *membership* separate, but its own documentation says it "controls channel membership, not API access" and it is skipped at registration and checkout. It does not fix identity.
2. **We can make shopper identity genuinely merchant-scoped without forking Vendure.** The proof of concept (`services/engine/src/poc/`) scopes the email *at the API boundary* (a tag in the local part, `pat+o<10 hex>@x.com`, derived from the channel) so every unmodified core path becomes merchant-scoped, and strips the tag from every response. On a real engine with two merchants the same email registered, verified, signed in, reset a password and checked out independently; sessions and tokens from one merchant were refused at the other; and no response ever contained the tag. It is **about 100 lines and one plugin**, not a fork. It is not yet production-ready (section 1.6).
3. **The current code is not shared-cell ready, independent of identity.** `CellPlugin` holds one static set of options for the whole process: one Stripe account, one webhook secret, one store ID on every outbox event, one checkout pause switch, one fee. That is single-merchant by construction. A shared cell needs those made per channel (section 2.3).
4. **Vendure cannot run several merchants' databases from one process.** Its configuration is a process-wide singleton (proved in section 2.2), so "separate databases with pooled compute" and "schema per merchant" both collapse into *one engine process per merchant*, which is the dedicated model.
5. **Economics strongly favour shared cells.** At £39 per merchant, dedicated engines plus databases cost roughly £9 to £12 a merchant (mid case) and rise to £22 if the databases never sleep; shared cells cost about £2 a merchant at 500+ merchants (section 3). Dedicated stays viable as a premium or compliance tier.
6. **Recommendation:** shared cells with merchant-scoped identity as the default, dedicated cells for high-volume merchants (hybrid), conditional on the gates in section 5.3. Do not switch engines.
7. **Four real defects were found and fixed while investigating** (section 4.3), including one that would have shipped to production: **the running engine silently dropped its job-queue, query-hardening and search plugins**, so storefront search did not work and the public API had no query-complexity limit.

## 1. Vendure customer isolation

### 1.1 Root cause, from the installed source

| Question | Finding (Vendure 3.8.2, `node_modules/@vendure/core/dist`) |
|---|---|
| Database uniqueness | `entity/user/user.entity.js`: `identifier` is a plain `@Column()`. `entity/customer/customer.entity.js`: `emailAddress` is a plain `@Column()`. **No unique index on either.** The schema permits two users and two customers with the same email. |
| Where uniqueness is enforced | Only in services. `service/services/user.service.js:56` `getUserByEmailAddress(ctx, email, userType)` queries `user.identifier = :email` joined to the customer or administrator table and **never filters by channel**. |
| Who calls it | `NativeAuthenticationStrategy.authenticate` (login), `CustomerService.create` (conflict check at line 182), `registerCustomerAccount` (318), `refreshVerificationToken` (424), `requestPasswordReset` via `setPasswordResetToken` (399), the email-change conflict check (548). Every shopper flow. |
| Customer to channel | `Customer` is `ManyToMany` with `Channel`; `Customer.user` is `OneToOne` and eager. One `User` row per shopper, shared by every channel the customer belongs to. |
| What `CustomerService.create` does across channels | `customer.service.js:164-192`. If the email exists in another channel **and** has a registered user, the customer is *added to this channel and patched with the new input* (merge, overwriting names). If it exists without a user, or the user exists without a customer, it returns `EmailAddressConflictError` ("The email address is not available"), which also tells the caller the address exists elsewhere. |
| `CustomerChannelAssignmentStrategy` (3.7+) | `config/auth/customer-channel-assignment-strategy.d.ts`: "Determines if an authenticated Customer should be automatically assigned to the current Channel... This controls channel membership, not API access. Returning `false` won't block the request... (This is skipped on the default channel and during registration/checkout)." It does not change which `User` is found. |
| Sessions | A session belongs to a `User`; the channel comes from the request header. Nothing in core refuses a session issued for one channel when presented with another channel's token (the admin equivalent returns an empty-permission session). |
| Upstream | Vendure's own multi-tenant article states channels share one customer entity across channels by design. 3.7.3 fixed a critical cross-channel payment IDOR (we are on 3.8.2). I found no upstream issue or roadmap item for per-channel identity; treat that as unconfirmed rather than absent. |

### 1.2 Observed behaviour, before the proof of concept (real engine, two merchants)

A shopper who registers at merchant A cannot be added at merchant B: a hand-made order or guest checkout for that email fails with "The email address is not available" (and so reveals the account exists elsewhere). Merchant B's first registration of the same address silently succeeds but creates no second account, so B's chosen password never works. (`tenancy.test.ts`, probe in this investigation.)

### 1.3 Extension points considered

| Option | Verdict |
|---|---|
| **A. Boundary scoping** (scope the email in GraphQL arguments with an interceptor, unscope every response with an Apollo plugin, refuse cross-merchant sessions and tokens) | **Works** (PoC). No core change. Uses only public hooks: Nest interceptor, `apiOptions.apolloServerPlugins`, `TransactionalConnection`. |
| B. Custom `AuthenticationStrategy` | Covers login only. Registration, verification, reset, guest checkout and hand-made orders all go through `UserService` directly. Insufficient alone. |
| C. `CustomerChannelAssignmentStrategy` | Membership only. Insufficient (see 1.1). |
| D. Override or replace `UserService` / `CustomerService` providers | Possible with NestJS provider overrides but unsupported, and these services are large and change between versions: the invasive option. Not recommended. |
| E. Patch core with `patch-package` or fork | Works, high upgrade cost. Rejected. |
| F. Changing the error message, or writing customers directly bypassing core services | **Rejected as complete solutions** (as instructed). Direct writes are used only inside the importer, which is a stop-gap and still needs scoped lookups. |

### 1.3a Why a tag in the local part

It keeps the value an email to every validator and to Vendure's own `isEmailAddressLike` logic; it is injective (the tag is always applied once and removed once, so `victim+o…@x.com` registered at merchant B becomes a different string from `victim@x.com` registered anywhere); and if an unscoping step were ever missed the message still reaches the inbox on providers that support plus-addressing. The tag is derived from the channel *code*, which is stable across engines, so a merchant can move between cells without renaming identities.

### 1.4 What the proof of concept demonstrated (real Vendure, `src/poc/scoped-identity.poc.test.ts`, 5 tests)

1. The same address registers, verifies (with `requireVerification: true`), and signs in at two merchants with different passwords; each password fails at the other; both users are distinct rows; the shopper sees their real address.
2. A session from merchant A is refused at B; a password-reset token minted at A is refused at B (and the same token works at A); A's account is untouched by the attempt.
3. Guest checkout at B with an address that has an account at A succeeds (no conflict error); two separate customers exist with their own names; the merchant's hand-made order at B works. A reset request returns the same answer whether or not the account exists, and only the merchant that really has it produces an email.
4. No response body, across every call in the suite, contained a tag.
5. A coverage audit introspects both schemas and lists every argument that can carry an email or login. In the shop API the only unscoped one is our own `submitReview.input.email`. In the admin API the unscoped ones are administrator operations (administrators are deliberately not merchant-scoped), `customers` list filters beyond a top-level `eq`, and our own `importCustomers` / staff mutations.

### 1.5 Order history, sessions, credentials, existence

- **Order history:** orders hang off the customer row, which is now per merchant; nothing is shared.
- **Sessions:** refused at any other merchant by the interceptor (identifier tag mismatch). The storefront gateway already binds the session token to the storefront.
- **Credentials:** a separate `NativeAuthenticationMethod` per merchant.
- **Existence:** requests for another merchant's account return the same result as for a nonexistent one; the "not available" conflict is gone because the strings differ.
- **Marketing consent:** the ledger is keyed by store and email and was already per merchant.

### 1.6 Limitations and what remains before this is production code

1. **Own-code call sites.** Roughly eight places in our engine read or write a customer email directly and must scope/unscope: outbox recipient, privacy export and erase, the importer, the review "verified purchase" check, trade members, rate-limit keys. The coverage audit gives the list. (Counted by search; not yet changed.)
2. **Mail.** Vendure events (`AccountRegistrationEvent`, `PasswordResetEvent`, `IdentifierChangeRequestEvent`) carry the *scoped* identifier. We own the mailer (there is no Vendure `EmailPlugin`; in fact shopper verification and reset emails are not built yet), so it must unscope before sending. A missed unscoping would still deliver on plus-addressing providers.
3. **Admin filters.** `contains`/`like` and nested `_and`/`_or` filters on `emailAddress`, and sorting by email, are not rewritten. Exact `eq` is. The portal filters client-side, so impact is low.
4. **Token errors.** The PoC throws a generic error for a cross-merchant token; production should return Vendure's proper error results.
5. **Email change** (`requestUpdateCustomerEmailAddress` → `updateCustomerEmailAddress`) and **external/social login** were not exercised end to end.
6. **Existing data.** Pre-launch there is none to migrate; with data, identities of single-merchant customers need a one-off rewrite, and customers who ordered at several merchants need splitting into one row each (orders reference the row).
7. **Vendure upgrades.** The approach relies on public hooks and on `getUserByEmailAddress` treating the identifier as an opaque string. The PoC suite plus the schema-coverage audit are the regression guard and should run in CI on every Vendure bump.
8. **Test engine.** The PoC ran on the Vendure test environment (sql.js), not Postgres. It exercises Vendure's real services and TypeORM queries, but a Postgres run is still required before relying on it.
9. **Maintenance estimate (judgement, not measured):** low to moderate; the surface is one plugin with a path table and a test suite, versus a fork's unbounded surface.

## 2. Shared-cell architecture

### 2.1 Options compared, with what was verified

| Strategy | Vendure compatibility (verified) | Isolation | Cost shape | Notes |
|---|---|---|---|---|
| **Shared database, channel per merchant** (today's test setup, ADR 0001's rejected option) | **Supported and works.** 200 merchants provisioned on one engine at 0.45 s each; ~800 MB resident under load; shop and admin APIs scoped by channel token. | Logical. Depends on the guard, scoped identity, and our tests. Noisy-neighbour risk (shared CPU, shared database). | Lowest | Needs scoped identity (section 1) and per-channel payment config (2.3). |
| **Schema per merchant** | **One engine process per schema.** TypeORM can target a schema per connection, but Vendure builds one data source at bootstrap and its config is a process singleton (2.2). | Strong at database level | Same as dedicated engines | Gains nothing over database-per-merchant. |
| **Database per merchant, pooled compute** | **Not supported.** Cannot run two Vendure applications in one process (2.2). | Strong | Same as dedicated engines | Would need a multi-process pool: equivalent to dedicated engines. |
| **Dedicated engine + database per merchant** (ADR 0001) | **Supported.** Measured 230 to 318 MB resident idle, 0.005 vCPU idle, 2.9 s boot. | Physical | Highest; scales linearly with merchants | Simplest security story; fleet and migration orchestration cost. |
| **Hybrid** (shared cells + dedicated for large merchants) | Supported: both of the above, same code | Choose per merchant | In between | Requires tenant routing in the control plane and a merchant-move procedure. |

### 2.2 Why pooled compute is not possible (evidence)

`config/config-helpers.js` keeps `let activeConfig` at module level; `ConfigService`, order and shipping entities and money rounding all read it through `getConfig()`. Running the helper twice with two different databases leaves every internal caller seeing the *last* tenant's configuration (`docs/architecture/measure/singleton-experiment.md`: after tenant B the global read returns B's database). A second Vendure application in the same process would therefore clobber the first. Workers and API can be separate processes, but each process is one tenant or one cell.

### 2.3 What our own code assumes (blocks a shared cell today)

`services/engine/src/cell/plugin.ts` stores `CellPlugin.options` and `CellPlugin.deps` as **statics**: `account` (one Stripe account), `webhookSecret`, `publishableKey`, `feeBp`, `refundsReturnFee`, `storeId`, `checkoutGate`, `controlSecret`, `outbox`, `portalUrl`. Consequences on a shared cell: payments and webhooks have one connected account for everyone; every outbox event is labelled with one `storeId`; pausing checkout pauses every merchant; one fee applies to all. Making these **per channel** (a registry keyed by channel code, loaded from the control plane) is required work, touching an estimated eight files (not yet scoped in detail), and is the largest item after identity. The tenant guard, activity log, segments, reviews, trade pricing, visitors and staff roles are already channel-scoped.

### 2.4 Cells, routing and auto-provisioning (design, not built)

- A **cell** = API replicas + worker + one Postgres + Redis, sized from the measurements (up to ~250 merchants per cell by the peak-CPU rule; memory would allow ~480).
- The **control plane** already holds stores, cells and credentials (`cp.stores`, `cell_id`, the gateway's `PgCells`). Tenant routing = resolve store → cell → channel token, which the gateway already does per storefront.
- **Auto-allocation:** place a new merchant in the cell with headroom (merchant count, p95 CPU, memory); open a new cell when none has headroom. Provisioning a store on an existing cell is 0.45 s measured; a new cell is an infrastructure job (minutes) triggered by a utilisation threshold.
- **Moving a merchant** (to a dedicated cell): export the channel's rows (by channel ID), import into the target, switch the route. With scoped identity keyed by channel code the identities carry across unchanged. A tested, scripted procedure is needed before promising it.
- **Not built.** This is a design; the proof of concept covered identity and the measurements, not allocation.

## 3. Infrastructure economics

Full tables: [`docs/economics/results.md`](../economics/results.md), regenerated by `node docs/economics/model.mjs`. Inputs are labelled `[V]` vendor price, `[M]` measured here, `[A]` assumption. The old model (different prices) is kept as `model.old-2026-11-14.mjs`.

**Measured on a real engine** (local Postgres, 4-vCPU sandbox; Railway hardware will differ): idle 318 MB (Dockerfile as written) or 230 MB (single process); idle CPU 0.005 vCPU; boot 2.9 s; per-request CPU: product list 48 ms, search 2 ms, basket 25 ms, admin product list 75 ms; 200 merchants on one engine: ~800 MB under load; store provisioning 0.45 s.
**Assumed:** merchant traffic, how long dedicated Neon databases are awake, storefront hosting cost on Vercel, email volume, data per merchant.

Headline results (mid case, 15% contingency, revenue £39 × merchants):

| Merchants | Dedicated, single instance | Dedicated, two replicas | Shared cells | Hybrid (2% dedicated) | Revenue |
|---:|---:|---:|---:|---:|---:|
| 10 | £244 | £274 | £282 | £282 | £390 |
| 50 | £580 | £730 | £318 | £374 | £1,950 |
| 100 | £1,025 | £1,325 | £388 | £501 | £3,900 |
| 500 | £4,566 | £6,066 | £1,045 | £1,609 | £19,500 |
| 1,000 | £9,018 | £12,019 | £1,976 | £3,105 | £39,000 |
| 5,000 | £44,345 | £59,349 | £9,135 | £14,780 | £195,000 |

Per merchant per month at 500: dedicated about £9.1 (£12.1 with replicas), shared cells about £2.1. If dedicated databases never sleep (a polling queue or scheduler), dedicated rises to about £22 a merchant. Early on the shared platform's fixed costs dominate (about £170 a month): at 10 merchants the shared-cell margin is 28%, and it passes 80% by about 50 merchants. Idle, normal and peak tables are in the results file; peak adds little because compute is billed by use and cells are sized for it.
Items included: Railway memory and CPU, Neon compute, storage and history, Redis, workers, Vercel (platform fee, seats, per-merchant usage), R2 images, Resend tiers, nightly dumps, Sentry, network egress, redundancy (two API replicas per shared cell, optional replicas for dedicated).

## 4. Security and tenant isolation

### 4.1 Coverage by commerce domain

| Domain | Cross-tenant test (real engine) | Status |
|---|---|---|
| Products, variants, collections, facets | `tenancy.test.ts`, `adversarial.test.ts` (shop reads at the wrong merchant) | Isolated |
| Inventory, stock locations, reservations | `tenancy.test.ts` (variants, stock), history | Isolated |
| Orders, notes, fulfilments, refunds, order edits | `tenancy.test.ts`, `adversarial.test.ts` (order code at another merchant, with and without a session) | Isolated |
| Discounts and coupon codes | `adversarial.test.ts`: A's code is not redeemable at B; the same code can exist at both | Isolated |
| Gift cards | **Not applicable: there is no gift-card feature.** Vouchers would be coupons (covered). | n/a |
| Payments (methods, sessions, intents) | `adversarial.test.ts` (no other merchant's method names), `boot.test.ts` (intent reuse, tampering) | Isolated on one account per cell; **per-merchant accounts on a shared cell need the 2.3 work** |
| Webhooks | `boot.test.ts` (signature, forged, out-of-order) | **Single account per cell today** |
| Assets | `tenancy.test.ts` (attach, feature, delete) | Isolated by ID. Files are served by URL, so a known path is public by design (product photos). |
| Background jobs | `adversarial.test.ts` (`jobs`, `reindex`, scheduled tasks refused to a merchant) | Closed to merchants. The job queue itself is shared within a cell. |
| Administrative permissions and roles | `tenancy.test.ts` (staff roles), `adversarial.test.ts` (platform operations: channels, tax rates, administrators, settings all refused) | Isolated |
| Shopper identity, sessions, credentials | `scoped-identity.poc.test.ts` | **Only with the proof of concept** |
| Customers, notes, imports, privacy | `tenancy.test.ts`, import and erase tests | Isolated; the importer avoids Vendure's merge |
| Reviews, segments, trade pricing, visitors, staff, activity | `tenancy.test.ts` | Isolated |
| Rate limits (noisy neighbour, lock-out) | `adversarial.test.ts` | Fixed (4.3) |

### 4.2 Adversarial test design

Principles: real Vendure engine, two merchants that **attack each other**, every probe states the secure outcome; unsecure outcomes are findings. Probe classes used: (1) guess or replay another merchant's IDs and codes; (2) present one merchant's session or token to another; (3) cause side-effects that cross a boundary (lockouts, shared limiters, shared coupon namespaces); (4) read what must not be readable (existence, names, methods); (5) call platform-wide operations with a merchant session; (6) brute force by aliasing many sign-ins in one request; (7) inspect storage for linkable values. Suites: `tenancy.test.ts` (30 tests), `adversarial.test.ts` (6), `scoped-identity.poc.test.ts` (5). **Still to add** against Postgres rather than sql.js: concurrent cross-merchant load, a migration-order test, and cell-move round trips.

### 4.3 Defects found and fixed while investigating

1. **The running engine dropped its own plugins.** `main.ts` called `mergeConfig(buildCellConfig(env), { plugins: [...] })`; `mergeConfig` **replaces arrays**, so `HardenPlugin` (query-complexity limit, field-suggestion hiding), the durable job queue and `DefaultSearchPlugin` vanished at runtime. Effect on staging and production as built: no query-complexity protection on the public API, an in-memory job queue (jobs lost on restart), and **storefront search returning "No search plugin has been configured"** (every test passed because tests build their own config). Fixed: the base plugins are carried over, `assertCellPlugins` makes boot fail if any is missing (with a unit test that reproduces the old bug), and a migration (`PluginsRestored…`) creates the tables those plugins need. **Not yet deployed.** Deploying changes staging behaviour (jobs persist, search works) and adds about 30 MB and 0.004 vCPU of idle cost per engine (measured: 318 MB vs 288 MB, 0.005 vs 0.001 vCPU; `docs/architecture/measure/memory-per-process.out.txt`).
2. **Cross-merchant sign-in lockout.** Login rate limits were keyed by username, so hammering merchant A locked the same address out of merchant B (a denial-of-service vector across tenants). All limits are now per merchant (`vendure-token`). Tested.
3. **Visitor hashes were linkable across merchants** (same address and browser gave the same hash). The merchant is now part of the hash. Tested.
4. **Cross-merchant account blocking** (section 1.2): not fixed by itself; fixed only by scoped identity.

## 5. Architecture decision

### 5.1 ADR 0001 review

ADR 0001 concluded database per merchant because shopper identity and customer data were "not tenant-isolated" and rated that a fail-closed condition. The *finding* stands and I reproduced it. The *remedy* it chose (physical separation) was the safest, not the only one: the root cause is application-level and fixable at the boundary. It also rejected "custom authentication strategy + email aliasing inside one shared DB" as fragile against core upgrades; the PoC shows aliasing at the API boundary (rather than inside core lookups) is considerably less fragile, but the ADR's concern about every lookup path is exactly why the coverage audit and regression suite are mandatory. ADR 0001's "a Vendure process per store is not [affordable]" matches the measurements: 230 to 318 MB each.
The existing provisioning (`provision-store.ts`, `provision-cli.ts`) already provisions channel-per-store on a shared engine idempotently (channel, stock location, payment method, role, administrator), so the shared model needs routing and config work, not a rewrite of provisioning.

### 5.2 Trade-offs and migration implications

| | Dedicated (ADR 0001) | Shared cells + scoped identity (recommended) | Hybrid |
|---|---|---|---|
| Isolation | Physical | Logical, test-enforced | Per merchant tier |
| Cost at £39 | £9 to £22 a merchant | about £2 at scale | about £3 |
| Margin at 500 merchants | 69% (replicas) to 77% | 95% | 92% |
| Fleet operations | N engines, N migrations | N / 250 cells | Both |
| Engineering needed | Provisioning automation, migration fan-out | Scoped identity to production grade, per-channel payments/outbox/gate/fees, cell allocation, move tooling | Everything in the middle column plus the move |
| Blast radius of a bug | One merchant | One cell (up to ~250 merchants) | Mixed |
| Compliance story (data residency, per-merchant deletion) | Simplest | Needs per-channel export/erase (already built for customers) | Choose per merchant |
| Migration from today | Mostly none | Rewrite shopper identities once (no data pre-launch); refactor `CellPlugin` | Both |

### 5.3 Recommendation

**Adopt shared cells with merchant-scoped identity as the default and keep dedicated cells for high-volume or regulated merchants (hybrid).** Gates before committing further (each is a bounded task):
1. Take the PoC to production grade: scope the remaining own-code call sites, unscope in the mailer, proper error results, email change and (if used) social login, then **run the suite on Postgres**.
2. Refactor `CellPlugin` options into a per-channel registry (payments, webhook routing, fees, checkout gate, outbox store ID).
3. Make the identity suite and the schema-coverage audit mandatory in CI and on every Vendure upgrade.
4. Measure on the real host: memory per engine on Railway, how long a Neon database stays awake, p95 CPU for a cell with realistic data. Replace the assumptions in the model.
5. Build and rehearse a merchant move (shared → dedicated and back).
6. Decide a blast-radius limit (cell size) with the measured peak numbers.

**If gate 1 fails** (the PoC proves unmaintainable on a Vendure upgrade or on Postgres) the fallback is ADR 0001: dedicated engines, at roughly £9 to £22 a merchant. Keep the provisioning work for that path small and automatable until the gate is passed.

### 5.4 Alternative engines (not a recommendation to switch)

Switching engines costs months (catalogue, checkout, Stripe Connect, the portal adapter, 150+ engine tests) and none of the alternatives is known to remove the need for tenant-aware identity work. What I could establish, with confidence stated:
- **Medusa v2** (MIT): customer uniqueness is `(email, has_account)`, i.e. also one registered account per email globally; I found no per-store customer scoping in its documentation. *Moderate confidence, from docs only; not tested.*
- **Saleor:** channels are sales contexts (currency, warehouses, shipping) inside one deployment; I could not establish whether customer accounts are channel-scoped. *Unknown.*
- **commercetools** (SaaS, not open source): "Stores" can have store-specific customers, but a global customer cannot register the same email in a specific store. Closed and priced per use, so a different business model.
- **Shopware** forum reports the same limit (database allows duplicates, registration at a second store blocked).
- **Build our own:** out of scope (ADR 0001).
Conclusion: stay on Vendure; the shared-identity limitation is common to the field and the boundary-scoping fix is cheap and testable.

## 6. What this investigation did not do

No production or staging change, no destructive migration, no engine rewrite (the plugin-drop fix and the two small isolation fixes are in the repository but **undeployed**). Sandbox numbers are not Railway numbers. Medusa, Saleor and Spree were researched from documentation only. The proof of concept was not run on Postgres and did not cover email change or social login. The adversarial suite should grow (Postgres, concurrency, cell moves).

## Sources
Railway pricing: https://docs.railway.com/pricing. Neon pricing: https://neon.com/faqs/cheapest-ways-run-postgres-database-low-traffic and https://neon.com/blog/new-usage-based-pricing. Cloudflare R2: https://developers.cloudflare.com/r2/pricing/. Resend: https://resend.com/pricing. Vercel: https://vercel.com/docs/plans/pro-plan. Upstash Redis: https://upstash.com/pricing/redis. Vendure multi-tenant: https://vendure.io/blog/multi-tenant-commerce-with-vendure; channels: https://docs.vendure.io/current/core/core-concepts/channels; CustomerChannelAssignmentStrategy: https://docs.vendure.io/current/core/reference/typescript-api/auth/customer-channel-assignment-strategy.md. Medusa customer accounts: https://docs.medusajs.com/resources/commerce-modules/customer/customer-accounts. commercetools customers: https://docs.commercetools.com/api/customers-overview. Shopify pods: https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale. Saleor channels: https://docs.saleor.io/recipes/multi-region.
Repository evidence: `docs/architecture/measure/` (scripts and raw outputs), `services/engine/src/poc/`, `services/engine/src/cell/adversarial.test.ts`, `docs/adr/0001-engine-and-tenancy.md`, `docs/adr/0003-automation-architecture.md`, `docs/adr/0010-engine-hosting-and-runtime.md`.
