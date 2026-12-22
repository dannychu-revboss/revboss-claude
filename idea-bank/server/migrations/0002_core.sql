-- RevBoss Idea Bank, milestone 1: client boundaries, authors, sources and passages, ideas and
-- evidence, post history and coverage, search documents, audit. Every content row carries
-- collection_id; foreign keys are collection-bound so a row can never point across clients.

create extension if not exists pgcrypto;
create schema ib;
create schema ib_private;

-- ---------------------------------------------------------------- tenancy
create table ib.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table ib.users (
  id uuid primary key default gen_random_uuid(),       -- = auth.users.id on Supabase
  workspace_id uuid not null references ib.workspaces,
  email text not null unique,
  name text not null,
  is_workspace_admin boolean not null default false,  -- manages access; grants no content access
  created_at timestamptz not null default now()
);

create table ib.clients (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references ib.workspaces,
  name text not null,
  slug text not null,
  time_zone text not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, slug)
);

create table ib.collections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references ib.workspaces,
  kind text not null check (kind in ('client', 'shared')),
  client_id uuid unique references ib.clients,         -- one private collection per client
  name text not null,
  created_at timestamptz not null default now(),
  check ((kind = 'client') = (client_id is not null))
);

-- viewer: read. strategist: edit a client collection. curator: edit a shared collection.
create table ib.memberships (
  user_id uuid not null references ib.users,
  collection_id uuid not null references ib.collections,
  role text not null check (role in ('viewer', 'strategist', 'curator')),
  can_review_restricted boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (user_id, collection_id)
);

-- ---------------------------------------------------------------- access helpers
-- SECURITY DEFINER so policies can read memberships without recursing through RLS.
-- They only ever answer for the calling user (auth.uid()).
create function ib_private.member_role(cid uuid) returns text
language sql stable security definer set search_path = '' as $$
  select m.role from ib.memberships m where m.user_id = auth.uid() and m.collection_id = cid
$$;

create function ib_private.can_read(cid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from ib.memberships m where m.user_id = auth.uid() and m.collection_id = cid)
$$;

create function ib_private.can_edit(cid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from ib.memberships m join ib.collections c on c.id = m.collection_id
    where m.user_id = auth.uid() and m.collection_id = cid
      and ((c.kind = 'client' and m.role = 'strategist') or (c.kind = 'shared' and m.role = 'curator')))
$$;

create function ib_private.can_review_restricted(cid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from ib.memberships m where m.user_id = auth.uid()
                 and m.collection_id = cid and m.can_review_restricted)
$$;

create function ib_private.my_workspace() returns uuid
language sql stable security definer set search_path = '' as $$
  select u.workspace_id from ib.users u where u.id = auth.uid()
$$;

create function ib_private.norm(t text) returns text
language sql immutable as $$ select regexp_replace(btrim(coalesce(t, '')), '\s+', ' ', 'g') $$;

-- ---------------------------------------------------------------- authors and briefs
create table ib.authors (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  name text not null,
  kind text not null default 'person' check (kind in ('person', 'company')),
  speaker_key text,                     -- how this author appears as a speaker in transcripts
  headline text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  unique (id, collection_id),
  unique (collection_id, speaker_key)
);

create table ib.brief_versions (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null,
  author_id uuid not null,
  revision int not null,
  reader_segments text[] not null default '{}',
  buyer_decisions text[] not null default '{}',
  positioning text,
  pillars text[] not null default '{}',
  exclusions text[] not null default '{}',
  approved_sources text[] not null default '{}',
  goals text[] not null default '{}',
  effective_date date not null default current_date,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  foreign key (author_id, collection_id) references ib.authors (id, collection_id),
  unique (author_id, revision)
);
create unique index brief_one_active on ib.brief_versions (author_id) where is_active;

-- ---------------------------------------------------------------- sources and passages
create table ib.sources (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  kind text not null check (kind in ('interview', 'article', 'newsletter', 'social_post', 'note',
                                     'report', 'web_page', 'other')),
  title text not null,
  external_id text,
  canonical_url text check (canonical_url is null or canonical_url ~ '^https://'),
  publisher text,
  published_at timestamptz,
  observed_at timestamptz,
  -- Editorial permissions: null = unknown, and unknown blocks the dependent action.
  may_process_externally boolean,
  may_use_internal_research boolean,
  may_paraphrase boolean,
  may_quote boolean,
  may_name_subject boolean,
  embargo_until timestamptz,
  sensitivity text not null default 'normal' check (sensitivity in ('normal', 'sensitive')),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  unique (id, collection_id)
);
create unique index sources_external on ib.sources (collection_id, external_id) where external_id is not null;

