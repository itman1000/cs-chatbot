begin;

with recursive destination(depth, content) as (
  values (0,$re$[^[:space:]()<>\\]|\\[[:punct:]]$re$)
  union all
  select depth+1,$re$[^[:space:]()<>\\]|\\[[:punct:]]|\((?:$re$ || content || $re$)*\)$re$
  from destination where depth<32
), empty_label as (
  select $re$\[[[:blank:]]*\](?:\([[:blank:]]*(?:<[^<>\r\n]*>|(?:$re$ ||
    content || $re$)*)(?:[[:blank:]]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[[:blank:]]*\)|\[[^][\r\n]+\])$re$ as link
  from destination where depth=32
), decorative as (
  -- Mark only the empty inline nodes so that paired emphasis can be removed
  -- without dropping authored text or a nonempty image label.
  select '!' || link as image, link, $re$(\*{1,3}|_{1,3})(\x01+)\1$re$ as emphasis
  from empty_label
), revisions as (
  select s.document_id,s.revision,
    ltrim(regexp_replace(s.direct_source,E'\r\n?',E'\n','g'),chr(65279)) as markdown
  from cs_private.sections s
  where s.position=1 and s.direct_source ~ $re$!\[[[:blank:]]*\]$re$ and exists (
    select 1 from cs_private.sections pending
    where pending.document_id=s.document_id and pending.revision=s.revision and pending.location='本文' and pending.location_en is null
  )
-- Each bit records an authored heading at that depth. A new heading replaces
-- the active headings at its own depth and below, even if it is decorative.
), walked(document_id,revision,position,remaining,authored,body_id) as (
  select document_id,revision,0,markdown,0,null::uuid from revisions
  union all
  select w.document_id,w.revision,
    case when matches_chunk then s.position else w.position end,
    case when heading is null then substr(body_start,length(s.body)+1) else substr(block_start,length(heading[1])+1) end,
    active.authored,
    case when matches_chunk and active.authored=0 and s.location='本文' then s.id end
  from walked w join cs_private.sections s
    on s.document_id=w.document_id and s.revision=w.revision and s.position=w.position+1
  cross join decorative d
  cross join lateral (
    select regexp_replace(w.remaining,$re$^(?:[[:blank:]]*\n)*$re$,'') as block_start,
      regexp_replace(w.remaining,U&'^[[:space:]\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+','') as body_start
  ) as starts
  cross join lateral (
    select regexp_match(block_start,$re$^( {0,3}#{1,6}(?=[[:blank:]\n]|$)[[:blank:]]*([^\n]*)(?:\n|$))$re$) as atx,
      regexp_match(block_start,$re$^(((?:(?: {0,3}(?!#{1,6}(?:[[:blank:]]|\n|$)|>|`{3}|~{3}|(?:[-+*]|[0-9]{1,9}[.)])(?:[[:blank:]]|\n)|(?:[-*_][[:blank:]]*){3,}\n|=+[[:blank:]]*\n)[^[:blank:]\n][^\n]*\n))+) {0,3}(=+|-+)[[:blank:]]*(?:\n|$))$re$) as paragraph_heading
  ) as candidates
  cross join lateral (
    -- The original chunk can contain heading-like syntax inside a block.
    -- Prefer that chunk when it spans the entire apparent Setext heading and continues past it.
    select case when paragraph_heading is not null and not (
      starts_with(body_start,s.body) and length(s.body)>length(btrim(paragraph_heading[1],E' \t\n'))
    ) then paragraph_heading end as setext
  ) as recognized
  cross join lateral (
    select coalesce(atx,setext) as heading,
      coalesce(regexp_replace(atx[2],'(?:^|[[:blank:]]+)#+[[:blank:]]*$',''),
        regexp_replace(setext[2],$re$[\r\n]+$re$,' ','g')) as heading_title,
      case when atx is not null then length(substring(atx[1] from '^ {0,3}(#{1,6})'))
        when setext[3] like '=%' then 1 when setext[3] is not null then 2 end as depth
  ) as parsed
  cross join lateral (
    -- Remove empty-alt images and their emphasis before testing the enclosing links.
    select replace(regexp_replace(regexp_replace(heading_title,d.image,chr(1),'g'),
      d.emphasis,$re$\2$re$,'g'),chr(1),'') as without_images
  ) as labels
  cross join lateral (
    select replace(regexp_replace(regexp_replace(without_images,d.link,chr(1),'g'),
      d.emphasis,$re$\2$re$,'g'),chr(1),'') as without_links
  ) as visible
  cross join lateral (
    select case when depth is null then w.authored
      else (w.authored & ((1 << (depth-1))-1)) |
        (case when strpos(heading_title,chr(1))=0 and without_links ~ '^[[:blank:]]*$' then 0 else (1 << (depth-1)) end)
    end as authored
  ) as active
  cross join lateral (
    -- Match the stored parser chunks before looking for any further headings.
    select starts_with(body_start,s.body) and (heading is null or (
      regexp_replace(heading[1],'^[[:space:]　]+|[[:space:]　]+$','','g')=s.body
    )) as matches_chunk
  ) as stored
  where s.body<>'' and (matches_chunk or heading is not null)
), corrected_sections as (
  update cs_private.sections s set location_en='Body'
  from walked w
  where s.id=w.body_id and s.location_en is null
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
