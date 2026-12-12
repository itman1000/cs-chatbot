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
    select part, position, regexp_replace(part,'[。！？.!?…[:space:]]+$','') as phrase
    from unquoted cross join lateral regexp_split_to_table(
      regexp_replace(text, '([。！？!?]+|\.(?=[[:space:]]|$))', '\1' || E'\n', 'g'), '[\r\n]+')
      with ordinality as parts(part,position)
  ), candidates as (
    select position, part, phrase, case
      when phrase ~ '(と|って)[[:space:]]*(表示|出[るたてま]|書かれ|いう(エラー|メッセージ))' then 'ja'
      when phrase ~* '^\s*(how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please|unable\s+to)\s' then 'en'
      when phrase ~* '^\s*(i|we)([''’](m|re|ve|d|ll)|\s+[a-z]+([''’]t)?)\s'
        or phrase ~* '^\s*(my|our|the|this|that)\s+([a-z0-9_-]+\s+){1,5}(shows?|says?|displays?|reads?|returns?|reports?|is|has)\s' then 'en'
      when phrase ~ '[ぁ-ゖ]$' or phrase ~ '(って|[のをはがにへでと])[ァ-ヺ一-龯々ー]+$'
        or phrase ~ '(^|[[:space:]])[ぁ-ゖァ-ヺ一-龯々ー]{2,}$' then 'ja'
    end as language
    from clauses
  ), ranked as (
    -- Explicit questions and requests take precedence over pasted UI text.
    select position, language, case
      when language='ja' then
        phrase ~ '(ですか|ますか|でしょうか|お願いします|(?:教えて|説明して|案内して|示して|調べて|翻訳して|比較して|助けて)(?:ください)?)$'
        or part ~ '[?？][!！?？[:space:]]*$'
      when language='en' then
        phrase ~* '^\s*(how|what|when|where|why|which|who|unable\s+to)\s'
        or phrase ~* '^\s*(please\s+)?(help|explain|describe|compare|show\s+me|tell\s+me|let\s+me\s+know)\s'
        or phrase ~* '^\s*(i|we)\s+(need help|would like to know)\M'
        or phrase ~* '^\s*(can|could|would|does|do|is|are|should)\s+(i|we|you|it|there)\M'
        or (part ~ '[?？][!！?？[:space:]]*$' and phrase ~* '^\s*(can|could|would|does|do|is|are|should)\s')
      else false
    end as explicit_request
    from candidates where language is not null
  )
  select case
    when setting<>'auto' then setting
    else coalesce(
      (select language from ranked order by explicit_request desc, position desc limit 1),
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
