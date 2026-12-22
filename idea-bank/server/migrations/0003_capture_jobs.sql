-- Milestone 1 follow-ups and milestone 2: revocation, saved searches and shortlists, private
-- uploads, background jobs, extraction records, provider usage and reversible CSV imports.

-- ---------------------------------------------------------------- revocation support
alter table ib.sources
  add column revoked_by uuid references ib.users,
  add column revoke_reason text,
  add column processing_state text not null default 'ready'
    check (processing_state in ('ready', 'needs_ocr', 'failed'));

-- A revoked source's passages keep their offsets and labels for the audit trail, but the text
-- is purged.
alter table ib.passages add column purged_at timestamptz;
alter table ib.passages drop constraint passages_check;
alter table ib.passages add constraint passages_text_check
  check (purged_at is not null or ((allowed_use = 'off_record') = (text is null)));

-- ---------------------------------------------------------------- private uploads
-- Original files, readable only by editors of the collection. Bytes are purged on revocation.
create table ib.uploads (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  filename text not null check (length(filename) between 1 and 255),
  file_type text not null check (file_type in ('txt', 'md', 'vtt', 'srt', 'docx', 'pdf')),
  size_bytes int not null check (size_bytes between 1 and 26214400),
  sha256 text not null,
  bytes bytea,
  purged_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  unique (id, collection_id)
);
create index uploads_hash on ib.uploads (collection_id, sha256);

-- ---------------------------------------------------------------- jobs
-- Claimed with an expiring lease. Deduplicated per collection by operation, entity version and
-- configuration version (dedupe_key), so a replay or a retry never creates a second job.
create table ib.jobs (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  kind text not null check (kind in ('ingest_file', 'extract')),
  dedupe_key text not null,
  input jsonb not null,
  input_version int not null default 1,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempt int not null default 0,
  max_attempts int not null default 3,
  run_after timestamptz not null default now(),
  lease_owner text,
  lease_until timestamptz,
  progress jsonb not null default '{}',
  result jsonb,
  error text,                            -- redacted, written for the strategist
  error_kind text check (error_kind in ('transient', 'permanent', 'blocked')),
  source_id uuid,
  created_by uuid not null references ib.users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (collection_id, dedupe_key)
);
create index jobs_ready on ib.jobs (status, run_after) where status in ('queued', 'running');
create index jobs_source on ib.jobs (source_id);

-- One extraction per source version and prompt version: a crash after the provider answered,
-- or a retry, cannot create a second set of suggestions.
create table ib.extractions (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  job_id uuid references ib.jobs,
  source_id uuid not null,
  source_version_id uuid not null,
  provider_mode text not null check (provider_mode in ('fixture', 'live')),
  model text not null,
  prompt_version text not null,
  input_hash text not null,
  ideas_created int not null default 0,
  rejected jsonb not null default '[]',  -- ids and reasons only
  created_at timestamptz not null default now(),
  foreign key (source_version_id, collection_id) references ib.source_versions (id, collection_id),
  unique (collection_id, source_version_id, prompt_version)
);

alter table ib.ideas add column extraction_id uuid references ib.extractions,
                     add column next_action text;

-- Cost ledger: an estimate is reserved before a paid call and settled after it.
create table ib.provider_usage (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  job_id uuid references ib.jobs,
  provider text not null,
  model text not null,
  operation text not null,
  status text not null check (status in ('reserved', 'settled', 'released')),
  estimated_usd numeric(12, 6) not null,
  actual_usd numeric(12, 6),
  input_tokens int,
  output_tokens int,
  created_at timestamptz not null default now()
);
create index provider_usage_month on ib.provider_usage (collection_id, created_at);

-- ---------------------------------------------------------------- imports
create table ib.import_batches (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  kind text not null check (kind in ('ideas', 'posts')),
  file_hash text not null,
  filename text,
  row_count int not null,
  created_count int not null,
  skipped_count int not null,
  status text not null default 'committed' check (status in ('committed', 'reverted')),
  summary jsonb not null default '{}',
  created_by uuid references ib.users,
  created_at timestamptz not null default now(),
  reverted_at timestamptz,
  reverted_by uuid references ib.users,
  unique (id, collection_id)
);
create unique index import_once on ib.import_batches (collection_id, kind, file_hash) where status = 'committed';

create table ib.import_items (
  batch_id uuid not null,
  collection_id uuid not null,
  entity_kind text not null check (entity_kind in ('idea', 'post', 'evidence')),
  entity_id uuid not null,
  external_id text,
  primary key (batch_id, entity_kind, entity_id),
  foreign key (batch_id, collection_id) references ib.import_batches (id, collection_id)
);

