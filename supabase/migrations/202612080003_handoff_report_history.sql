begin;

alter function public.cs_claim_answer(uuid,jsonb) set schema cs_private;
revoke all on function cs_private.cs_claim_answer(uuid,jsonb) from public,anon,authenticated,service_role;

create function public.cs_claim_answer(job uuid,legacy_default jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; report_turns jsonb;
begin
  claim := cs_private.cs_claim_answer(job,legacy_default);
  if claim is null then return null; end if;

  -- The worker projects these turns into active reports before calling the model.
  -- A prior answer is needed only for a short confirmation of an instruction.
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'question',t.question,'answer',case when t.answer like '%ください%' then t.answer end,
    'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps'
  )) order by t.position),'[]') into report_turns
  from cs_private.turns current_turn join cs_private.turns t
    on t.conversation_id=current_turn.conversation_id and t.position<current_turn.position
  where current_turn.id=job;
  return claim || jsonb_build_object('reportTurns',report_turns);
end $$;

revoke all on function public.cs_claim_answer(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.cs_claim_answer(uuid,jsonb) to service_role;

commit;
