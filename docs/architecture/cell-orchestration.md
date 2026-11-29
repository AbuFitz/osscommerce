# Cell orchestration

Status: implemented and tested (unit, fault injection, real PostgreSQL, two real engine databases). Nothing here provisions or changes real infrastructure: the Railway and Neon adapters are not written, deliberately, until a staging run is approved (see "What is not built"). Phase 4 of the shared-cell direction.

## Principles
- **Capacity is measured, never assumed.** No merchant count appears anywhere. A shared cell takes new merchants only against a *capacity profile* that records the load test it came from (`cp.capacity_profiles.workload_ref` must be non-empty; there are no default thresholds). Placement subtracts what one merchant of a class has been *measured* to cost from the cell's remaining headroom on every resource. No profile, no new merchants.
- **Every operation is durable, idempotent and reversible.** Operations are rows (`cp.cell_operations`) with an idempotency key and a step log. A retry returns the same operation; a crashed run resumes from its log; a failure rolls back exactly what had been done, in reverse.
- **A cell is the fault boundary.** Health, deploys, backups and migrations act on one cell at a time. A failing cell is marked unhealthy after consecutive failed probes and only its merchants are affected. A deploy that fails its health check is rolled back and the rollout stops.
- **A dedicated cell remains available** (one merchant per cell, enforced by a database trigger) for exceptional merchants, and as the fallback while shared cells are being validated.

## Pieces
| Piece | Where | What it does |
|---|---|---|
| Registry and state | `infra/control-plane/migrations/0021_cell_orchestration.sql` | cells (kind, state, accepts_new_merchants, engine version, plan), capacity profiles, metrics, per-merchant usage, health, operations, backups, store migrations; `route_store`, `switch_store_cell`, `revert_store_cell`; the `oss_orchestrator` role (routing columns of stores only) |
| Capacity and placement | `packages/cells/src/capacity.ts`, `placement.ts` | limit = measured saturation point less the safety margin; warn = one more margin below; worst recent sample counts; the open, measured cell with most headroom after adding one merchant wins; otherwise "provision" |
| Noisy neighbours | `packages/cells/src/noisy.ts`; engine `cell/bulkhead.ts` | a merchant is exceptional only when above the *measured* peak; throttle while the cell is healthy, move when it is short, propose a dedicated cell when sustained. In the engine each merchant has its own concurrency and rate allowance (from the profile), so one merchant's burst cannot take the cell |
| Orchestrator | `packages/cells/src/orchestrator.ts` | provision, open, allocate, deploy, backup, restore-and-verify, suspend, reactivate, migrate, purge, retire |
| Control surface of a cell | engine `/control/checkout`, `/control/merchant`, `/control/reindex`, `/control/metrics`; `HttpCellControl` | signed calls; gate sources `payments`, `merchant`, `platform` (suspension), `migration` (read-only freeze) |
| Measurement | `packages/cells/src/collector.ts` | cell load and per-merchant usage into the control plane; health with hysteresis (both thresholds are required arguments) |
| Merchant mover | `services/engine/src/isolation/mover.ts` | copies one merchant between two engine databases from the isolation classification, keeping ids, verified by row counts and content hashes |
| Id ranges | `services/engine/src/isolation/id-range.ts` | each cell allocates ids from its own slice of the 32-bit space so a merchant keeps its ids when it moves. The boot check looks at the id **sequences** only (a cell that has received merchants holds foreign ids by design) and re-applying the range is a no-op. Each cell's range is recorded in `cp.cells.id_range_index`, unique among live cells; a restore keeps the range of the cell it came from |