create table ib.source_versions (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null,
  collection_id uuid not null,
  version int not null,
  content_hash text not null,
  object_key text,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  foreign key (source_id, collection_id) references ib.sources (id, collection_id),
  unique (id, collection_id),
  unique (source_id, version)
);
create unique index source_versions_hash on ib.source_versions (collection_id, content_hash);

create table ib.passages (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null,
  source_id uuid not null,
  source_version_id uuid not null,
  seq int not null,
  label text,                           -- local alias such as p1, unique per version
  speaker text,                         -- speaker key, or null when unknown; never invented
  locator text,                         -- timestamp, page or paragraph as found in the source
  char_start int not null,
  char_end int not null,
  allowed_use text not null check (allowed_use in ('quote', 'paraphrase', 'internal', 'off_record', 'unknown')),
  text text,                            -- null for off-record passages: that text lives in restricted_passages
  review_status text not null default 'unreviewed' check (review_status in ('unreviewed', 'reviewed')),
  created_at timestamptz not null default now(),
  foreign key (source_id, collection_id) references ib.sources (id, collection_id),
  foreign key (source_version_id, collection_id) references ib.source_versions (id, collection_id),
  unique (id, collection_id),
  unique (source_version_id, seq),
  check ((allowed_use = 'off_record') = (text is null))
);

-- Off-record originals, readable only by members explicitly allowed to review restricted text.
create table ib.restricted_passages (
  passage_id uuid primary key,
  collection_id uuid not null,
  text text not null,
  foreign key (passage_id, collection_id) references ib.passages (id, collection_id)
);

-- ---------------------------------------------------------------- ideas and evidence
create table ib.ideas (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  title text not null check (length(btrim(title)) > 0),
  claim text,                            -- one central claim, or an open question
  claim_kind text check (claim_kind in ('observation', 'measured_outcome', 'opinion', 'advice', 'open_question')),
  reader text,
  reader_decision text,
  takeaway text,
  angle text,
  audience text,
  pillar text,
  format text,
  channel text not null default 'linkedin',
  author_id uuid,
  rationale text,
  evidence_gap text,
  interview_question text,
  ask_next_interview boolean not null default false,
  notes text,                            -- private team notes
  originality smallint check (originality between 1 and 5),
  icp_fit smallint check (icp_fit between 1 and 5),
  completeness smallint check (completeness between 1 and 5),
  state text not null default 'candidate'
    check (state in ('candidate', 'held', 'ready', 'archived', 'rejected', 'merged')),
  state_reason text,
  origin text not null default 'manual'
    check (origin in ('manual', 'import', 'extraction', 'discovery', 'shared_adaptation')),
  shared_parent_id uuid references ib.ideas,
  merged_into_id uuid,
  legacy_id text,
  revision int not null default 1,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  updated_at timestamptz not null default now(),
  updated_by uuid references ib.users,
  foreign key (author_id, collection_id) references ib.authors (id, collection_id),
  foreign key (merged_into_id, collection_id) references ib.ideas (id, collection_id),
  unique (id, collection_id)
);
create index ideas_collection_state on ib.ideas (collection_id, state);
create index ideas_author on ib.ideas (author_id);
create unique index ideas_legacy on ib.ideas (collection_id, legacy_id) where legacy_id is not null;

create table ib.idea_versions (
  idea_id uuid not null references ib.ideas on delete cascade,
  revision int not null,
  collection_id uuid not null,
  snapshot jsonb not null,
  changed_by uuid,
  changed_at timestamptz not null default now(),
  primary key (idea_id, revision)
);

create table ib.idea_evidence (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null,
  idea_id uuid not null,
  passage_id uuid not null,
  claim text not null,                   -- the specific claim this passage supports
  excerpt text,                          -- exact span of the passage (validated)
  paraphrase text,                       -- labeled paraphrase written by the strategist
  attribution text,                      -- speaker key the claim is attributed to
  support text not null check (support in ('supported', 'qualify', 'conflicting', 'unsupported')),
  reviewer_id uuid references ib.users,
  checked_at timestamptz,
  added_in_revision int not null,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  foreign key (idea_id, collection_id) references ib.ideas (id, collection_id) on delete cascade,
  foreign key (passage_id, collection_id) references ib.passages (id, collection_id),
  unique (idea_id, passage_id, claim),
  check (excerpt is not null or paraphrase is not null)
);
create index evidence_idea on ib.idea_evidence (idea_id);
create index evidence_passage on ib.idea_evidence (passage_id);

