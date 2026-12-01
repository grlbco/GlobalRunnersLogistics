-- Driver documents (Storage module): CDL front/back, medical card and custom documents.
-- Files live in a PRIVATE bucket; drivers upload through a personal link (/d/<code>) that the server checks,
-- staff see files only through short-lived signed URLs. Nothing in the bucket is readable or writable from the browser.

-- 1) Pipeline stage "Collecting documents"
alter table public.contacts drop constraint if exists contacts_stage_check;
alter table public.contacts add constraint contacts_stage_check check (stage in ('new','contacted','replied','interested','form_sent','chasing','to_call','applied','qualified','documents','sent_to_ken','hired','nurture','not_fit','not_interested','unsubscribed','bounced'));

-- 2) Document types: the three main ones (system) + custom ones the team adds
create table public.doc_types (
  key         text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  label       text not null check (char_length(label) between 1 and 80),
  hint        text check (char_length(hint) <= 200),
  is_system   boolean not null default false,
  default_on  boolean not null default false,   -- requested by default on a new link
  has_expiry  boolean not null default false,   -- team can record an expiry date
  sort        smallint not null default 100,
  archived_at timestamptz,
  created_at  timestamptz not null default now()
);
insert into public.doc_types (key, label, hint, is_system, default_on, has_expiry, sort) values
  ('cdl_front',    'CDL (front)',  'Front of your commercial driver''s license. All four corners in the photo.', true, true, true, 10),
  ('cdl_back',     'CDL (back)',   'Back of the same license.', true, true, false, 20),
  ('medical_card', 'Medical card', 'Your DOT medical examiner''s certificate (med card).', true, true, true, 30),
  ('other',        'Other document', 'Anything else the team asked for.', true, false, false, 900);

-- 3) Upload links (one active per driver; a new link replaces the old one)
create table public.doc_requests (
  token        text primary key default encode(extensions.gen_random_bytes(16), 'hex'),
  code         text not null unique check (code ~ '^[A-Za-z0-9]{10}$'),
  contact_id   uuid not null references public.contacts (id) on delete cascade,
  types        text[] not null default '{cdl_front,cdl_back,medical_card}',   -- doc_types keys asked for
  custom       jsonb not null default '[]'::jsonb,                             -- [{key, label}] asked only from this driver
  created_by   uuid references public.profiles (id) on delete set null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default now() + interval '30 days',
  sent_at      timestamptz,
  opened_at    timestamptz,
  completed_at timestamptz,
  revoked_at   timestamptz,
  reminders    smallint not null default 0,
  starts       integer not null default 0     -- uploads started through this link (abuse cap)
);
create index doc_requests_contact_idx on public.doc_requests (contact_id, created_at desc);
create index doc_requests_open_idx on public.doc_requests (created_at) where completed_at is null and revoked_at is null;

-- 4) The files
create table public.documents (
  id            uuid primary key default gen_random_uuid(),
  contact_id    uuid not null references public.contacts (id) on delete cascade,
  request_token text references public.doc_requests (token) on delete set null,
  type_key      text not null check (char_length(type_key) between 1 and 60),
  label         text not null check (char_length(label) between 1 and 80),
  storage_path  text not null unique,
  file_name     text not null check (char_length(file_name) between 1 and 200),
  mime_type     text not null,
  size_bytes    bigint not null check (size_bytes > 0),
  uploaded_by   text not null check (uploaded_by in ('driver','staff')),
  uploader_id   uuid references public.profiles (id) on delete set null,
  status        text not null default 'received' check (status in ('received','approved','rejected')),
  reject_reason text check (char_length(reject_reason) <= 300),
  reviewed_by   uuid references public.profiles (id) on delete set null,
  reviewed_at   timestamptz,
  expires_on    date,
  created_at    timestamptz not null default now()
);
create index documents_contact_idx on public.documents (contact_id, created_at desc);
create index documents_request_idx on public.documents (request_token);
create index documents_recent_idx on public.documents (created_at desc);
create index documents_uploader_idx on public.documents (uploader_id);
create index documents_reviewer_idx on public.documents (reviewed_by);
create index doc_requests_creator_idx on public.doc_requests (created_by);

-- 5) Permissions: documents.view / documents.manage (admins have '*')
update public.crm_roles set permissions = array(select distinct unnest(permissions || array['documents.view','documents.manage'])) where key = 'recruiter';
update public.crm_roles set permissions = array(select distinct unnest(permissions || array['documents.view'])) where key = 'viewer';

-- 6) RLS: staff with the permission; drivers never touch these tables directly (the server checks their link)
alter table public.doc_types enable row level security;
alter table public.doc_requests enable row level security;
alter table public.documents enable row level security;
create policy "doc_types: staff read" on public.doc_types for select to authenticated using ((select private.is_staff()));
create policy "doc_types: managers write" on public.doc_types for all to authenticated
  using ((select private.has_perm('documents.manage'))) with check ((select private.has_perm('documents.manage')));
create policy "doc_requests: viewers read" on public.doc_requests for select to authenticated using ((select private.has_perm('documents.view')));
create policy "doc_requests: managers write" on public.doc_requests for all to authenticated
  using ((select private.has_perm('documents.manage'))) with check ((select private.has_perm('documents.manage')));
create policy "documents: viewers read" on public.documents for select to authenticated using ((select private.has_perm('documents.view')));
create policy "documents: managers write" on public.documents for all to authenticated
  using ((select private.has_perm('documents.manage'))) with check ((select private.has_perm('documents.manage')));
grant select, insert, update, delete on public.doc_types, public.doc_requests, public.documents to authenticated;
revoke all on public.doc_types, public.doc_requests, public.documents from anon;

-- 7) Private bucket. 50 MB per file; the app checks types (photos, PDF, Word, HEIC…) before it signs an upload.
--    No storage.objects policies: only the server (secret key) and signed URLs can read or write.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('driver-docs', 'driver-docs', false, 52428800, null)
on conflict (id) do update set public = false, file_size_limit = 52428800, allowed_mime_types = null;

-- 8) Counts an upload start on a link; false once the cap is reached (server only)
create or replace function public.doc_request_start(p_token text, p_cap integer) returns boolean
language sql volatile security definer set search_path = '' as $$
  with u as (update public.doc_requests set starts = starts + 1 where token = p_token and starts < p_cap returning 1)
  select exists (select 1 from u);
$$;
revoke execute on function public.doc_request_start(text, integer) from public, anon, authenticated;
grant execute on function public.doc_request_start(text, integer) to service_role;

-- 9) Live updates on the profile and the Storage page
alter publication supabase_realtime add table public.documents;

-- 10) Reports count "Collecting documents" (and "To call") as stages a driver reached
do $$
declare d text;
begin
  d := pg_get_functiondef('public.crm_report(timestamptz)'::regprocedure);
  d := replace(d, '''qualified'',''sent_to_ken''', '''qualified'',''documents'',''sent_to_ken''');
  if position('''to_call''' in d) = 0 then
    d := replace(d, '''chasing'',''applied''', '''chasing'',''to_call'',''applied''');
  end if;
  execute d;
end $$;
