begin;

with recursive destination(depth, content) as (
  values (0,$re$[^[:space:]()<>\\]|\\[[:punct:]]$re$)
  union all
  select depth+1,$re$[^[:space:]()<>\\]|\\[[:punct:]]|\((?:$re$ || content || $re$)*\)$re$
  from destination where depth<32
), decorative as (
  select $re$^(?:[[:blank:]]*!?\[[[:blank:]]*\](?:\([[:blank:]]*(?:<[^<>\r\n]*>|(?:$re$ ||
    content || $re$)*)(?:[[:blank:]]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[[:blank:]]*\)|\[[^][\r\n]+\])[[:blank:]]*)*$$re$ as pattern
  from destination where depth=32
), revisions as (
  select s.document_id,s.revision,
    ltrim(regexp_replace(s.direct_source,E'\r\n?',E'\n','g'),chr(65279)) as markdown
  from cs_private.sections s
  where s.position=1 and s.direct_source is not null and s.location='本文' and exists (
    select 1 from cs_private.sections pending
    where pending.document_id=s.document_id and pending.revision=s.revision and pending.location='本文' and pending.location_en is null
  )
), walked(document_id,revision,position,remaining) as (
  select document_id,revision,0,markdown from revisions
  union all
  -- Consume the parser's own stored body chunks. Nested headings and HTML stay inside those chunks.
  -- Only inspect headings encountered between chunks, stopping at the first authored heading.
  select w.document_id,w.revision,
    case when matches_chunk then s.position else w.position end,
    case when heading is null then substr(body_start,length(s.body)+1) else substr(block_start,length(heading[1])+1) end
  from walked w join cs_private.sections s
    on s.document_id=w.document_id and s.revision=w.revision and s.position=w.position+1
  cross join decorative d
  cross join lateral (
    select regexp_replace(w.remaining,$re$^(?:[[:blank:]]*\n)*$re$,'') as block_start,
      regexp_replace(w.remaining,'^[[:space:]　]+','') as body_start
  ) as starts
  cross join lateral (
    select regexp_match(block_start,$re$^( {0,3}#{1,6}(?=[[:blank:]\n]|$)[[:blank:]]*([^\n]*)(?:\n|$))$re$) as atx,
      regexp_match(block_start,$re$^( {0,3}([^[:blank:]\n][^\n]*)\n {0,3}(?:=+|-+)[[:blank:]]*(?:\n|$))$re$) as setext
  ) as candidates
  cross join lateral (
    select coalesce(atx,setext) as heading,
      coalesce(regexp_replace(atx[2],'(?:^|[[:blank:]]+)#+[[:blank:]]*$',''),setext[2]) as heading_title
  ) as parsed
  cross join lateral (
    -- Direct input preserves a decorative heading as body text when its own section is empty.
    select starts_with(body_start,s.body) and (heading is null or (
      heading_title ~ d.pattern and regexp_replace(heading[1],'^[[:space:]　]+|[[:space:]　]+$','','g')=s.body
    )) as matches_chunk
  ) as stored
  -- Authored headings and unresolved reference syntax keep their original locations.
  where s.location='本文' and s.body<>'' and (matches_chunk or heading_title ~ d.pattern)
), confirmed as (
  select document_id,revision,max(position) as position from walked where position>0 group by document_id,revision
), corrected_sections as (
  update cs_private.sections s set location_en='Body'
  from confirmed c
  where s.document_id=c.document_id and s.revision=c.revision and s.position<=c.position and s.location_en is null
  returning s.id
), corrected_turns as (
  select t.id,jsonb_agg(case when s.id is null then src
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