-- ---------------------------------------------------------------- posts and coverage
create table ib.posts (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null,
  author_id uuid,
  channel text not null default 'linkedin',
  external_id text,
  text text,
  summary text,
  url text check (url is null or url ~ '^https://'),
  status text not null check (status in ('planned', 'drafted', 'client_approved', 'published')),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references ib.users,
  updated_at timestamptz not null default now(),
  foreign key (author_id, collection_id) references ib.authors (id, collection_id),
  unique (id, collection_id),
  check (status <> 'published' or published_at is not null)
);
create unique index posts_external on ib.posts (collection_id, channel, external_id) where external_id is not null;
create index posts_published on ib.posts (collection_id, status, published_at);

create table ib.post_ideas (
  post_id uuid not null,
  idea_id uuid not null,
  collection_id uuid not null,
  linked_by uuid references ib.users,
  linked_at timestamptz not null default now(),
  primary key (post_id, idea_id),
  foreign key (post_id, collection_id) references ib.posts (id, collection_id) on delete cascade,
  foreign key (idea_id, collection_id) references ib.ideas (id, collection_id) on delete cascade
);
create index post_ideas_idea on ib.post_ideas (idea_id);

-- Missing post records alone never prove an idea is unused: coverage must be confirmed.
create table ib.coverage_windows (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references ib.collections,
  channel text not null default 'linkedin',
  author_id uuid,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  confirmed_by uuid not null references ib.users,
  confirmed_at timestamptz not null default now(),
  note text,
  foreign key (author_id, collection_id) references ib.authors (id, collection_id),
  check (ends_at > starts_at)
);

-- ---------------------------------------------------------------- search, audit, idempotency
create table ib.search_documents (
  entity_kind text not null default 'idea' check (entity_kind in ('idea')),
  entity_id uuid not null references ib.ideas on delete cascade,
  collection_id uuid not null,
  revision int not null,
  search_text text not null,
  tsv tsvector not null,
  text_hash text not null,
  updated_at timestamptz not null default now(),
  primary key (entity_kind, entity_id)
);
create index search_documents_tsv on ib.search_documents using gin (tsv);
create index search_documents_collection on ib.search_documents (collection_id);

create table ib.audit_events (
  id bigint generated always as identity primary key,
  collection_id uuid references ib.collections,
  actor_id uuid references ib.users,
  action text not null,
  entity_kind text,
  entity_id uuid,
  meta jsonb not null default '{}',     -- ids and counts only, never source text
  at timestamptz not null default now()
);

create table ib.idempotency_keys (
  collection_id uuid not null references ib.collections,
  operation text not null,
  key text not null,
  request_hash text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (collection_id, operation, key)
);

-- ---------------------------------------------------------------- integrity triggers
create function ib_private.clients_check_tz() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform now() at time zone new.time_zone;   -- raises on an unknown time zone
  return new;
end $$;
create trigger clients_check_tz before insert or update on ib.clients
  for each row execute function ib_private.clients_check_tz();

create function ib_private.ideas_before_write() returns trigger
language plpgsql set search_path = '' as $$
declare parent_coll uuid; parent_kind text; own_kind text;
begin
  if tg_op = 'UPDATE' then
    if new.collection_id <> old.collection_id then raise exception 'ideas cannot move between collections'; end if;
    new.revision := old.revision + 1;
    new.updated_at := now();
  end if;
  if new.shared_parent_id is not null and (tg_op = 'INSERT' or new.shared_parent_id is distinct from old.shared_parent_id) then
    select i.collection_id, c.kind into parent_coll, parent_kind
      from ib.ideas i join ib.collections c on c.id = i.collection_id where i.id = new.shared_parent_id;
    select kind into own_kind from ib.collections where id = new.collection_id;
    if parent_kind is distinct from 'shared' or own_kind <> 'client' then
      raise exception 'shared_parent_id must point from a client idea to a shared idea';
    end if;
  end if;
  -- Client ideas need an author and checked evidence to be ready. Shared frameworks are
  -- RevBoss-owned and approved by a curator instead.
  if new.state = 'ready' and (tg_op = 'INSERT' or old.state <> 'ready')
     and (select kind from ib.collections where id = new.collection_id) = 'client' then
    if new.author_id is null then raise exception 'not_ready: author required'; end if;
    if not exists (select 1 from ib.idea_evidence e where e.idea_id = new.id
                   and e.support in ('supported', 'qualify') and e.reviewer_id is not null) then
      raise exception 'not_ready: needs reviewed supporting evidence';
    end if;
    if exists (select 1 from ib.idea_evidence e where e.idea_id = new.id
               and (e.reviewer_id is null or e.support in ('conflicting', 'unsupported'))) then
      raise exception 'not_ready: unreviewed, conflicting or unsupported evidence';
    end if;
  end if;
  return new;
