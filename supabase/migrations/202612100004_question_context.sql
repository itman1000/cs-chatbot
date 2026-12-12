begin;

-- Decide from the request itself. Do not change the stored question or the
-- language previously selected for a pending or completed turn.
create or replace function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $$
  with input as (
    select regexp_replace(question, '([[:space:]。！？!?…]*[(（][^()（）]*[)）])+[[:space:]。！？!?…]*$', '') as main
  ), request as (
    select regexp_replace(main, '[。！？.!?[:space:]]+(error([[:space:]]+code)?|code|エラー(コード)?)[:：#[:space:]]+[a-z0-9._-]+[。.![:space:]]*$', '', 'i') as phrase
    from input
  )
  select case
    when setting<>'auto' then setting
    -- A quoted error can precede the actual question.
    when phrase ~* '(^|[。！？.!?\r\n])\s*(how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please)\s' then 'en'
    when phrase ~* '^\s*(i|we)([''’](m|re|ve|d|ll)|\s+[a-z]+([''’]t)?)\s'
      or phrase ~* '^\s*(my|our|the|this|that)\s+([a-z0-9_-]+\s+){1,5}(shows?|says?|displays?|reads?|returns?|reports?|is|has)\s' then 'en'
    when phrase ~ '[ぁ-ゖ][[:space:]。！？!?…]*$'
      or phrase ~ '(って|[のをはがにへでと])[ァ-ヺ一-龯々ー]+[[:space:]。！？!?…]*$'
      or phrase ~ '(^|[[:space:]])[一-龯々]{2,}[[:space:]。！？!?…]*$' then 'ja'
    when phrase ~ '[ぁ-ゖァ-ヺ一-龯々]' and
      length(regexp_replace(phrase,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(phrase,'[^A-Za-z]','','g')) then 'ja'
    when question ~ '[A-Za-z]' then 'en'
    when question ~ '[ぁ-ゖァ-ヺ一-龯々]' then 'ja'
    when display='en' then 'en'
    else 'ja'
  end
  from request;
$$;

commit;
