-- =================================================================
-- REBEL & CLOVER — MEMBER HQ  (run once in Supabase → SQL Editor)
-- One row per member, created automatically when someone signs up.
-- Orders and points are NOT stored here — they come from Stripe.
-- =================================================================

create table if not exists public.members (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  drop_emails boolean not null default false,  -- opted in to drop / early-access emails
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.members enable row level security;

-- members can read and change only their own row
drop policy if exists "members read own"   on public.members;
drop policy if exists "members update own" on public.members;
create policy "members read own"   on public.members for select using (auth.uid() = id);
create policy "members update own" on public.members for update using (auth.uid() = id) with check (auth.uid() = id);

-- only drop_emails can be changed from the site
revoke update on public.members from anon, authenticated;
grant  select on public.members to authenticated;
grant  update (drop_emails, updated_at) on public.members to authenticated;

-- create the member row on sign-up
create or replace function public.handle_new_member()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.members (id, email) values (new.id, lower(new.email))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created_member on auth.users;
create trigger on_auth_user_created_member
  after insert on auth.users
  for each row execute function public.handle_new_member();

-- Brian's mailing list for drop emails:
--   select email from public.members where drop_emails order by created_at;
