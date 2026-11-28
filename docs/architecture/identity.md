# Merchant-scoped shopper identity

Status: implemented and tested against real PostgreSQL (`services/engine/src/identity`). Not deployed anywhere. Governs the shared-cell direction in ADR 0001 (reopened note).

## The requirement
The same email address must be a different shopper account at every merchant: its own password, verification, reset, orders and consent. A merchant must never learn that an address has an account elsewhere. Merchant scope comes from the server (the channel token on the request), never from anything a shopper sends.

## Options considered
| Option | Verdict |
|---|---|
| **A. Scope the identity string** (`local+o<tag>@domain`) at the API boundary, so every Vendure code path is merchant-scoped without patching it | **Chosen.** No fork, no replaced core service. Works for every path because Vendure only ever sees the scoped string. |
| B. A non-email prefix (`<channel>:<email>`) | No better than A and fails Vendure's email-shaped validators; loses the property that a missed unscoping still looks like an address. |
| C. A separate scope column and channel-aware lookups, by replacing `UserService`/`CustomerService` lookups | Cleanest data model, but means overriding core services with behaviour that must track every Vendure release. A fork in all but name. Rejected for maintainability. |
| D. One database or schema per merchant | Not possible with pooled compute: Vendure holds its configuration in a process-wide singleton (see the tenancy investigation). |

The weakness of A is leakage: a scoped string existing in the database means every place that leaves the engine must unscope it. That is addressed structurally (one boundary module, an audit that fails the build), not by care.

## How it works
- `scope.ts` (pure): `scopeEmail`, `unscopeEmail`, `hasChannelTag`, tag collision check. The tag is 64 bits of SHA-256 of the channel code. A stored identity always **ends** with its own merchant's tag, so what a shopper types can never equal another merchant's identity (tested, including a shopper typing a full tagged address). Unscoping removes exactly one tag, so an address that contains something tag-shaped round-trips.
- `plugin.ts`: a Nest interceptor scopes the email arguments of the shop and admin GraphQL operations listed in `SCOPED_PATHS`, refuses a session or a verification/reset token that belongs to another merchant, and takes a transaction-scoped Postgres advisory lock on the scoped identity so simultaneous registrations take turns. An Apollo plugin unscopes every string in every response and **fails closed**: a tag that is not this merchant's is stripped and logged as an incident.
- `boundary.ts`: `toStored` / `toPlain` / `toPlainFor`. The only way code in this repository may touch a customer email outside GraphQL.
- Migration `identity-uniqueness`: unique indexes on `lower(user.identifier)` and `lower(customer.emailAddress)` for live rows. Vendure has none. It refuses to run over existing duplicates.
- `rescope.ts` / `identity:rescope`: brings pre-existing shopper accounts of one merchant across (dry run by default, one transaction, stops on any clash, never touches administrators).
- `IDENTITY_SCOPING` (`on` by default, `off` for a legacy dedicated cell). A cell that already has shopper accounts must run `identity:rescope --apply` before it is switched on.

## Pathway coverage (all in `identity.pg.test.ts`, real PostgreSQL, verification required)
| Pathway | Result |
|---|---|
| Registration, verification, sign-in, same address at two merchants with different passwords | independent accounts, tested |
| Sessions and verify/reset tokens replayed at another merchant | refused |
| Password reset (and "no account" looks identical to "account") | scoped, no enumeration |
| Guest checkout and hand-made (draft) orders for an address that has an account elsewhere | work, never "email unavailable" |
| Email change request/confirm | new address scoped to the same merchant, conflicts only within the merchant |
| Concurrent registration (12 at once at one merchant; at two merchants at once) | one account per merchant, no raw database error to the shopper; unique index is the backstop |
| Merchant admin: find by whole address, part of an address, domain, inside `_or`; rename | plain addresses in and out, other merchant untouched |
| Customer import (twice; then the customer registers) | stored scoped, idempotent, registration joins the imported customer |
| Data export, erase, register again | plain in export, erased account cannot sign in, address can be reused |
| Order event recipient (outbox, consent ledger source) | plain |
| Account deletion | via erase (Vendure has no shopper self-delete); placeholder identities are ignored by rescope |
| Rescope of legacy accounts | one merchant only, repeatable, refuses clashes |
| Every response over the run | no tag ever reached a client |

## Audit of direct email access in our own code
| Place | Treatment |
|---|---|
| `cell/customer-import.ts` | scopes on write and compare (`toStored`) |
| `cell/events.ts` (outbox) | order customer email converted with `toPlainFor` before the event is built |
| `cell/privacy.ts` export | `toPlain`; erase passes the plain address to the reviews eraser |
| `cell/reviews.ts` | review rows keep the plain address; the verified-purchase join compares with `toStored` |
| `cell/trade.ts` members | returned through GraphQL, unscoped by the response plugin |
| `cell/staff.ts`, `activity.ts`, `provision-store.ts`, `superadmin-sync.ts`, `main.ts` | administrators only, deliberately not scoped |
| Portal (`apps/portal`) | reads and writes only through GraphQL, so always plain |
| Control plane | receives only outbox events, which are plain |

Schema introspection (`coverage audit` test) pins every email-bearing argument in both APIs to "scoped", "scoped elsewhere" or "reviewed, plain". A Vendure upgrade that adds one fails the test until someone decides.

## Not covered / limitations (honest list)
- **Social / external authentication** is not configured in cells. Vendure's external strategies create customers with whatever email the provider returns, which would bypass scoping. Enabling one requires scoping inside the strategy and a new test; until then the cell config must not add one.
- Admin customer search by a fragment that **spans the tag** (e.g. `pat@`) finds nothing. Whole addresses, local-name fragments and domains work. Searching with `startsWith`/`notContains`/`regex` on a value containing `@` is refused with a clear message.
- Sorting customers by email orders by the scoped string (the tag sits in the middle of the order key).
- Emails are sent by our own outbox with the plain address. Any future mailer fed straight from a Vendure event (e.g. `AccountRegistrationEvent`) receives the scoped identifier and must call `toPlain`. The tests assert that what such a mailer is handed is scoped, so the requirement is visible.
- The local part grows by 18 characters; a shopper with a local part near the 64-character limit may be refused by a validator. Only the stored form is affected.
- Uniqueness indexes are hand-written; `migrate:generate` will propose dropping them and that output must be reviewed.

## Verification
```
cd services/engine && npm run test:identity       # starts a throwaway PostgreSQL 16, runs scope.test.ts and identity.pg.test.ts
```
