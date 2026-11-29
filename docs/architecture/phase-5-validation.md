# Phase 5: validation against real infrastructure

Date: 29 November 2026. Status: **partly done, honestly labelled.** Real Railway and Neon numbers exist for the staging service that was already running. A *new* Railway/Neon fleet could not be deployed because Railway's GitHub link to the repository is failing (see "What is blocked"). Everything the orchestrator does was therefore proven on a **local fleet of real engine processes with real PostgreSQL databases**, driven by the real orchestrator, control client and data mover. Local numbers are labelled **local**; they say nothing about network latency or Railway/Neon pricing behaviour.

Evidence files: `docs/architecture/measure/fleet-drills.out.json` (raw results), `fleet-drills.ts` (the drills), `local-fleet.ts` (the stand-in for the platform). Re-run with `cd services/engine && npx tsx ../../docs/architecture/measure/fleet-drills.ts`.

## 1. Real Railway and Neon measurements (staging, 29 November 2026)
The only engine deployed is `engine-api` (Railway project `onesimplecommerce`, environment `staging`), running the **27 November build, which predates Phases 1 to 4**. Neon project `oss-commerce-staging`, free plan.

| Measurement | Result | Source |
|---|---|---|
| Idle engine, 7 days | CPU **0.0016 vCPU** average; resident memory **0.315 GB** average (min 0.263, one spike to 2.07 GB, a deploy); outbound **0.033 MB/hour** average | Railway metrics API |
| Railway price | **$20 per vCPU-month, $10 per GB-month**, metered per minute on actual use | Railway docs |
| Idle engine cost | about **$3.2 per month** (0.315 GB x $10 + 0.0016 vCPU x $20) | derived |
| Neon database awake | **17,160 s of the 1.30 M s since creation = 1.3%** | Neon project record (`active_time_seconds`) |
| Neon first request after idle | **3.7 s** (compute wake-up); then **0.2 s** warm | measured over HTTPS from the sandbox |
| Database round trip | warm `/ready` 0.20 s against `/health` 0.12 s: **about 80 ms per query** | measured |
| Railway region | the service runs in **`iad` (US East)**; the database is in **London**. `ams` (Amsterdam) is available | service config, region list |
| Neon plan | `free_v3`, 10 branches per project | project record |

What this tells us:
- The model's engine memory input (0.318 GB, measured locally) is **confirmed by Railway's own metrics (0.315 GB)**.
- The deployed engine's idle CPU (0.0016) is lower than the model's 0.005 input: the model is conservative here.
- The database slept 98.7% of the time **because that old build had no job-queue poller** (the plugin was silently dropped, fixed in Phase 1 work). See finding F1: the current engine does not let the database sleep.
- **Region is a real cost in latency.** 80 ms per query means a page that needs ten sequential queries spends 0.8 s on the network between Railway `iad` and Neon London. New cells should run in `ams`. (Existing `engine-api` is unchanged.)
- A 3.7 s cold start is customer-visible. On a shared cell this does not occur (the database never sleeps, F1); on any cell that is allowed to sleep it does.

## 2. What was proven on the local fleet
Hardware: 4 vCPU, 16 GB sandbox; engine and PostgreSQL on one host. Three cells (two shared, one dedicated), real engine processes started through the same `main.ts` commands Railway runs (`migrate:run`, `ids:range --apply`, `setup`, then the server), each with its own database and id range.

| Drill | Result |
|---|---|
| Provision a cell (migrate, id range, platform setup, boot, readiness) | **17 s each**, 51 s for three |
| Allocation | the allocator placed merchants through the real control surface (`/control/merchant`), prepare step creating each store on its cell first |
| **Cell failure** (`kill -9`) | marked unhealthy after **3 consecutive failed probes**; the two other cells stayed ready and healthy; requests to the dead cell were refused; after restart, healthy again after **2 good probes**, **9.4 s from kill to serving**; all data intact (590 orders before and after) |
| **Database loss and recovery** | back up, destroy the database, restore into a new cell, verified by readiness: **6.7 s from loss to serving**, restored data identical to the pre-loss data. The restored cell keeps the lost cell's id range. (Tiny database: restore time scales with size, to be measured on Neon.) |
| **Merchant migration between two live cells** | **1.7 s**, all ten steps, tables identical (counts and content hashes), the shopper signs in on the target with the same password, routing switched in one transaction, source still holds the data until an approved purge |
| **Bad deploy** | a build that cannot start is rolled back on the canary cell, the rollout stops, the other cell is never touched; a good rollout then reaches every cell, **including the cell that had just received a migrated merchant** (see F3) |
| **Noisy neighbour** | see section 3 |

## 3. Measured capacity of one engine process (local)
The engine is a single Node process, so one process saturates at **one vCPU**. Mixed shop and admin workload, no errors at any level:

| Load | Throughput | Latency p50 / p95 | CPU | Memory | DB connections |
|---|---:|---:|---:|---:|---:|
| Idle | 0 | n/a | 0.02 | 260 MB | 3 to 6 |
| 10 requests/s, open loop | 10/s | 46 / 68 ms | 0.38 | 339 MB | 10 |
| 4 concurrent | 40.5/s | 102 / 168 ms | 1.02 | 542 MB | 10 |
| 8 concurrent | 39.4/s | 155 / 512 ms | 0.98 | 577 MB | 10 |
| 16 concurrent | 38.3/s | 307 / 1,104 ms | 1.00 | 621 MB | 10 |
| 32 concurrent | 38.5/s | 594 / 2,136 ms | 0.94 | 643 MB | 10 |
| 64 concurrent | 42.1/s | 1,059 / 3,967 ms | 0.88 | 649 MB | 10 |

