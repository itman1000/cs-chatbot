begin;

-- Only infer a generated Body label when the original rules out a heading.
-- A Setext underline needs preceding text on the immediately preceding line.
with revisions as (
  select document_id,revision,
    regexp_replace(direct_source,E'\r\n?',E'\n','g') as original
  from cs_private.sections
  where position=1 and direct_source is not null
), classified as (
  select *, ltrim(original,chr(65279)) as markdown from revisions
), corrected_sections as (
  update cs_private.sections s
  set location_en=case when s.location_en is null then 'Body' end
  from classified c
  where s.document_id=c.document_id and s.revision=c.revision and s.location='本文' and (
    (s.location_en is null
      and c.markdown !~ '(?n)^[[:blank:]]*#{1,6}([[:blank:]]|$)'
      and c.markdown !~ E'(?n)^[[:blank:]]*[^[:blank:]\n].*\n[[:blank:]]*(=+|-+)[[:blank:]]*$')
    -- The earlier migration could miss an opening heading preceded by a BOM.
    or (s.location_en='Body' and left(c.original,1)=chr(65279)
      and c.markdown ~ '^ {0,3}#{1,6}[[:blank:]]+[^[:space:]#]'
      and c.original !~ '(?n)^[[:blank:]]*(#{1,6}([[:blank:]]|$)|(=+|-+)[[:blank:]]*$)')
  )
  returning s.id,s.location_en
), corrected_turns as (
  select t.id, jsonb_agg(case when s.id is null then src
    when s.location_en is null then src - 'locationEn'
    else src || jsonb_build_object('locationEn',s.location_en) end order by ord) as sources
  from cs_private.turns t
  cross join lateral jsonb_array_elements(t.sources) with ordinality as refs(src,ord)
  left join corrected_sections s on s.id::text=src->>'sectionId' and src->>'location'='本文'
    and ((s.location_en is null and src->>'locationEn'='Body')
      or (s.location_en is not null and src->>'locationEn' is null))
  where t.sources @> '[{"location":"本文"}]'
  group by t.id having bool_or(s.id is not null)
)
update cs_private.turns t set sources=corrected_turns.sources from corrected_turns where t.id=corrected_turns.id;

commit;
