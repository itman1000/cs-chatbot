begin;

-- A heading made only of links or images with empty labels has no title.
with revisions as (
  select document_id,revision,
    regexp_replace(direct_source,E'\r\n?',E'\n','g') as original
  from cs_private.sections
  where position=1 and direct_source is not null and left(direct_source,1)=chr(65279)
), headings as (
  select document_id,revision,
    regexp_replace(substring(ltrim(original,chr(65279)) from '^ {0,3}#{1,6}[[:blank:]]+([^\r\n]+)'),
      '[[:blank:]]+#+[[:blank:]]*$', '') as heading
  from revisions
  where original !~ '(?n)^[[:blank:]]*(#{1,6}([[:blank:]]|$)|(=+|-+)[[:blank:]]*$)'
), corrected_sections as (
  update cs_private.sections s set location_en='Body'
  from headings h
  where s.document_id=h.document_id and s.revision=h.revision and s.location='本文' and s.location_en is null
    and h.heading ~ $pattern$^([[:blank:]]*!?\[[[:blank:]]*\]\([[:blank:]]*(<[^<>\r\n]*>|[^[:space:]()<>]*)([[:blank:]]+("[^"]*"|'[^']*'|\([^()]*\)))?[[:blank:]]*\)[[:blank:]]*)+$$pattern$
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