- **A process serves about 40 requests/s** of this mix; beyond that latency grows linearly and nothing fails. **CPU cost: 35 ms per request** through the full HTTP stack, 1.76x what the earlier per-request figures predicted. The economics model is now calibrated to it.
- **Capacity is CPU, not memory or connections.** Memory grows about 300 MB under load; connections stay at 10.
- A latency target of p95 under 1 s puts the practical ceiling near 16 concurrent requests, about 38 requests/s, which is the figure a capacity profile for this plan would record.

**Noisy neighbour.** One merchant sends 96 concurrent clients flat out while another sends 4 requests/s:

| Per-merchant limits | Flooder | Quiet merchant p50 / p95 |
|---|---|---|
| none needed (quiet merchant alone) | n/a | 40 / 59 ms |
| 64 concurrent, 500/s (what I set for the first runs; **far above what one cell serves**) | 3,212 of its requests throttled | **1,613 / 6,267 ms** |
| **4 concurrent, 7/s** (20% of the measured throughput) | 31,269 throttled | **97 / 467 ms** |

So limits that are not derived from measured capacity protect nobody, and limits derived from it cut the median damage about 17x. They do not remove it: a flooder still costs CPU just by being rejected (about 1,740 rejected requests a second), which is why the rejection path was made as cheap as possible and why **volumetric floods must also be stopped at the edge** (per-host rate limiting in front of the engine). The per-merchant allowance is `20% x measured cell throughput` here; the number that production uses comes from the profile of the real plan.

## 4. Findings, all fixed or recorded
- **F1. The current engine keeps its database awake.** With nothing happening, the cell database sees **about 27 transactions a second** (the durable job queue's polling query and a count over job state). A scale-to-zero database never sleeps. Shared cells already assume an always-on database, so their economics are unchanged. The dedicated-engine-and-database-per-merchant architecture is hit hard: the model's "database never sleeps" case (about £22 a merchant) is the real case. Levers if it is ever needed: a Redis-backed queue (no database polling), and a longer poll interval.
- **F2. Missing-account merchants could not be paused, frozen or migrated.** The control route recognised only merchants that already had a connected Stripe account. Fixed (`storeExists`), with a test. Found by the migration drill.
- **F3. A cell that had received a migrated merchant refused to start.** The boot check for id ranges rejected any database holding ids from another cell's range, which is exactly what migration produces. The next deploy or restart would have taken the cell down. Fixed: the boot check now looks at the id sequences only, and re-applying the range is a no-op. Found by the deploy drill after the migration drill. Tested.
- **F4. The mover did not handle platform ids that differ between cells.** Link rows to the default channel and the root collection were copied with the source's ids, and a fresh cell has no root collection at all. Fixed (default channel mapped by code, root collection recreated), and the test now renumbers the target's platform ids so it fails without the fix (confirmed by removing the fix). Found by the first fleet migration; the earlier mover test used template copies whose ids were identical.
- **F5. `ids:range` counted TypeORM's own `migrations` table.** Provisioning a real cell failed. Fixed.
- **F6. Re-running `ids:range --apply` on a populated cell would have rewound sequences.** Fixed (only empty tables are restarted) and tested.
- **F7. A shared cell's setup created a merchant on the platform's own channel.** Fixed: shared cells create platform data only.
- **F8. The economics model carried an assumed 250 merchants per cell.** Removed. Capacity is now bounded only by measured resources; with the calibrated CPU cost the model's derived bound is 164 merchants per cell at the assumed peak behaviour. That is a model output, not a production limit.

## 5. Economics after calibration (model, 15% contingency)
At 500 merchants, architecture B (shared cells): **£2.65 per merchant per month** (was £2.13 before calibrating CPU), 4 cells, **93% margin on £39**. At 1,000: £2.37, 94%. Dedicated engine and database per merchant with two replicas: about £12. See `docs/economics/results.md`. The result is insensitive to the calibration, which is the useful part: infrastructure is a small fraction of the price on shared cells and a large one on dedicated cells.

## 6. What is blocked, and exactly why
**Deploying a new fleet to Railway.** Railway answers "User does not have access to the repo" for `AbuFitz/osscommerce`, and its own dashboard's Connect Repo lists no repositories, although the GitHub app is installed with the repository selected. The existing `engine-api` service has not auto-deployed since 27 November for the same reason. Created and waiting: Railway service `fleet-s1` (variables set, no source), Neon project `oss-fleet-s1`. Two ways forward: re-link the Railway account to the GitHub account that owns the repository, or give a Railway project token for the staging environment and deploy with the Railway CLI (no GitHub needed). Until then the following are **not measured on real infrastructure**: network latency between a cell and its database in the same region, Neon scale and cold-start behaviour under a real multi-merchant load, real build and deploy times, Neon restore time at size, Railway cost under load, and the cost of keeping Neon awake.

## 7. Credentials left in place (rotate before any real data)
The Neon connection string for `oss-fleet-s1` and the generated secrets for `fleet-s1` passed through this session. They protect synthetic staging infrastructure only and should be rotated, or the project and service deleted, once the fleet work is finished.
