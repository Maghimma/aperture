-- Aperture — Supabase schema
-- Run this once in the Supabase SQL editor (Dashboard → SQL Editor → New query).
-- Safe to re-run: everything is idempotent.

-- ─────────────────────────────────────────────────────────────
-- profiles: one row per signed-in shooter
-- ─────────────────────────────────────────────────────────────
create table if not exists public.profiles (
  id              uuid primary key references auth.users(id) on delete cascade,
  name            text default '',
  club            text default '',
  default_weapon  text default '',
  default_type    text default '',
  remind_days     text[] default array['SA','SU'],
  remind_time     time   default '19:00',
  push_enabled    boolean default false,
  time_zone       text default 'Asia/Kolkata',
  updated_at      timestamptz not null default now()
);

-- ─────────────────────────────────────────────────────────────
-- cards: one target card. `id` is the client-generated id so a card
-- keeps its identity across devices. Deletes are tombstones, so a
-- delete on one device propagates instead of the row reappearing.
-- ─────────────────────────────────────────────────────────────
create table if not exists public.cards (
  id           text primary key,
  user_id      uuid not null references auth.users(id) on delete cascade,
  date         date not null,
  weapon       text not null,
  sight        text default '',
  card_type    text default '',
  discipline   text default '',
  shots        integer,
  score        numeric,
  max_score    numeric,
  notes        text default '',
  thumb        text,               -- small data URI, cheap enough to inline
  has_photo    boolean default false,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz
);
create index if not exists cards_user_updated_idx on public.cards (user_id, updated_at desc);
create index if not exists cards_user_date_idx    on public.cards (user_id, date desc);

-- ─────────────────────────────────────────────────────────────
-- range_days: attendance and session hours, keyed by the day itself
-- ─────────────────────────────────────────────────────────────
create table if not exists public.range_days (
  user_id     uuid not null references auth.users(id) on delete cascade,
  date        date not null,
  went        boolean,
  hours       numeric,
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, date)
);
create index if not exists range_days_user_updated_idx on public.range_days (user_id, updated_at desc);

-- ─────────────────────────────────────────────────────────────
-- push_subscriptions: one row per installed home-screen app
-- ─────────────────────────────────────────────────────────────
create table if not exists public.push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  user_agent  text default '',
  created_at  timestamptz not null default now(),
  last_sent   timestamptz,
  fail_count  integer not null default 0
);
create index if not exists push_user_idx on public.push_subscriptions (user_id);

-- ─────────────────────────────────────────────────────────────
-- Row level security: you only ever see your own rows
-- ─────────────────────────────────────────────────────────────
alter table public.profiles           enable row level security;
alter table public.cards              enable row level security;
alter table public.range_days         enable row level security;
alter table public.push_subscriptions enable row level security;

do $$
declare t text;
begin
  foreach t in array array['profiles','cards','range_days','push_subscriptions'] loop
    execute format('drop policy if exists %I on public.%I', t || '_own', t);
  end loop;
end $$;

create policy profiles_own on public.profiles
  for all using (auth.uid() = id) with check (auth.uid() = id);
create policy cards_own on public.cards
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy range_days_own on public.range_days
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy push_subscriptions_own on public.push_subscriptions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ─────────────────────────────────────────────────────────────
-- updated_at is maintained server-side so two devices can be
-- compared honestly, whatever their clocks say
-- ─────────────────────────────────────────────────────────────
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists cards_touch on public.cards;
create trigger cards_touch before insert or update on public.cards
  for each row execute function public.touch_updated_at();

drop trigger if exists range_days_touch on public.range_days;
create trigger range_days_touch before insert or update on public.range_days
  for each row execute function public.touch_updated_at();

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before insert or update on public.profiles
  for each row execute function public.touch_updated_at();

-- give every new account a profile row
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id) values (new.id) on conflict do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ─────────────────────────────────────────────────────────────
-- Storage: full-size card photos, private, one folder per user
-- ─────────────────────────────────────────────────────────────
insert into storage.buckets (id, name, public)
values ('card-photos', 'card-photos', false)
on conflict (id) do nothing;

drop policy if exists "card photos are private to their owner" on storage.objects;
create policy "card photos are private to their owner" on storage.objects
  for all to authenticated
  using  (bucket_id = 'card-photos' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'card-photos' and (storage.foldername(name))[1] = auth.uid()::text);
