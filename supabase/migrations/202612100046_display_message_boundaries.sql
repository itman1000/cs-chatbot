begin;

create or replace function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $language$
  with patterns as (
    select $code$(?:[。！？.!?[:space:]]+(?:error(?:[[:space:]]+code)?|code)|エラー(?:コード)?)[:：#[:space:]]+[a-z0-9._-]+$code$ as plain,
      $annotation$[。.![:space:]]*[\[［][[:blank:]]*(?:(?:error(?:[[:space:]]+code)?|code|エラー(?:コード)?)[:：#[:space:]]+[a-z0-9._-]+(?:[[:blank:]]*(?:\([^()\r\n]*\)|[-–—:：][[:blank:]]+[^\]］\r\n]*))?|screenshot(?:[[:blank:]]+attached)?|スクリーンショット(?:添付)?|画面キャプチャ)[[:blank:]]*[\]］]$annotation$ as bracketed
  ), diagnostics as (
    -- User reports can end in several bare codes and bracketed annotations in either order.
    select '(?:' || plain || '|' || bracketed || ')+[。.![:space:]]*$' as error_suffix
    from patterns
  ), unquoted as (
    -- A quote occupies a position even after its contents are removed.
    -- Preserve that distinction for labels such as "The screen says:".
    select regexp_replace(regexp_replace(question,error_suffix,'','i'),
      $quotes$「[^」]*」|『[^』]*』|"[^"]*"|“[^”]*”|(?<![[:alnum:]_])(?:'(?:[^'\r\n]|(?<=[[:alnum:]])'(?=[[:alnum:]]))*'|‘(?:[^’\r\n]|(?<=[[:alnum:]])’(?=[[:alnum:]]))*’)(?![[:alnum:]_])$quotes$, chr(65532), 'g') as text
    from diagnostics
  ), request_text as (
    -- Remove a separate closing courtesy before both request ranking and the
    -- character-count fallback for short search phrases.
    select regexp_replace(text,
      $closing$([。！？.!?…\r\n])[[:space:]、,]*(?:どうぞ|何卒)?[[:space:]、,]*(?:よろしく|宜しく)[[:space:]]*お願い(?:いた|致)?します[。！？.!?…[:space:]]*$$closing$,
      '\1') as text
    from unquoted
  ), reverse_context as (
    select text,reverse(regexp_replace(text,'[[:space:]。！？.!?…]*$','')) as tail
    from request_text
  ), parentheses as (
    -- Walk the bracket tokens from the end, counting nested groups in either width.
    select token[1] as gap,token[2] as marker,n,
      sum(length(token[1])+1) over suffix as consumed,
      sum(case when token[2] ~ '[)）]' then 1 else -1 end) over suffix as depth
    from reverse_context
    cross join lateral regexp_matches(
      case when tail ~ '^[)）]' then tail else '' end,'([^()（）]*)([()（）])','g'
    ) with ordinality as tokens(token,n)
    window suffix as (order by n rows unbounded preceding)
  ), trailing_groups as (
    select consumed,depth,
      bool_or(depth<0 or (depth=1 and marker ~ '[)）]' and gap ~ '[^[:space:]]'))
        over (order by n rows unbounded preceding) as past_suffix
    from parentheses
  ), context as (
    select text,coalesce(regexp_replace(left(text,length(tail)-(
      select max(consumed)::int from trailing_groups where depth=0 and not past_suffix
    )),'[[:space:]]+$',''),text) as outside
    from reverse_context
  ), input_parts as (
    select outside as text,false as supplemental from context
    union all
    select regexp_replace(substr(text,length(outside)+1),'[()（）]+',E'\n','g'),true
    from context where text<>outside
  ), lines as (
    select line, line_no, supplemental,
      line_no - row_number() over(partition by supplemental order by line_no) as paragraph,
      lead(line) over(partition by supplemental order by line_no) ~ '[^[:space:]]' as has_next_line
    from input_parts cross join diagnostics cross join lateral regexp_split_to_table(regexp_replace(text,error_suffix,'','i'),
      '\r?\n') with ordinality as input_lines(line,line_no)
    where line ~ '[^[:space:]]'
  ), clauses as (
    select part, line_no, clause_no, has_next_line, supplemental, paragraph,
      regexp_replace(regexp_replace(replace(part,chr(65532),' '),'[。！？.!?…–—:：)）[:space:]-]+$',''),
        '^[[:blank:]]*(?:(?:hi|hello|hey|thanks|thank you|good (?:morning|afternoon|evening))[[:blank:]]*,[[:blank:]]*)+', '', 'i') as phrase
    from lines cross join lateral regexp_split_to_table(
      regexp_replace(line, '([。！？!?]+|\.(?=[[:space:]]|$)|[[:blank:]]+[–—-][[:blank:]]+)', '\1' || E'\n', 'g'), '\n+')
      with ordinality as parts(part,clause_no)
  ), labelled as (
    select *, regexp_match(part,
      $display$^\s*(?:(?!(?:how|what|when|where|why|which|who|can|could|would|does|do|is|are|should|please|explain|describe|show)\M)(?:(?:the|my|this)\s+)?(?:[a-z0-9_-]+\s+){0,3}(?:screen|dialog|button|label|message|error|warning|prompt)(?:\s+(?:shows|says|reads|displays)\M\s*[:：]?|\s*[:：])|(?:画面(?:表示|の表示|のメッセージ)?|表示(?:内容|メッセージ)|エラー(?:メッセージ)?|メッセージ|ダイアログ|警告)\s*[:：])\s*(.*)$$display$, 'i') as displayed
    from clauses
  ), message_start as (
    -- An empty label introduces the first nonempty line, even across blank lines.
    select *, lag(displayed[1] = '', 1, false) over (partition by supplemental order by line_no, clause_no) is true as follows_label,
      -- Only a complete quoted message closes the block. Quoted control
      -- names embedded in a longer instruction belong to that instruction.
      coalesce(displayed[1],part) ~ ('^\s*' || chr(65532) || '[。！？.!?[:space:]]*$') as quoted_message
    from labelled
    where part ~ '[^[:space:]]'
  ), blocks as (
    select *, count(*) filter (where quoted_message)
      over (partition by supplemental, paragraph order by line_no, clause_no) as quote_no
    from message_start
  ), message_context as (
    select *, bool_or((displayed is not null or follows_label) and not quoted_message)
      over (partition by supplemental, paragraph, quote_no order by line_no, clause_no) as in_message
    from blocks
  ), signals as (
    select *, (
      phrase ~* '^\s*(how|what|when|where|why|which|who|unable\s+to)\s'
      or phrase ~* '^\s*(please\s+)?(help|explain|describe|compare|show\s+(?:me|(?:instructions|steps|directions)(?:\s+(?:for|to))?)|tell\s+me|let\s+me\s+know)(?:\s|$)'
      or phrase ~* '^\s*(please\s+)?(?:provide|give|send)\s+(?:me\s+)?(?:instructions|steps|directions|guidance|help)\M'
      or phrase ~* '^\s*(?:please\s+)?(?:answer|reply|respond|explain)(?:\s+to\s+me)?\s+in\s+english\M'
      or phrase ~* '^\s*(i|we)\s+(need help|would like to know)\M'
      or phrase ~* '^\s*(can|could|would|does|do|is|are|should)\s+(i|we|you|it|there)\M'
      or (part ~ '[?？][!！?？[:space:]]*$' and phrase ~* '^\s*(can|could|would|does|do|is|are|should)\s')
    ) and not (
      displayed is not null or follows_label or
      -- Questions addressed to the person reading a dialog are part of
      -- the display. A request for help or information can follow immediately.
      (in_message and (
        phrase ~* '^\s*(?:unable\s+to\M|what\s+happened$|(?:is|are)\s+(?:this|that|these|the\s+above)\M.*\m(?:correct|accurate|right|up\s+to\s+date)$)' or (
        phrase ~* '\m(you|your)\M' and phrase !~* '\m(i|me|my|our)\M'
        and phrase !~* '^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:answer|reply|respond|explain|describe|help|compare|provide|show|tell|give|send)\M'
      )))
    ) as english_request, (
      phrase ~ '(ですか|ますか|でしょうか|たい(?:です)?|お願い(?:いた|致)?します|(?:教えて|説明して|案内して|示して|調べて|翻訳して|比較して|助けて)(?:ください)?)$'
      or (part ~ '[?？][!！?？[:space:]]*$' and phrase ~ '[ぁ-ゖァ-ヺ一-龯々]')
    ) and (
      (displayed is null and phrase ~ '日本語で') or not (
        displayed is not null or follows_label or
        (in_message and phrase ~ 'お願い(?:いた|致)?します$'
          and phrase !~ '(回答|返信|説明|案内|翻訳|解決方法)') or
        (in_message and phrase ~ '(?:ても|でも|で)(?:よろしい|よい|いい)(?:ですか|でしょうか)$' and phrase !~ '(?:私|どう|何|どの|どこ)') or
        (in_message and phrase ~ '(ですか|ますか|でしょうか)$'
          and phrase !~ '(どう|どこ|どの|何|なぜ|いつ|どれ|方法|教えて|必要|べき|よい|いい|可能|できます|使えます|られます|でしょうか)')
      )
    ) as japanese_request
    from message_context
  ), candidates as (
    select *, case
      when phrase ~ '(と|って)[[:space:]]*(表示|出[るたてま]|書かれ|いう(エラー|メッセージ))' then 'ja'
      when english_request then 'en'
      when phrase ~* '^\s*(can|could|would|does|do|is|are|should|please)\s'
        or phrase ~* '^\s*(i|we)([''’](m|re|ve|d|ll)|\s+[a-z]+([''’]t)?)\s'
        or phrase ~* '^\s*(my|our|the|this|that)\s+([a-z0-9_-]+\s+){1,5}(shows?|says?|displays?|reads?|returns?|reports?|is|has)\s' then 'en'
      when japanese_request or phrase ~ '[ぁ-ゖ]$' or phrase ~ '(って|[のをはがにへでと])[ァ-ヺ一-龯々ー]+$'
        or phrase ~ '(^|[[:space:]])[ぁ-ゖァ-ヺ一-龯々ー]{2,}$' then 'ja'
    end as language
    from signals
    -- Do not let a standalone closing courtesy outrank the actual request.
    where phrase !~ '^[[:space:]、,]*(?:どうぞ|何卒)?[[:space:]、,]*(?:よろしく|宜しく)[[:space:]]*お願い(?:いた|致)?します$'
  ), ranked as (
    select language, line_no, clause_no, supplemental, case
      -- An explicit request can introduce a pasted line that reads like a question.
      when language='ja' and japanese_request then
        case when has_next_line and phrase ~ '(次の|以下の|下記の|この).*(画面|文言|表示|ボタン|項目|エラー|メッセージ|警告)' then 2 else 1 end
      when language='en' and english_request then
        case when has_next_line and (
          phrase ~* '\m(?:the following|this|the)\s+(?:error(?:\s+message)?|screen|message|dialog|button|label|menu|warning)(?:\s+(?:shown\s+)?below)?\M'
          or phrase ~* '\m(?:the following|below)$') then 2 else 1 end
      -- The language of a pasted prompt is weaker evidence than a
      -- standalone user report, even when neither is an explicit question.
      when displayed is not null then -1
      when follows_label or in_message then -2
      else 0
    end as priority
    from candidates where language is not null and (
      not supplemental or english_request or japanese_request or language='en'
      -- A Japanese report can be a sentence in its own right, even in parentheses.
      or (language='ja' and phrase ~ '(です|でした|ます|ました|ません(?:でした)?|ない|なかった|[ぁ-ゖ一-龯](?:た|だ|る))$')
    )
  )
  select case
    when setting<>'auto' then setting
    else coalesce(
      -- A pasted question in parentheses is a fallback for an explicit request outside it.
      (select language from ranked
        order by (priority>0 and not supplemental) desc,priority desc,supplemental,line_no desc,clause_no desc limit 1),
      case
        when text ~ '[ぁ-ゖァ-ヺ一-龯々]' and
          length(regexp_replace(text,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(text,'[^A-Za-z]','','g')) then 'ja'
        when text ~ '[A-Za-z]' then 'en'
        when text ~ '[ぁ-ゖァ-ヺ一-龯々]' then 'ja'
        when question ~ '[A-Za-z]' then 'en'
        when question ~ '[ぁ-ゖァ-ヺ一-龯々]' then 'ja'
        when display='en' then 'en'
        else 'ja'
      end
    )
  end
  from (
    select case when outside ~ '[A-Za-zぁ-ゖァ-ヺ一-龯々]' then outside else text end as text
    from context
  ) as primary_text;
$language$;

commit;
