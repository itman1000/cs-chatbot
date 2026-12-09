begin;

-- A provider rejected the request permanently. Only the current lease holder
-- may finish the job, including when duplicate queue deliveries overlap.
create function public.cs_fail_answer(job uuid, token uuid, reason text) returns void
language sql security definer set search_path = '' as $$
  update cs_private.turns
    set status='failed', failure_reason=reason, lease=null, lease_until=null
    where id=job and status='working' and lease=token and lease_until>now();
$$;
revoke all on function public.cs_fail_answer(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.cs_fail_answer(uuid, uuid, text) to service_role;

commit;
