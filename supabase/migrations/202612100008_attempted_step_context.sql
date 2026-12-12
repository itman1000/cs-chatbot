begin;

create or replace function public.cs_claim_answer(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; report_turns jsonb; provider text; language text; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;

  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning answer_provider,answer_language,lease_until into strict provider,language,expires;

  -- Keep the reply that preceded a possible short report. The worker uses
  -- the same instruction parser as the form, regardless of how the reply begins.
  with history as (
    select t.position,t.question,t.answer,t.model_route,lead(t.question) over(order by t.position) as next_question
    from cs_private.turns current_turn join cs_private.turns t
      on t.conversation_id=current_turn.conversation_id and t.position<current_turn.position
    where current_turn.id=job
  )
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'question',question,'answer',case when next_question ~* '\m(tried|did|completed)\M|試しました|やってみました|実行しました' then answer end,
    'attemptedSteps',model_route->'attemptedSteps','correctedSteps',model_route->'correctedSteps'
  )) order by position),'[]') into report_turns
  from history;

  return claim || jsonb_strip_nulls(jsonb_build_object('answerProvider',provider,'answerLanguage',language,'leaseUntil',expires,'reportTurns',report_turns));
end $$;

commit;