## Operations
- **Provision**: infrastructure created, cell registered `provisioning`, probed, then `active`. It does not take merchants until opened; opening requires a profile and headroom. A failed probe destroys what was created.
- **Allocate a merchant**: measured placement; if nothing has room, provision (shared) or provision a dedicated cell (exceptional merchant, reason recorded). The merchant is registered on the engine, then routing is assigned last, so before that nothing points at it.
- **Deploy**: refused unless the tenant-isolation gate passed **on this exact commit** (and optionally recently). Canary first, backup before each cell, health check after; a failing cell is rolled back and later cells are never touched.
- **Backup / restore**: restore is always into a *new* cell and only counts as verified once that cell answers its readiness probe. A restore that does not come up is cleaned up.
- **Suspend / reactivate**: closes checkout for that merchant through its own gate source; the merchant's own pause and Stripe's state are untouched.
- **Migrate a merchant** (`migrateStore`): back up both cells; **freeze** the source (read-only on both APIs for that merchant; the operator is not locked out); **copy**; register the merchant on the target (closed); **verify** (counts and content); **switch routing** in one database transaction (only from `verified`, only to an active healthy cell, only from the cell it started on); reindex the target; open it. A failure at any step before the switch removes the copy and unfreezes the source; after the switch, routing is put back by `revert_store_cell`. The old cell keeps the data until `purgeMigratedSource` runs, which needs explicit approval. Fault injection at every step is in the tests.
- **Retire**: only a cell with no merchants.

## What the mover copies, and what it refuses
Copies every row the merchant's channel owns (link tables, channel columns, rows hanging off them, the shoppers and staff behind them, with passwords and roles). IDs are preserved (Vendure keeps ids inside JSON and Stripe metadata; renumbering would break both). Platform rows (tax categories, zones, regions, sellers, tags, the shared payment method, platform roles, the root collection) are mapped by name or code. Refuses, changing nothing, if: the schemas differ; a row would collide on id; the channel already exists; the merchant's rows reference anything that is neither the merchant's nor a platform row (a cross-merchant reference); or the target lacks a platform row the merchant uses. Not copied by design: sessions (shoppers sign in again), the search index (rebuilt by `/control/reindex`), queue state, cell bookkeeping. Rule-collection members that point at other merchants' variants (Vendure stores rule matches across channels; reads are filtered) are copied only where both sides are the merchant's and are recomputed on the target.
Proved on two real databases: an engine booted on the copy serves the merchant through the real APIs (catalogue, collection, the same paid order, the shopper signs in with the same password, staff, promotions, stock and allocation), B is absent, and search works after the reindex.

## Findings from this phase
- Vendure stores collection rule matches **across all channels**: a merchant's rule collection can list other merchants' variants in `collection_product_variants_product_variant`. Reads are channel-filtered, so nothing is exposed, but the rows exist. The mover and discard treat them as derived data.
- Merchant-owned rows can only be moved safely because ids are made unique across cells. That costs id space: ids are 32-bit, so `size` (ids per table per cell) times the number of cells must stay under 2,147,483,647. It is a parameter to be decided from measurement, not a constant.

## What is not built (and why)
- **Railway and Neon infrastructure adapters** (`CellInfra`): the port is defined and every orchestration is tested against a fake with fault injection. Writing the adapters means creating real services and databases, which needs your approval of a staging run (Phase 5 does this with measurement). Required calls: create service from the engine image with its environment, create a Neon project/branch, set variables, deploy a version and roll back to the previous one, snapshot/branch for backup, restore to a new branch, delete.
- **Legacy dedicated cells** (ids from 1) cannot be moved into ranged cells without renumbering; the copy refuses. Merchants on legacy cells need a database-level move to another dedicated cell, or a one-off renumbering migration. No real merchant is on one.
- **Automatic acting on noisy-neighbour advice.** Throttling is automatic (bulkhead); moving and dedicated placement are recommendations until measured behaviour justifies automating them.
- **A scheduler** that runs the collector, health checks and backups: the functions exist (`collectCell`, `checkHealth`, `backupCell`); wiring them to a timer belongs with the deployed orchestrator service.


## Validation
See `phase-5-validation.md`: real Railway and Neon measurements, the local fleet drills (cell failure, database recovery, migration, deploy rollback, noisy neighbour) and the eight defects they found and fixed.
