-- Run after migrations as the schema owner. Every assertion is rolled back.
begin;
insert into cp.cells(cell_id,url,channel_token,mode,kind,state,accepts_new_merchants) values
  ('t_shared','https://s.example','shared-token-0123456789','live','shared','active',true),
  ('t_dedicated','https://d.example','dedicated-token-012345','live','dedicated','active',true),
  ('t_draining','https://x.example','draining-token-0123456','live','shared','draining',false),
  ('t_retired','https://r.example','retired-token-01234567','live','shared','retired',false);
do $$ begin
  -- shared cells take many merchants; the database imposes no merchant count (capacity is measured, not assumed)
  for i in 1..40 loop insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('t_s'||i,'org','t_shared','eu-west-london','ready'); end loop;
  -- two live cells can never share an id range; a retired cell gives its range back
  update cp.cells set id_range_index = 7 where cell_id = 't_shared';
  begin update cp.cells set id_range_index = 7 where cell_id = 't_dedicated'; raise exception 'two live cells share an id range'; exception when unique_violation then null; end;
  update cp.cells set id_range_index = 7, state = 'retired' where cell_id = 't_retired'; update cp.cells set id_range_index = null where cell_id = 't_retired';
  -- a dedicated cell takes exactly one
  insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('t_d1','org','t_dedicated','eu-west-london','ready');
  begin insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('t_d2','org','t_dedicated','eu-west-london','ready'); raise exception 'second merchant on a dedicated cell was accepted'; exception when check_violation then null; end;
  -- a cell that is draining or retired takes no new merchant
  begin insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('t_x','org','t_draining','eu-west-london','ready'); raise exception 'merchant placed on a draining cell'; exception when check_violation then null; end;
  begin insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('t_y','org','t_retired','eu-west-london','ready'); raise exception 'merchant placed on a retired cell'; exception when check_violation then null; end;
  -- capacity profiles need a recorded workload and the complete set of measured thresholds; there are no defaults
  begin insert into cp.capacity_profiles values ('p0','1.0','standard',now(),'  ',0.2,'{}','{}'); raise exception 'profile without a workload was accepted'; exception when check_violation then null; end;
  begin insert into cp.capacity_profiles values ('p1','1.0','standard',now(),'load-test-001',0.2,'{"cpu":0.6}','{"idle":{},"normal":{},"peak":{}}'); raise exception 'profile with missing thresholds was accepted'; exception when check_violation then null; end;
  insert into cp.capacity_profiles values ('p2','1.0','standard',now(),'load-test-001',0.2,'{"cpu":0.6,"memory":0.7,"db_connections":60,"db_size_bytes":1000000000,"queue_depth":200,"p95_latency_ms":800,"error_rate":0.01}','{"idle":{"cpu":0.001},"normal":{"cpu":0.01},"peak":{"cpu":0.05}}');
  -- operations are idempotent by key
  insert into cp.cell_operations(kind,idempotency_key,requested_by) values ('provision','k1','test');
  begin insert into cp.cell_operations(kind,idempotency_key,requested_by) values ('provision','k1','test'); raise exception 'duplicate idempotency key accepted'; exception when unique_violation then null; end;
end $$;
-- migrations: one active per store, only verified ones can be switched, and the switch moves routing in one step
do $$ declare m uuid; r record; begin
  insert into cp.cells(cell_id,url,channel_token,mode,kind,state,accepts_new_merchants) values ('t_target','https://t.example','target-token-0123456789','live','shared','active',true);
  insert into cp.store_migrations(store_id,from_cell,to_cell) values ('t_s1','t_shared','t_target') returning migration_id into m;
  begin insert into cp.store_migrations(store_id,from_cell,to_cell) values ('t_s1','t_shared','t_target'); raise exception 'second active migration accepted'; exception when unique_violation then null; end;
  begin perform cp.switch_store_cell(m); raise exception 'unverified migration was switched'; exception when check_violation then null; end;
  update cp.store_migrations set state='verified' where migration_id = m;
  update cp.cells set healthy = false where cell_id = 't_target';
  begin perform cp.switch_store_cell(m); raise exception 'switched onto an unhealthy cell'; exception when check_violation then null; end;
  update cp.cells set healthy = true where cell_id = 't_target';
  perform cp.switch_store_cell(m);
  select * into r from cp.route_store('t_s1'); if r.cell_id <> 't_target' then raise exception 'routing did not move'; end if;
  select * into r from cp.route_store('t_s2'); if r.cell_id <> 't_shared' then raise exception 'other merchants moved'; end if;
  if (select state from cp.store_migrations where migration_id = m) <> 'switched' then raise exception 'migration not recorded as switched'; end if;
  begin perform cp.switch_store_cell(m); raise exception 'a migration was switched twice'; exception when check_violation then null; end;
end $$;
-- routing refuses a retired cell
do $$ begin update cp.cells set state = 'retired' where cell_id = 't_target'; if exists (select 1 from cp.route_store('t_s1')) then raise exception 'routed to a retired cell'; end if; end $$;
-- the orchestrator sees routing columns only
set local role oss_orchestrator;
do $$ begin
  perform store_id, cell_id, lifecycle from cp.stores limit 1;
  begin perform organisation_id from cp.stores limit 1; raise exception 'orchestrator read organisation data'; exception when insufficient_privilege then null; end;
  begin perform entitlement_version from cp.stores limit 1; raise exception 'orchestrator read entitlements'; exception when insufficient_privilege then null; end;
end $$;
reset role;
-- the runtime role cannot see capacity, metrics, operations or migrations
set local role oss_runtime;
do $$ begin
  begin perform 1 from cp.cell_operations; raise exception 'runtime read operations'; exception when insufficient_privilege then null; end;
  begin perform 1 from cp.store_migrations; raise exception 'runtime read migrations'; exception when insufficient_privilege then null; end;
  begin perform 1 from cp.merchant_usage; raise exception 'runtime read usage'; exception when insufficient_privilege then null; end;
  begin perform 1 from cp.capacity_profiles; raise exception 'runtime read capacity'; exception when insufficient_privilege then null; end;
end $$;
rollback;