end $$;
create trigger ideas_before_write before insert or update on ib.ideas
  for each row execute function ib_private.ideas_before_write();

-- Version snapshots are written by the database, never by the caller.
create function ib_private.ideas_snapshot() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into ib.idea_versions (idea_id, revision, collection_id, snapshot, changed_by)
  values (new.id, new.revision, new.collection_id, to_jsonb(new) - 'notes', auth.uid())
  on conflict do nothing;
  return null;
end $$;
create trigger ideas_snapshot after insert or update on ib.ideas
  for each row execute function ib_private.ideas_snapshot();

create function ib_private.evidence_before_write() returns trigger
language plpgsql set search_path = '' as $$
declare p record;
begin
  select allowed_use, text, speaker into p from ib.passages where id = new.passage_id;
  if p.allowed_use in ('off_record', 'internal') then
    raise exception 'evidence_rejected: % passages cannot support a claim', p.allowed_use;
  end if;
  if new.excerpt is not null and
     position(ib_private.norm(new.excerpt) in ib_private.norm(p.text)) = 0 then
    raise exception 'evidence_rejected: excerpt is not an exact span of the passage';
  end if;
  if new.attribution is not null and new.attribution is distinct from p.speaker then
    raise exception 'evidence_rejected: attribution does not match the passage speaker';
  end if;
  return new;
end $$;
create trigger evidence_before_write before insert or update on ib.idea_evidence
  for each row execute function ib_private.evidence_before_write();

