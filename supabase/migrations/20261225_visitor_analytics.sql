-- Visitor analytics + carts left behind (first-party, stored in your own Supabase).
--
-- site_sessions: one row per visit (a visit ends after 30 minutes of no activity).
--   Pages seen, how far they scrolled, what was in the cart, whether they reached
--   checkout, and — only if the visitor typed it at checkout — name / mobile / email.
-- page_views: one row per page opened, with how far down that page they scrolled.
--
-- The website writes these through its own server (/api/track, using the secret key),
-- so the public key can neither read nor write them. Only admins can read them.
--
-- Run once in Supabase → SQL Editor → New query → paste → Run.

create table if not exists public.site_sessions (
  id               text primary key,
  visitor_id       text not null,
  first_seen       timestamptz not null default now(),
  last_seen        timestamptz not null default now(),
  landing_page     text,
  last_path        text,
  referrer         text,
  utm_source       text,
  utm_medium       text,
  utm_campaign     text,
  device           text,
  pages_viewed     integer not null default 0,
  max_scroll       integer not null default 0,
  cart_items       jsonb,
  cart_count       integer not null default 0,
  cart_value       numeric(10, 2) not null default 0,
  reached_checkout boolean not null default false,
  contact_name     text,
  contact_mobile   text,
  contact_email    text,
  ordered          boolean not null default false
);

create index if not exists site_sessions_first_seen_idx on public.site_sessions (first_seen desc);
create index if not exists site_sessions_last_seen_idx on public.site_sessions (last_seen desc);
create index if not exists site_sessions_visitor_idx on public.site_sessions (visitor_id);

create table if not exists public.page_views (
  id          text primary key,
  session_id  text not null references public.site_sessions (id) on delete cascade,
  visitor_id  text not null,
  path        text not null,
  max_scroll  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists page_views_created_idx on public.page_views (created_at desc);
create index if not exists page_views_session_idx on public.page_views (session_id);

alter table public.site_sessions enable row level security;
alter table public.page_views enable row level security;

-- Admins (rows in admin_users) can read; nobody else can read or write with the public key.
drop policy if exists "Admins read site_sessions" on public.site_sessions;
create policy "Admins read site_sessions" on public.site_sessions
  for select to authenticated
  using (exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

drop policy if exists "Admins read page_views" on public.page_views;
create policy "Admins read page_views" on public.page_views
  for select to authenticated
  using (exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

-- Newer Supabase projects don't expose new tables automatically: grant access explicitly.
-- (Only admins can actually read rows, because of the policies above.)
grant select on public.site_sessions, public.page_views to authenticated;
grant select, insert, update, delete on public.site_sessions, public.page_views to service_role;

-- Optional clean-up: keep 180 days of history. Run this line by hand whenever you like:
--   delete from public.site_sessions where last_seen < now() - interval '180 days';

notify pgrst, 'reload schema';
