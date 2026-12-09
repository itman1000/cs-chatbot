begin;

-- Leave enough of a short question's budget for another worker to take over.
create function cs_private.answer_lease_seconds(deadline timestamptz) returns integer
language sql stable set search_path='' as $$
  select greatest(2, least(15, floor(extract(epoch from deadline - statement_timestamp()) / 3)::integer));
$$;

-- The previous claim API remains valid for workers already deployed without heartbeats.
create function public.cs_claim_answer(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;
  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning lease_until into expires;
  return claim || jsonb_build_object('leaseUntil',expires);
end $$;

create function public.cs_renew_answer(job uuid, token uuid) returns timestamptz
language sql security definer set search_path='' as $$
  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job and status='working' and lease=token
      and lease_until>clock_timestamp() and answer_deadline>clock_timestamp()
    returning lease_until;
$$;

-- A delayed delivery checks again at lease expiry, even if the original consumer vanished.
create function public.cs_answer_wakeup(job uuid) returns jsonb
language plpgsql strict security definer set search_path='' as $$
declare t cs_private.turns; remaining interval;
begin
  perform cs_private.stop_timed_out_answers(job,null);
  select * into t from cs_private.turns where id=job and status in ('pending','working');
  if not found then return null; end if;
  remaining := t.lease_until - clock_timestamp();
  if remaining > interval '0 seconds' then
    return jsonb_build_object('ready',false,'delaySeconds',ceil(extract(epoch from remaining))::integer);
  end if;
  return jsonb_build_object('ready',true,'delaySeconds',cs_private.answer_lease_seconds(t.answer_deadline));
end $$;

-- A stale worker must not release the job or record an individual request timeout.
create or replace function cs_private.stop_timed_out_answers(target_job uuid,target_chat uuid,worker_lease uuid default null)
returns void language sql set search_path='' as $$
  update cs_private.turns set status='failed',failure_reason='answer_timeout',
    answer='回答に時間がかかったため、この質問の処理を中断しました。',lease=null,lease_until=null
  where status in ('pending','working')
    and (target_job is null or id=target_job) and (target_chat is null or conversation_id=target_chat)
    and (answer_deadline<=clock_timestamp() or (id=target_job and status='working'
      and lease=worker_lease and lease_until>clock_timestamp()));
$$;

create or replace function public.cs_retry(job uuid, token uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.stop_timed_out_answers(job,null);
  update cs_private.turns set status=case when attempts>=5 then 'failed' else 'pending' end,
    failure_reason='answer_processing_error',lease=null,lease_until=null
    where id=job and lease=token and status='working' and lease_until>clock_timestamp();
end $$;

revoke all on function cs_private.answer_lease_seconds(timestamptz) from public,anon,authenticated;
revoke all on function public.cs_claim_answer(uuid), public.cs_renew_answer(uuid,uuid),
  public.cs_answer_wakeup(uuid) from public,anon,authenticated;
grant execute on function public.cs_claim_answer(uuid), public.cs_renew_answer(uuid,uuid),
  public.cs_answer_wakeup(uuid) to service_role;

commit;