-- Search documents hold only permitted text: strategist-written idea fields, evidence claims and
-- paraphrases, and excerpts from quotable or paraphrasable passages of unrevoked sources.
create function ib_private.refresh_idea_doc(iid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare i ib.ideas; a text; b text; c text; full_text text;
begin
  select * into i from ib.ideas where id = iid;
  if not found then return; end if;
  a := concat_ws(' ', i.title, i.claim, i.reader_decision);
  b := concat_ws(' ', i.pillar, i.audience, i.reader, i.takeaway, i.angle, i.format);
  select string_agg(concat_ws(' ', e.claim, e.paraphrase,
           case when p.allowed_use in ('quote', 'paraphrase') and s.revoked_at is null then e.excerpt end), ' ')
    into c
    from ib.idea_evidence e join ib.passages p on p.id = e.passage_id join ib.sources s on s.id = p.source_id
   where e.idea_id = iid and e.support in ('supported', 'qualify');
  full_text := concat_ws(' ', a, b, c);
  insert into ib.search_documents (entity_kind, entity_id, collection_id, revision, search_text, tsv, text_hash)
  values ('idea', iid, i.collection_id, i.revision, full_text,
          setweight(to_tsvector('english', coalesce(a, '')), 'A') ||
          setweight(to_tsvector('english', coalesce(b, '')), 'B') ||
          setweight(to_tsvector('english', coalesce(c, '')), 'C'),
          md5(full_text))
  on conflict (entity_kind, entity_id) do update
    set revision = excluded.revision, search_text = excluded.search_text, tsv = excluded.tsv,
        text_hash = excluded.text_hash, updated_at = now();
end $$;

create function ib_private.ideas_refresh() returns trigger
language plpgsql security definer set search_path = '' as $$
begin perform ib_private.refresh_idea_doc(new.id); return null; end $$;
create trigger ideas_refresh after insert or update on ib.ideas
  for each row execute function ib_private.ideas_refresh();

create function ib_private.evidence_refresh() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform ib_private.refresh_idea_doc(case when tg_op = 'DELETE' then old.idea_id else new.idea_id end);
  return null;
end $$;
create trigger evidence_refresh after insert or update or delete on ib.idea_evidence
  for each row execute function ib_private.evidence_refresh();

create function ib_private.posts_touch() returns trigger
language plpgsql set search_path = '' as $$ begin new.updated_at := now(); return new; end $$;
create trigger posts_touch before update on ib.posts for each row execute function ib_private.posts_touch();

-- ---------------------------------------------------------------- row-level security
alter table ib.workspaces enable row level security;
alter table ib.users enable row level security;
alter table ib.clients enable row level security;
alter table ib.collections enable row level security;
alter table ib.memberships enable row level security;
alter table ib.authors enable row level security;
alter table ib.brief_versions enable row level security;
alter table ib.sources enable row level security;
alter table ib.source_versions enable row level security;
alter table ib.passages enable row level security;
alter table ib.restricted_passages enable row level security;
alter table ib.ideas enable row level security;
alter table ib.idea_versions enable row level security;
alter table ib.idea_evidence enable row level security;
alter table ib.posts enable row level security;
alter table ib.post_ideas enable row level security;
alter table ib.coverage_windows enable row level security;
alter table ib.search_documents enable row level security;
alter table ib.audit_events enable row level security;
alter table ib.idempotency_keys enable row level security;

create policy ws_read on ib.workspaces for select to authenticated using (id = ib_private.my_workspace());
create policy users_read on ib.users for select to authenticated using (workspace_id = ib_private.my_workspace());
create policy memberships_read on ib.memberships for select to authenticated using (user_id = auth.uid());
create policy collections_read on ib.collections for select to authenticated using (ib_private.can_read(id));
create policy clients_read on ib.clients for select to authenticated
  using (exists (select 1 from ib.collections c where c.client_id = clients.id and ib_private.can_read(c.id)));

-- Standard content policies: read with membership, write with an edit role. No deletes except
-- evidence and post links, which editors may remove.
do $$
declare t text;
begin
  foreach t in array array['authors', 'brief_versions', 'sources', 'source_versions', 'passages', 'ideas',
                           'idea_evidence', 'posts', 'post_ideas', 'coverage_windows'] loop
    execute format('create policy %1$s_read on ib.%1$s for select to authenticated using (ib_private.can_read(collection_id))', t);
    execute format('create policy %1$s_insert on ib.%1$s for insert to authenticated with check (ib_private.can_edit(collection_id))', t);
    execute format('create policy %1$s_update on ib.%1$s for update to authenticated using (ib_private.can_edit(collection_id)) with check (ib_private.can_edit(collection_id))', t);
  end loop;
end $$;
create policy idea_evidence_delete on ib.idea_evidence for delete to authenticated using (ib_private.can_edit(collection_id));
create policy post_ideas_delete on ib.post_ideas for delete to authenticated using (ib_private.can_edit(collection_id));

-- Revoked sources disappear for everyone, including their passages.
drop policy sources_read on ib.sources;
create policy sources_read on ib.sources for select to authenticated
  using (ib_private.can_read(collection_id) and revoked_at is null);
drop policy passages_read on ib.passages;
create policy passages_read on ib.passages for select to authenticated
  using (ib_private.can_read(collection_id)
         and exists (select 1 from ib.sources s where s.id = passages.source_id and s.revoked_at is null));

create policy restricted_read on ib.restricted_passages for select to authenticated
  using (ib_private.can_review_restricted(collection_id));
create policy restricted_insert on ib.restricted_passages for insert to authenticated
  with check (ib_private.can_edit(collection_id));

create policy idea_versions_read on ib.idea_versions for select to authenticated using (ib_private.can_read(collection_id));
create policy search_documents_read on ib.search_documents for select to authenticated using (ib_private.can_read(collection_id));
create policy audit_read on ib.audit_events for select to authenticated using (ib_private.can_read(collection_id));
create policy audit_insert on ib.audit_events for insert to authenticated
  with check (actor_id = auth.uid() and (collection_id is null or ib_private.can_read(collection_id)));
create policy idem_read on ib.idempotency_keys for select to authenticated using (ib_private.can_edit(collection_id));
create policy idem_insert on ib.idempotency_keys for insert to authenticated with check (ib_private.can_edit(collection_id));

-- ---------------------------------------------------------------- grants
grant usage on schema ib to authenticated;
grant usage on schema ib_private to authenticated;
grant execute on all functions in schema ib_private to authenticated;
grant select on ib.workspaces, ib.users, ib.clients, ib.collections, ib.memberships,
               ib.idea_versions, ib.search_documents to authenticated;
grant select, insert, update on ib.authors, ib.brief_versions, ib.sources, ib.source_versions, ib.passages,
               ib.ideas, ib.idea_evidence, ib.posts, ib.post_ideas, ib.coverage_windows to authenticated;
grant select, insert on ib.restricted_passages, ib.audit_events, ib.idempotency_keys to authenticated;
grant delete on ib.idea_evidence, ib.post_ideas to authenticated;
revoke all on schema ib from anon;
