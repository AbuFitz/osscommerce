-- Cell orchestration: the registry of cells (shared and dedicated), measured capacity, health, per-merchant usage, durable operations, backups and merchant migration between cells.
-- Capacity is NEVER a number we assume: a cell takes new merchants only against a capacity profile that records the load test it was measured in (cp.capacity_profiles.workload_ref).

create type cp.cell_kind as enum ('shared','dedicated');
create type cp.cell_state as enum ('provisioning','active','draining','suspended','retired','failed');

alter table cp.cells
  add column kind cp.cell_kind not null default 'dedicated',
  add column state cp.cell_state not null default 'active',
  add column region text,
  add column engine_version text,
  add column cell_plan text not null default 'standard',
  add column database_ref text,                                          -- opaque reference to the database (for example a Neon branch id); never a connection string
  add column accepts_new_merchants boolean not null default false,       -- explicit: a cell takes new merchants only when an operator or the allocator has said so
  add column id_range_index integer check (id_range_index >= 0),         -- this cell's slice of the 32-bit id space (services/engine/src/isolation/id-range.ts): ids are unique across live cells so a merchant keeps its ids when it moves
  add column created_at timestamptz not null default now();
create unique index cells_live_id_range on cp.cells (id_range_index) where id_range_index is not null and state in ('provisioning','active','draining','suspended');

-- One merchant per dedicated cell, and no new merchant on a cell that is not active. Capacity on shared cells is governed by measured load (the allocator), not by a count here.
create function cp.enforce_cell_assignment() returns trigger language plpgsql as $$
declare c cp.cells;
begin
  select * into c from cp.cells where cell_id = new.cell_id;
  if not found then return new; end if;                                                    -- legacy stores may reference a cell that is registered later
  if tg_op = 'UPDATE' and new.cell_id is not distinct from old.cell_id then return new; end if;
  if new.lifecycle = 'archived' then return new; end if;
  if c.state <> 'active' then raise exception 'cell % is % and does not take merchants', c.cell_id, c.state using errcode = 'check_violation'; end if;
  if c.kind = 'dedicated' and exists (select 1 from cp.stores s where s.cell_id = c.cell_id and s.store_id <> new.store_id and s.lifecycle <> 'archived') then
    raise exception 'dedicated cell % already has its merchant', c.cell_id using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger stores_cell_assignment before insert or update of cell_id on cp.stores for each row execute function cp.enforce_cell_assignment();

-- Measured capacity. thresholds are the saturation points found by load test with the safety margin already applied; per_merchant is the measured load of one merchant by class.
-- There are deliberately no default numbers. A profile without a recorded workload is refused.
create table cp.capacity_profiles (
  profile_id text primary key,
  engine_version text not null, cell_plan text not null,
  measured_at timestamptz not null, workload_ref text not null check (length(btrim(workload_ref)) > 0),
  safety_margin numeric not null check (safety_margin between 0.05 and 0.5),
  thresholds jsonb not null check (thresholds ?& array['cpu','memory','db_connections','db_size_bytes','queue_depth','p95_latency_ms','error_rate']),
  per_merchant jsonb not null check (per_merchant ?& array['idle','normal','peak']),
  unique (engine_version, cell_plan)
);

create table cp.cell_metrics (
  cell_id text not null references cp.cells on delete cascade, at timestamptz not null,
  cpu numeric, memory numeric, db_connections integer, db_size_bytes bigint, queue_depth integer, p95_latency_ms integer, error_rate numeric, active_merchants integer,
  primary key (cell_id, at)
);
create table cp.merchant_usage (
  cell_id text not null references cp.cells on delete cascade, store_id text not null, at timestamptz not null,
  requests bigint not null default 0, db_ms bigint not null default 0, errors bigint not null default 0, throttled bigint not null default 0,
  primary key (cell_id, store_id, at)
);
create table cp.cell_health (
  cell_id text not null references cp.cells on delete cascade, at timestamptz not null default now(), check_name text not null, ok boolean not null, detail text,
  primary key (cell_id, at, check_name)
);

create type cp.cell_op_kind as enum ('provision','expand','deploy','backup','restore','suspend_store','reactivate_store','migrate_store','retire');
create type cp.cell_op_state as enum ('planned','running','succeeded','failed','rolled_back');
-- Every orchestration is a durable record: the idempotency key makes a retried request return the same operation, and `steps` is the log of what already happened (so a crashed run resumes and a failed one rolls back exactly what was done).
create table cp.cell_operations (
  op_id uuid primary key default gen_random_uuid(), kind cp.cell_op_kind not null, state cp.cell_op_state not null default 'planned',
  idempotency_key text not null unique, cell_id text, store_id text, params jsonb not null default '{}', steps jsonb not null default '[]', error text,
  requested_by text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), finished_at timestamptz
);
create index on cp.cell_operations (cell_id, created_at desc);
create index on cp.cell_operations (store_id, created_at desc);

