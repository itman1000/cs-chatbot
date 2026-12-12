begin;

-- A direct document without Markdown heading syntax cannot have an author
-- heading called 本文. Preserve the stored labels for ambiguous revisions.
with translated_sections as (
  update cs_private.sections s set location_en='Body'
  from cs_private.sections first_part
  where first_part.document_id=s.document_id and first_part.revision=s.revision
    and first_part.position=1 and s.location='本文' and s.location_en is null
    and regexp_replace(first_part.direct_source,E'\r\n?',E'\n','g')
      !~ '(?n)^[[:blank:]]*(#{1,6}([[:blank:]]|$)|(=+|-+)[[:blank:]]*$)'
  returning s.id,s.location_en
), translated_turns as (
  select t.id, jsonb_agg(case when s.location_en is null then src
    else src || jsonb_build_object('locationEn',s.location_en) end order by ord) as sources
  from cs_private.turns t
  cross join lateral jsonb_array_elements(t.sources) with ordinality as refs(src,ord)
  left join translated_sections s on s.id::text=src->>'sectionId'
    and src->>'location'='本文' and src->>'locationEn' is null
  where t.sources @> '[{"location":"本文"}]'
  group by t.id having bool_or(s.location_en is not null)
)
update cs_private.turns t set sources=translated_turns.sources from translated_turns where t.id=translated_turns.id;

commit;
