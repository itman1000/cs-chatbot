begin;

-- Match the balanced parentheses allowed in a Markdown link destination.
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
  where position=1 and direct_source is not null
), headings as (
  select document_id,revision,
    regexp_replace(substring(markdown from '^ {0,3}#{1,6}[[:blank:]]+([^\r\n]+)'),
      '[[:blank:]]+#+[[:blank:]]*$', '') as heading,
    regexp_replace(markdown,E'^[^\n]*(\n|$)','') as remainder
  from revisions
), corrected_sections as (
  update cs_private.sections s set location_en='Body'
  from headings h cross join decorative d
  where s.document_id=h.document_id and s.revision=h.revision and s.location='本文' and s.location_en is null
    and h.heading ~ d.pattern
    and h.remainder !~ '(?n)^[[:blank:]]*#{1,6}([[:blank:]]|$)'
    and h.remainder !~ E'(?n)^[[:blank:]]*[^[:blank:]\n].*\n[[:blank:]]*(=+|-+)[[:blank:]]*$'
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
