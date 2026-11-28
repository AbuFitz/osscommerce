-- Marketing campaigns to an audience of customers who agreed to marketing email.
-- A campaign is written as a draft, then queued with its recipients; once queued its content can never change, so the record of what was sent stays true.
-- Consent is re-checked per recipient at send time against the append-only ledger, so a withdrawal between queueing and sending is honoured.
create table cp.campaigns (
  id text primary key,
  store_id text not null references cp.stores on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  subject text not null check (char_length(btrim(subject)) between 1 and 150),
  preheader text not null default '' check (char_length(preheader) <= 200),
  body text not null check (char_length(btrim(body)) between 1 and 8000),
  cta_label text not null default '' check (char_length(cta_label) <= 40),
  cta_url text not null default '' check (char_length(cta_url) <= 500),
  audience jsonb not null,
  status text not null default 'draft' check (status in ('draft','queued','sending','sent','cancelled')),
  recipients integer not null default 0 check (recipients >= 0),
  sent integer not null default 0 check (sent >= 0),
  skipped integer not null default 0 check (skipped >= 0),
  created_at timestamptz not null default now(),
  queued_at timestamptz,
  finished_at timestamptz,
  check ((cta_label = '') = (cta_url = ''))
);
create index campaigns_store_created on cp.campaigns(store_id, created_at desc);
create index campaigns_status on cp.campaigns(status) where status in ('queued','sending');

create table cp.campaign_recipients (
  campaign_id text not null references cp.campaigns on delete cascade,
  store_id text not null references cp.stores on delete cascade,
  email text not null check (email = lower(email)),
  name text not null default '',
  status text not null default 'pending' check (status in ('pending','sent','skipped','failed')),
  reason text,
  sent_at timestamptz,
  primary key (campaign_id, email)
);
create index campaign_recipients_pending on cp.campaign_recipients(campaign_id) where status = 'pending';

-- Content is frozen once a campaign leaves draft.
create function cp.campaigns_freeze() returns trigger language plpgsql as $$
begin
  if old.status <> 'draft' and (new.name, new.subject, new.preheader, new.body, new.cta_label, new.cta_url, new.audience, new.store_id) is distinct from (old.name, old.subject, old.preheader, old.body, old.cta_label, old.cta_url, old.audience, old.store_id) then
    raise exception 'a campaign that has been queued cannot be edited' using errcode = '55000';
  end if;
  return new;
end $$;
create trigger campaigns_freeze before update on cp.campaigns for each row execute function cp.campaigns_freeze();

alter table cp.campaigns enable row level security; alter table cp.campaign_recipients enable row level security;
create policy store_scope on cp.campaigns to oss_runtime using (store_id = nullif(current_setting('app.store_id', true), '')) with check (store_id = nullif(current_setting('app.store_id', true), ''));
create policy store_scope on cp.campaign_recipients to oss_runtime using (store_id = nullif(current_setting('app.store_id', true), '')) with check (store_id = nullif(current_setting('app.store_id', true), ''));
grant select, insert, update, delete on cp.campaigns to oss_runtime;
grant select, insert, update on cp.campaign_recipients to oss_runtime;

-- The worker has to find work across stores without being able to read any store's data: it learns only which campaign of which store is waiting.
create function cp.waiting_campaigns() returns table(store_id text, id text) language sql security definer set search_path = cp, pg_temp stable as $$
  select c.store_id, c.id from cp.campaigns c where c.status in ('queued','sending') order by c.queued_at limit 50
$$;
revoke all on function cp.waiting_campaigns() from public; grant execute on function cp.waiting_campaigns() to oss_runtime;

insert into cp.schema_migrations(version) values ('0020_campaigns') on conflict do nothing;
