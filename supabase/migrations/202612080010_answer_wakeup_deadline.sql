-- Supply the DB deadline before the worker starts fetching the full answer material.
create or replace function public.cs_answer_wakeup(job uuid) returns jsonb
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
  return jsonb_build_object('ready',true,'answerDeadline',t.answer_deadline,'delaySeconds',cs_private.answer_lease_seconds(t.answer_deadline));
end $$;