-- ---------------------------------------------------------------- saved searches and shortlists
-- Private to their owner by default.
create table ib.saved_searches (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  owner_id uuid not null default auth.uid() references ib.users,
  author_id uuid,
  name text not null check (length(btrim(name)) between 1 and 80),
  filters jsonb not null,
  filter_version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (author_id, collection_id) references ib.authors (id, collection_id),
  unique (owner_id, collection_id, name)
);

create table ib.shortlists (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  owner_id uuid not null default auth.uid() references ib.users,
  name text not null check (length(btrim(name)) between 1 and 80),
  created_at timestamptz not null default now(),
  unique (id, collection_id),
  unique (owner_id, collection_id, name)
);

create table ib.shortlist_items (
  shortlist_id uuid not null,
  idea_id uuid not null,
  collection_id uuid not null,
  decision text not null default 'shortlisted' check (decision in ('shortlisted', 'accepted', 'held', 'rejected')),
  reason text,
  added_at timestamptz not null default now(),
  primary key (shortlist_id, idea_id),
  foreign key (shortlist_id, collection_id) references ib.shortlists (id, collection_id) on delete cascade,
  foreign key (idea_id, collection_id) references ib.ideas (id, collection_id) on delete cascade
);

-- ---------------------------------------------------------------- revocation
-- Deny first: hide the source, purge its text and files, strip evidence excerpts, cancel pending
-- work and hold every dependent idea until it is reverified. Returns ids and counts only.
create function ib_private.revoke_source(sid uuid, reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s ib.sources; held uuid[]; cancelled int; purged int;
begin
  select * into s from ib.sources where id = sid;
  if not found or not ib_private.can_edit(s.collection_id) then
    raise exception 'not_found' using errcode = '42501';
  end if;
  if s.revoked_at is not null then
    return jsonb_build_object('source_id', sid, 'revoked_at', s.revoked_at, 'already_revoked', true);
  end if;
  update ib.sources set revoked_at = now(), revoked_by = auth.uid(), revoke_reason = reason where id = sid;

  delete from ib.restricted_passages r using ib.passages p where p.id = r.passage_id and p.source_id = sid;
  update ib.passages set text = null, purged_at = now() where source_id = sid and purged_at is null;
  get diagnostics purged = row_count;
  update ib.uploads u set bytes = null, purged_at = now()
    from ib.source_versions v where v.source_id = sid and v.object_key = 'upload:' || u.id::text and u.purged_at is null;

  update ib.idea_evidence e set excerpt = null, paraphrase = '[withheld: source revoked]', reviewer_id = null, checked_at = null
    from ib.passages p where p.id = e.passage_id and p.source_id = sid;

  with h as (
    update ib.ideas i set state = 'held', state_reason = 'A source was revoked. Reverify with independent evidence.',
                          updated_by = auth.uid()
     where i.state in ('candidate', 'ready')
       and exists (select 1 from ib.idea_evidence e join ib.passages p on p.id = e.passage_id
                    where e.idea_id = i.id and p.source_id = sid)
    returning i.id)
  select coalesce(array_agg(id), '{}') into held from h;

  update ib.jobs set status = 'cancelled', error = 'The source was revoked', error_kind = 'blocked',
                     finished_at = now(), lease_owner = null, lease_until = null, updated_at = now()
   where source_id = sid and status in ('queued', 'running');
  get diagnostics cancelled = row_count;

  insert into ib.audit_events (collection_id, actor_id, action, entity_kind, entity_id, meta)
  values (s.collection_id, auth.uid(), 'source_revoked', 'source', sid,
          jsonb_build_object('held_ideas', cardinality(held), 'cancelled_jobs', cancelled, 'purged_passages', purged));

  return jsonb_build_object('source_id', sid, 'revoked_at', now(), 'held_idea_ids', to_jsonb(held),
                            'cancelled_jobs', cancelled, 'purged_passages', purged, 'already_revoked', false);
end $$;

-- Undo a committed import: delete what it created, unless someone has since worked on it.
create function ib_private.revert_import(bid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b ib.import_batches; removed int := 0; kept jsonb := '[]'; it record;
begin
  select * into b from ib.import_batches where id = bid;
  if not found or not ib_private.can_edit(b.collection_id) then
    raise exception 'not_found' using errcode = '42501';
  end if;
  if b.status = 'reverted' then return jsonb_build_object('batch_id', bid, 'already_reverted', true); end if;
  for it in select * from ib.import_items where batch_id = bid and entity_kind = 'idea' loop
    if exists (select 1 from ib.ideas i where i.id = it.entity_id and (i.revision > 1 or i.state not in ('candidate', 'held')))
       or exists (select 1 from ib.idea_evidence e where e.idea_id = it.entity_id and e.reviewer_id is not null)
       or exists (select 1 from ib.post_ideas pi where pi.idea_id = it.entity_id
                    and not exists (select 1 from ib.import_items x where x.batch_id = bid and x.entity_id = pi.post_id)) then
      kept := kept || jsonb_build_object('idea_id', it.entity_id, 'external_id', it.external_id, 'reason', 'edited after import');
    else
      delete from ib.ideas where id = it.entity_id;
      removed := removed + 1;
    end if;
  end loop;
  for it in select * from ib.import_items where batch_id = bid and entity_kind = 'post' loop
    delete from ib.posts where id = it.entity_id;
    removed := removed + 1;
  end loop;
  update ib.import_batches set status = 'reverted', reverted_at = now(), reverted_by = auth.uid() where id = bid;
  insert into ib.audit_events (collection_id, actor_id, action, entity_kind, entity_id, meta)
  values (b.collection_id, auth.uid(), 'import_reverted', 'import', bid, jsonb_build_object('removed', removed, 'kept', jsonb_array_length(kept)));
  return jsonb_build_object('batch_id', bid, 'removed', removed, 'kept', kept, 'already_reverted', false);
end $$;

-- ---------------------------------------------------------------- row-level security
alter table ib.uploads enable row level security;
alter table ib.jobs enable row level security;
alter table ib.extractions enable row level security;
alter table ib.provider_usage enable row level security;
alter table ib.import_batches enable row level security;
alter table ib.import_items enable row level security;
alter table ib.saved_searches enable row level security;
alter table ib.shortlists enable row level security;
alter table ib.shortlist_items enable row level security;

create policy uploads_read on ib.uploads for select to authenticated using (ib_private.can_edit(collection_id));
create policy uploads_insert on ib.uploads for insert to authenticated with check (ib_private.can_edit(collection_id));

create policy jobs_read on ib.jobs for select to authenticated using (ib_private.can_read(collection_id));
create policy jobs_insert on ib.jobs for insert to authenticated with check (ib_private.can_edit(collection_id) and created_by = auth.uid());
create policy jobs_update on ib.jobs for update to authenticated
  using (ib_private.can_edit(collection_id)) with check (ib_private.can_edit(collection_id));

create policy extractions_read on ib.extractions for select to authenticated using (ib_private.can_read(collection_id));
create policy extractions_insert on ib.extractions for insert to authenticated with check (ib_private.can_edit(collection_id));
create policy extractions_update on ib.extractions for update to authenticated
  using (ib_private.can_edit(collection_id)) with check (ib_private.can_edit(collection_id));
create policy usage_read on ib.provider_usage for select to authenticated using (ib_private.can_read(collection_id));

do $$
declare t text;
begin
  foreach t in array array['import_batches', 'import_items'] loop
    execute format('create policy %1$s_read on ib.%1$s for select to authenticated using (ib_private.can_read(collection_id))', t);
    execute format('create policy %1$s_insert on ib.%1$s for insert to authenticated with check (ib_private.can_edit(collection_id))', t);
  end loop;
  foreach t in array array['saved_searches', 'shortlists'] loop
    execute format('create policy %1$s_own on ib.%1$s for all to authenticated
                      using (owner_id = auth.uid() and ib_private.can_read(collection_id))
                      with check (owner_id = auth.uid() and ib_private.can_read(collection_id))', t);
  end loop;
end $$;
create policy shortlist_items_own on ib.shortlist_items for all to authenticated
  using (exists (select 1 from ib.shortlists s where s.id = shortlist_id and s.owner_id = auth.uid())
         and ib_private.can_read(collection_id))
  with check (exists (select 1 from ib.shortlists s where s.id = shortlist_id and s.owner_id = auth.uid())
              and ib_private.can_read(collection_id));

grant select, insert on ib.uploads, ib.import_batches, ib.import_items to authenticated;
grant select, insert, update on ib.jobs, ib.extractions to authenticated;
grant select on ib.provider_usage to authenticated;
grant select, insert, update, delete on ib.saved_searches, ib.shortlists, ib.shortlist_items to authenticated;
grant execute on all functions in schema ib_private to authenticated;
