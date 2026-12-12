begin;

create or replace function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $$
  with main as (
    select regexp_replace(question, '([[:space:]。！？!?…]*[(（][^()（）]*[)）])+[[:space:]。！？!?…]*$', '') as text
  ), request as (
    select regexp_replace(text,
      '([。！？.!?[:space:]]+(error([[:space:]]+code)?|code)|エラー(コード)?)[:：#[:space:]]+[a-z0-9._-]+[。.![:space:]]*$', '', 'i') as text
    from main
  ), unquoted as (
    select regexp_replace(text, '「[^」]*」|『[^』]*』|"[^"]*"|“[^”]*”', ' ', 'g') as text
    from request
  ), clauses as (
    select part, position
    from unquoted cross join lateral regexp_split_to_table(text, '[。！？!?\r\n]+|\.(?=[[:space:]]|$)')
      with ordinality as parts(part,position)
  ), candidates as (
    select position, case
      -- Unquoted error messages may themselves begin with an English command.
      when part ~ '(と|って)[[:space:]]*(表示|出[るたてま]|書かれ|いう(エラー|メッセージ))' then 'ja'
      when part ~* '^\s*(how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please|unable\s+to)\s' then 'en'
      when part ~* '^\s*(i|we)([''’](m|re|ve|d|ll)|\s+[a-z]+([''’]t)?)\s'
        or part ~* '^\s*(my|our|the|this|that)\s+([a-z0-9_-]+\s+){1,5}(shows?|says?|displays?|reads?|returns?|reports?|is|has)\s' then 'en'
      when part ~ '[ぁ-ゖ][[:space:]…]*$'
        or part ~ '(って|[のをはがにへでと])[ァ-ヺ一-龯々ー]+[[:space:]…]*$'
        or part ~ '(^|[[:space:]])[ぁ-ゖァ-ヺ一-龯々ー]{2,}[[:space:]…]*$' then 'ja'
    end as language
    from clauses
  )
  select case
    when setting<>'auto' then setting
    else coalesce(
      (select language from candidates where language is not null order by position desc limit 1),
      case
        when text ~ '[ぁ-ゖァ-ヺ一-龯々]' and
          length(regexp_replace(text,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(text,'[^A-Za-z]','','g')) then 'ja'
        when question ~ '[A-Za-z]' then 'en'
        when question ~ '[ぁ-ゖァ-ヺ一-龯々]' then 'ja'
        when display='en' then 'en'
        else 'ja'
      end
    )
  end
  from unquoted;
$$;

commit;
