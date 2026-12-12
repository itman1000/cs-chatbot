begin;

-- Prefer the grammar of a question over the length of product names or quoted labels.
create or replace function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $$
  select case
    when setting<>'auto' then setting
    when question ~* '^\s*(how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please)\s' then 'en'
    when question ~ '[ぁ-ゖ][[:space:]。！？!?…]*$'
      or question ~ '[のをはがにへでと][ァ-ヺ一-龯々ー]+[[:space:]。！？!?…]*$' then 'ja'
    when question ~ '[ぁ-ゖァ-ヺ一-龯々]' and
      length(regexp_replace(question,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(question,'[^A-Za-z]','','g')) then 'ja'
    when question ~ '[A-Za-z]' then 'en'
    when display='en' then 'en'
    else 'ja'
  end;
$$;

create or replace function public.cs_claim_answer(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; report_turns jsonb; provider text; language text; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;

  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning answer_provider,answer_language,lease_until into strict provider,language,expires;

  -- The worker projects these turns into active reports before calling the model.
  -- A prior answer is needed only for a short confirmation of an instruction.
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'question',t.question,'answer',case when t.answer like '%ください%' or t.answer ~* '^\s*(please|try)\s' then t.answer end,
    'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps'
  )) order by t.position),'[]') into report_turns
  from cs_private.turns current_turn join cs_private.turns t
    on t.conversation_id=current_turn.conversation_id and t.position<current_turn.position
  where current_turn.id=job;
  return claim || jsonb_strip_nulls(jsonb_build_object('answerProvider',provider,'answerLanguage',language,'leaseUntil',expires,'reportTurns',report_turns));
end $$;

commit;
