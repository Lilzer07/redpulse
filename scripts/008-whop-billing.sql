-- Whop billing: links each RedMatch subscription row to its Whop membership,
-- and records processed webhook ids so a redelivered event is applied once.

alter table public.subscriptions
  add column if not exists whop_membership_id text,
  add column if not exists whop_user_id text;

create unique index if not exists subscriptions_whop_membership_id_key
  on public.subscriptions (whop_membership_id)
  where whop_membership_id is not null;

create table if not exists public.whop_webhook_events (
  id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);

alter table public.whop_webhook_events enable row level security;
