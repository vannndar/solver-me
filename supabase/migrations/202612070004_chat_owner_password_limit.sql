begin;

create table chat_private.owner_login_attempts (
  singleton boolean primary key default true check (singleton),
  period timestamptz not null,
  attempts integer not null check (attempts between 1 and 5)
);
alter table chat_private.owner_login_attempts enable row level security;

create function public.chat_owner_login_allowed() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  insert into chat_private.owner_login_attempts as current_attempt (singleton,period,attempts)
  values (true,date_trunc('hour', statement_timestamp()),1)
  on conflict (singleton) do update
    set period = excluded.period,
        attempts = case when current_attempt.period = excluded.period then current_attempt.attempts + 1 else 1 end
    where current_attempt.period <> excluded.period or current_attempt.attempts < 5;
  return found;
end;
$$;

revoke all on function public.chat_owner_login_allowed() from public, anon, authenticated;
grant execute on function public.chat_owner_login_allowed() to service_role;
notify pgrst, 'reload schema';
commit;
