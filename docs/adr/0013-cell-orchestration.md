# ADR 0013: cell orchestration on measured capacity

Date: 29 November 2026. Status: implemented and tested; infrastructure adapters not enabled. Builds on ADR 0001 (reopened note), 0011 and 0012.

## Decision
Merchants live on shared cells by default and on dedicated cells when exceptional. A control-plane orchestrator places, deploys, backs up, suspends and migrates merchants and cells through durable, idempotent, reversible operations. **Capacity is established by load test and recorded as a capacity profile with its workload reference; no merchant-per-cell figure is assumed anywhere.** A cell without a profile takes no merchants.

## Consequences
- New tables (migration 0021), an `oss_orchestrator` role with routing-only access to stores, and a `@oss-commerce/cells` package.
- Every cell has an id range so merchants keep their ids when they move; the copy refuses on any collision, foreign reference or schema difference.
- Deploys require tenant-isolation proof for the exact commit.
- Per-merchant concurrency and rate allowances come from the profile; a shared cell does not start in staging or production without them.
- Dedicated cells stay available as the fallback and for exceptional merchants.
- Not built until approved: the Railway and Neon adapters.
See `docs/architecture/cell-orchestration.md`.