create type cp.backup_kind as enum ('scheduled','pre_deploy','pre_migration','manual');
create table cp.cell_backups (
  backup_id uuid primary key default gen_random_uuid(), cell_id text not null references cp.cells on delete cascade, kind cp.backup_kind not null,
  ref text not null, taken_at timestamptz not null default now(), restore_verified_at timestamptz, retention_until timestamptz
);
create index on cp.cell_backups (cell_id, taken_at desc);

create table cp.store_migrations (
  migration_id uuid primary key default gen_random_uuid(), store_id text not null references cp.stores, from_cell text not null references cp.cells, to_cell text not null references cp.cells,
  state text not null default 'planned' check (state in ('planned','target_ready','source_frozen','copied','verified','switched','completed','rolled_back','failed')),
  op_id uuid references cp.cell_operations, checkpoint jsonb not null default '{}', created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (from_cell <> to_cell)
);
create unique index store_one_active_migration on cp.store_migrations (store_id) where state not in ('completed','rolled_back','failed');

-- Where a store's traffic goes right now, in one place. Routing refuses a cell that has been retired or failed.
create function cp.route_store(p_store text) returns table (cell_id text, url text, channel_token text, kind cp.cell_kind, state cp.cell_state, healthy boolean, lifecycle cp.store_lifecycle)
language sql security definer set search_path = cp, pg_temp stable as $$
  select c.cell_id, c.url, c.channel_token, c.kind, c.state, c.healthy, s.lifecycle from cp.stores s join cp.cells c on c.cell_id = s.cell_id where s.store_id = p_store and c.state in ('active','draining','suspended') $$;
revoke all on function cp.route_store(text) from public; grant execute on function cp.route_store(text) to oss_runtime;

-- The cut-over of a merchant migration: one transaction moves the routing and records it, only from the cell the migration was planned from and only to a healthy active cell.
create function cp.switch_store_cell(p_migration uuid) returns void language plpgsql security definer set search_path = cp, pg_temp as $$
declare m cp.store_migrations; t cp.cells;
begin
  select * into m from cp.store_migrations where migration_id = p_migration for update;
  if not found then raise exception 'unknown migration'; end if;
  if m.state <> 'verified' then raise exception 'migration is % and cannot be switched; it must be verified first', m.state using errcode = 'check_violation'; end if;
  select * into t from cp.cells where cell_id = m.to_cell;
  if t.state <> 'active' or not t.healthy then raise exception 'target cell % is not active and healthy', t.cell_id using errcode = 'check_violation'; end if;
  update cp.stores set cell_id = m.to_cell, updated_at = now() where store_id = m.store_id and cell_id = m.from_cell;
  if not found then raise exception 'store is no longer on the cell this migration started from' using errcode = 'check_violation'; end if;
  update cp.store_migrations set state = 'switched', updated_at = now() where migration_id = p_migration;
end $$;
revoke all on function cp.switch_store_cell(uuid) from public;

-- Undo a cut-over (only from 'switched'): routing goes back to the cell the migration started from, which still holds the merchant's data until its retention ends.
create function cp.revert_store_cell(p_migration uuid) returns void language plpgsql security definer set search_path = cp, pg_temp as $$
declare m cp.store_migrations;
begin
  select * into m from cp.store_migrations where migration_id = p_migration for update;
  if not found or m.state <> 'switched' then raise exception 'only a switched migration can be reverted' using errcode = 'check_violation'; end if;
  update cp.stores set cell_id = m.from_cell, updated_at = now() where store_id = m.store_id and cell_id = m.to_cell;
  if not found then raise exception 'store is no longer on the cell this migration switched to' using errcode = 'check_violation'; end if;
  update cp.store_migrations set state = 'rolled_back', updated_at = now() where migration_id = p_migration;
end $$;
revoke all on function cp.revert_store_cell(uuid) from public;

-- The orchestrator: privileged over cells, operations and migrations, with no access to merchant records beyond routing.
create role oss_orchestrator nologin;
grant usage on schema cp to oss_orchestrator;
grant select, insert, update on cp.cells, cp.cell_operations, cp.store_migrations, cp.cell_backups, cp.capacity_profiles to oss_orchestrator;
grant select, insert on cp.cell_metrics, cp.merchant_usage, cp.cell_health to oss_orchestrator;
-- Routing columns only: no organisation, payment or entitlement data.
grant select (store_id, cell_id, region, lifecycle, updated_at), update (cell_id, lifecycle, updated_at) on cp.stores to oss_orchestrator;
create policy orchestrator_routing on cp.stores to oss_orchestrator using (true) with check (true);
grant execute on function cp.switch_store_cell(uuid), cp.revert_store_cell(uuid), cp.route_store(text) to oss_orchestrator;
grant usage on all sequences in schema cp to oss_orchestrator;

insert into cp.schema_migrations(version) values ('0021_cell_orchestration') on conflict do nothing;
