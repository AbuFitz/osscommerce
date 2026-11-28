-- Run after migrations as the schema owner. Every assertion is rolled back.
begin;
insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ('camp_a','org','cell','eu-west-london','live'),('camp_b','org','cell','eu-west-london','live');
set local role oss_runtime;
select set_config('app.store_id','camp_a',true);
insert into cp.campaigns(id,store_id,name,subject,body,audience) values ('c1','camp_a','Autumn','Hello','Body text','{"kind":"all"}');
insert into cp.campaign_recipients(campaign_id,store_id,email) values ('c1','camp_a','pat@example.com');

do $$ declare n integer; begin
  -- a store sees only its own campaigns and recipients
  select count(*) into n from cp.campaigns; if n <> 1 then raise exception 'own campaign missing'; end if;
  perform set_config('app.store_id','camp_b',true);
  select count(*) into n from cp.campaigns; if n <> 0 then raise exception 'campaign crossed stores'; end if;
  select count(*) into n from cp.campaign_recipients; if n <> 0 then raise exception 'recipient crossed stores'; end if;
  begin insert into cp.campaigns(id,store_id,name,subject,body,audience) values ('c2','camp_a','x','x','x','{}'); raise exception 'wrote into another store'; exception when insufficient_privilege then null; end;
  perform set_config('app.store_id','camp_a',true);
  -- content is editable while a draft, frozen once queued
  update cp.campaigns set subject = 'Hello again' where id = 'c1';
  update cp.campaigns set status = 'queued', queued_at = now(), recipients = 1 where id = 'c1';
  begin update cp.campaigns set subject = 'Changed after queueing' where id = 'c1'; raise exception 'queued campaign was edited'; exception when sqlstate '55000' then null; end;
  update cp.campaigns set sent = 1 where id = 'c1';  -- counters still move
  -- the worker can find waiting work without reading content
  select count(*) into n from cp.waiting_campaigns() where store_id = 'camp_a' and id = 'c1'; if n <> 1 then raise exception 'waiting campaign not found'; end if;
  -- constraints
  begin insert into cp.campaigns(id,store_id,name,subject,body,audience,cta_label) values ('c3','camp_a','x','x','x','{}','Shop'); raise exception 'a button label without a link was accepted'; exception when check_violation then null; end;
  begin insert into cp.campaigns(id,store_id,name,subject,body,audience,status) values ('c4','camp_a','x','x','x','{}','bogus'); raise exception 'bad status accepted'; exception when check_violation then null; end;
end $$;
rollback;
