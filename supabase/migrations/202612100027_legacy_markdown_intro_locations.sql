begin;

with recursive destination(depth, content) as (
  values (0,$re$[^[:space:]()<>\\]|\\[[:punct:]]$re$)
  union all
  select depth+1,$re$[^[:space:]()<>\\]|\\[[:punct:]]|\((?:$re$ || content || $re$)*\)$re$
  from destination where depth<32
), decorative as (
  select $re$[[:blank:]]*!?\[[[:blank:]]*\]\([[:blank:]]*(?:<[^<>\r\n]*>|(?:$re$ ||
    content || $re$)*)(?:[[:blank:]]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[[:blank:]]*\)[[:blank:]]*$re$ as inline_link,
    $re$[[:blank:]]*!?\[[[:blank:]]*\]\[([^][\r\n]+)\][[:blank:]]*$re$ as reference_link
  from destination where depth=32
), revisions as (
  select document_id,revision,
    ltrim(regexp_replace(direct_source,E'\r\n?',E'\n','g'),chr(65279)) as markdown
  from cs_private.sections
  where position=1 and direct_source is not null and location='本文' and location_en is null
), lines as materialized (
  select document_id,revision,line,line_no
  from revisions cross join lateral regexp_split_to_table(markdown,E'\n') with ordinality as p(line,line_no)
), markers as materialized (
  select document_id,revision,line_no,marker,ends_comment,
    line ~ $re$^ {0,3}(?:`{3,}|~{3,})[[:blank:]]*$$re$ as bare_fence,
    row_number() over(partition by document_id,revision order by line_no) as event
  from lines cross join lateral (
    select substring(line from $re$^ {0,3}(<!--|`{3,}(?=[^`]*$)|~{3,})$re$) as marker,
      strpos(line,'-->')>0 as ends_comment
  ) as m where marker is not null or ends_comment
), block_states(document_id,revision,event,marker,opening_line,closing_line) as (
  select document_id,revision,0::bigint,null::text,null::bigint,null::bigint from markers where event=1
  union all
  select m.document_id,m.revision,m.event,
    case when closes then null else coalesce(b.marker,m.marker) end,
    case when b.marker is null then m.line_no else b.opening_line end,
    case when closes then m.line_no end
  from block_states b join markers m
    on m.document_id=b.document_id and m.revision=b.revision and m.event=b.event+1
  cross join lateral (
    select case when coalesce(b.marker,m.marker)='<!--' then m.ends_comment
      else m.bare_fence and left(m.marker,1)=left(b.marker,1) and length(m.marker)>=length(b.marker) end as closes
  ) as boundary
), opaque_blocks as (
  select b.document_id,b.revision,int8range(opening_line,closing_line,'[]') as line_range
  from block_states b where closing_line is not null or (marker is not null and not exists (
    select 1 from markers m where m.document_id=b.document_id and m.revision=b.revision and m.event=b.event+1
  ))
), visible_lines as (
  -- Keep source offsets while hiding Markdown that cannot supply a heading or reference definition.
  select l.document_id,l.revision,line_no,case when b.line_range is null then line else repeat(' ',length(line)) end as line
  from lines l left join opaque_blocks b on b.document_id=l.document_id and b.revision=l.revision and b.line_range @> l.line_no
), reference_labels as (
  select v.document_id,v.revision,lower(btrim(regexp_replace(definition[1],'[[:blank:]]+',' ','g'))) as label
  from (
    select *,lead(line) over(partition by document_id,revision order by line_no) as next_line
    from visible_lines
  ) as v cross join lateral regexp_match(line,$re$^ {0,3}\[([^][\r\n]+)\]:(.*)$$re$) as ref(definition)
  where definition[2] ~ '[^[:blank:]]' or (definition[2] ~ '^[[:blank:]]*$' and next_line ~ '[^[:blank:]]')
), probes as (
  select document_id,revision,string_agg(line,E'\n' order by line_no) as probe
  from visible_lines group by document_id,revision
), headings as (
  select document_id,revision,markdown,probe,
    coalesce(regexp_replace(atx[2],'[[:blank:]]+#+[[:blank:]]*$', ''),setext[2]) as first_heading,
    length(coalesce(atx[1],setext[1])) as heading_length
  from revisions join probes using(document_id,revision) cross join lateral (
    select regexp_match(markdown,$re$^((?:[[:blank:]]*\n)* {0,3}#{1,6}[[:blank:]]+([^\n]+)(?:\n|$))$re$) as atx,
      regexp_match(markdown,$re$^((?:[[:blank:]]*\n)* {0,3}([^[:blank:]\n][^\n]*)\n {0,3}(?:=+|-+)[[:blank:]]*(?:\n|$))$re$) as setext
  ) as first_line
), offsets as (
  select h.*,case when h.first_heading ~ ('^(?:' || d.inline_link || '|' || d.reference_link || ')+$') and not exists (
    select 1 from regexp_matches(h.first_heading,d.inline_link || '|' || d.reference_link,'g') as refs(part)
    where part[1] is not null and not exists (
      select 1 from reference_labels r where r.document_id=h.document_id and r.revision=h.revision
        and r.label=lower(btrim(regexp_replace(part[1],'[[:blank:]]+',' ','g')))
    )
  ) then heading_length else 0 end as skip
  from headings h cross join decorative d
), boundaries as (
  -- ATX and Setext markers are limited to three leading spaces. Indented code stays in the body.
  select document_id,revision,substr(markdown,skip+1) as text,least(
    length(regexp_replace(substr(probe,skip+1),$re$(?w)^ {0,3}#{1,6}(?:[[:blank:]]|$).*$$re$,'')),
    length(regexp_replace(substr(probe,skip+1),$re$(?w)^(?:[^\n]*[^[:space:]][^\n]*\n)+ {0,3}(?:=+|-+)[[:blank:]]*(?=\n|$).*$$re$,''))
  ) as body_length
  from offsets
), matched(document_id,revision,position,remaining) as (
  select document_id,revision,0,
    regexp_replace(left(text,body_length),'^[[:space:]　]+|[[:space:]　]+$','','g')
  from boundaries
  union all
  select m.document_id,m.revision,s.position,
    regexp_replace(substr(m.remaining,length(s.body)+1),'^[[:space:]　]+','')
  from matched m join cs_private.sections s
    on s.document_id=m.document_id and s.revision=m.revision and s.position=m.position+1
  where m.remaining<>'' and s.location='本文' and s.body<>'' and starts_with(m.remaining,s.body)
), confirmed as (
  -- Only translate a whole introduction that matches the stored chunks in order.
  select document_id,revision,position from matched where remaining='' and position>0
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
