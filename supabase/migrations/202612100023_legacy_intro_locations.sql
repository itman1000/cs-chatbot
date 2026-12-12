begin;

-- Match a leading decorative heading using the inline link destination grammar.
with recursive destination(depth, content) as (
  values (0,$re$[^[:space:]()<>\\]|\\[[:punct:]]$re$)
  union all
  select depth+1,$re$[^[:space:]()<>\\]|\\[[:punct:]]|\((?:$re$ || content || $re$)*\)$re$
  from destination where depth<32
), decorative as (
  select $re$^([[:blank:]]*!?\[[[:blank:]]*\]\([[:blank:]]*(?:<[^<>\r\n]*>|(?:$re$ ||
    content || $re$)*)([[:blank:]]+("[^"]*"|'[^']*'|\([^()]*\)))?[[:blank:]]*\)[[:blank:]]*)+$$re$ as pattern
  from destination where depth=32
), revisions as (
  select document_id,revision,
    ltrim(regexp_replace(direct_source,E'\r\n?',E'\n','g'),chr(65279)) as markdown
  from cs_private.sections
  where position=1 and direct_source is not null and location='本文' and location_en is null
), main_text as (
  select document_id,revision,case
    when regexp_replace(substring(markdown from '^ {0,3}#{1,6}[[:blank:]]+([^\r\n]+)'),
      '[[:blank:]]+#+[[:blank:]]*$', '') ~ d.pattern
    then regexp_replace(markdown,E'^[^\n]*(\n|$)','')
    else markdown end as text
  from revisions cross join decorative d
), boundaries as (
  -- Treat any possible later ATX or Setext heading as a boundary. A
  -- Setext heading can include all the preceding lines in its paragraph.
  select document_id,revision,text,least(
    length(regexp_replace(text,$re$(?w)^[[:blank:]]*#{1,6}(?:[[:blank:]]|$).*$$re$,'')),
    length(regexp_replace(text,$re$(?w)^(?:[^\n]*[^[:space:]][^\n]*\n)+[[:blank:]]*(?:=+|-+)[[:blank:]]*(?=\n|$).*$$re$,''))
  ) as body_length
  from main_text
), matched(document_id,revision,position,remaining) as (
  select document_id,revision,0,
    regexp_replace(left(text,body_length),'^[[:space:]　]+|[[:space:]　]+$','','g')
  from boundaries where body_length<length(text)
  union all
  select m.document_id,m.revision,s.position,
    regexp_replace(substr(m.remaining,length(s.body)+1),'^[[:space:]　]+','')
  from matched m join cs_private.sections s
    on s.document_id=m.document_id and s.revision=m.revision and s.position=m.position+1
  where m.remaining<>'' and s.location='本文' and s.body<>'' and starts_with(m.remaining,s.body)
), confirmed as (
  -- Only backfill when the entire introduction matches the stored chunks,
  -- in order. A later authored heading can also be spelled 本文.
  select document_id,revision,position from matched where remaining='' and position>0
), corrected_sections as (
  update cs_private.sections s set location_en='Body'
  from confirmed c
  where s.document_id=c.document_id and s.revision=c.revision and s.position<=c.position and s.location_en is null
  returning s.id
), corrected_turns as (
  select t.id, jsonb_agg(case when s.id is null then src
    else src || jsonb_build_object('locationEn','Body') end order by ord) as sources
  from cs_private.turns t
  cross join lateral jsonb_array_elements(t.sources) with ordinality as refs(src,ord)
  left join corrected_sections s on s.id::text=src->>'sectionId' and src->>'location'='本文'
    and src->>'locationEn' is null
  where t.sources @> '[{"location":"本文"}]'
  group by t.id having bool_or(s.id is not null)
)
update cs_private.turns t set sources=corrected_turns.sources from corrected_turns where t.id=corrected_turns.id;

commit;
