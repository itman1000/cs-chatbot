begin;

-- Use the main question for grammar checks. A trailing platform or version
-- in parentheses is still part of the original question stored on the turn.
create or replace function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $$
  with input as (
    select regexp_replace(question, '([[:space:]。！？!?…]*[(（][^()（）]*[)）])+[[:space:]。！？!?…]*$', '') as main
  )
  select case
    when setting<>'auto' then setting
    when main ~* '^\s*(how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please)\s'
      or main ~* '^\s*(i|we)\s+(cannot|can[''’]t|could not|couldn[''’]t|need|want|would like|do not|don[''’]t|have|am|are|tried)\s' then 'en'
    when main ~ '[ぁ-ゖ][[:space:]。！？!?…]*$'
      or main ~ '(って|[のをはがにへでと])[ァ-ヺ一-龯々ー]+[[:space:]。！？!?…]*$' then 'ja'
    when question ~ '[ぁ-ゖァ-ヺ一-龯々]' and
      length(regexp_replace(question,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(question,'[^A-Za-z]','','g')) then 'ja'
    when question ~ '[A-Za-z]' then 'en'
    when display='en' then 'en'
    else 'ja'
  end
  from input;
$$;

commit;
