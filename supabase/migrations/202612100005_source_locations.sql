begin;

-- Keep the original citation intact. An English location is available only
-- where the extractor can distinguish generated labels from author headings.
alter table cs_private.sections add column location_en text;

-- The original direct text can rule out even a formatted or encoded 本文
-- heading. Older files without that evidence keep their recorded locations.
update cs_private.sections s set location_en='Body'
from cs_private.sections first_part
where first_part.document_id=s.document_id and first_part.revision=s.revision
  and first_part.position=1 and first_part.direct_source !~ '[本&]' and s.location='本文';

with translated as (
  select t.id, jsonb_agg(case when s.location_en is null then src
    else src || jsonb_build_object('locationEn',s.location_en) end order by ord) as sources
  from cs_private.turns t
  cross join lateral jsonb_array_elements(t.sources) with ordinality as refs(src,ord)
  left join cs_private.sections s on s.id=(src->>'sectionId')::uuid and s.location=src->>'location'
  where t.sources @> '[{"location":"本文"}]'
  group by t.id having bool_or(s.location_en is not null)
)
update cs_private.turns t set sources=translated.sources from translated where t.id=translated.id;

create or replace function public.cs_publish_direct(actor uuid, bot uuid, document uuid, expected_revision integer,
  title text, body text, chunks jsonb, resume boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare publication jsonb; target uuid; version_no integer;
begin
  if body is null or octet_length(body)>262144 or jsonb_typeof(chunks) is distinct from 'array'
    or jsonb_array_length(chunks) not between 1 and 512 then
    raise sqlstate 'PT400' using message='invalid_document_text';
  end if;
  -- The original publishing functions enforce membership and serialize revisions,
  -- including the checked transition from a stopped version.
  if resume then
    publication := public.cs_resume_direct(actor,bot,document,expected_revision,title,chunks->0->>'text');
  else
    publication := public.cs_publish(actor,bot,document,expected_revision,title,chunks->0->>'text');
  end if;
  target := (publication->>'documentId')::uuid;
  version_no := (publication->>'version')::integer;
  update cs_private.sections s set direct_source=cs_publish_direct.body, location=chunks->0->>'location',
    location_en=chunks->0->>'locationEn'
    where s.document_id=target and s.revision=version_no and s.position=1;
  insert into cs_private.sections(document_id,revision,position,title,location,location_en,body)
    select target,version_no,n,cs_publish_direct.title,part->>'location',part->>'locationEn',part->>'text'
    from jsonb_array_elements(chunks) with ordinality as items(part,n) where n>1;
  return publication;
end $$;

create or replace function public.cs_publish_import(actor uuid,bot uuid,job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare f cs_private.file_imports; d cs_private.documents; v integer;
begin
  perform cs_private.require_member(actor,bot);
  select * into f from cs_private.file_imports where id=job and bot_id=bot for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  if f.state='published' then return jsonb_build_object('documentId',f.document_id,'version',f.published_version); end if;
  if f.state<>'review' then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  select * into strict d from cs_private.documents where id=f.document_id and bot_id=bot for update;
  select coalesce(max(s.revision),0) into v from cs_private.sections s where s.document_id=d.id;
  -- A draft may replace the same base version once the operator has resumed it.
  -- While stopped, only a draft reserved during this particular stop may publish.
  if v<>f.base_version or (d.revision is null and (f.base_pointer is not null or f.base_stop_id is distinct from (
    select i.stop_id from cs_private.file_imports i where i.document_id=d.id and i.published_version=v
  ))) then raise sqlstate 'PT409' using message='version_conflict'; end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,location_en,body)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'locationEn',i.val->>'text'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

create or replace function public.cs_admin_documents(bot uuid, document uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',s.direct_source)
       else jsonb_build_object('importId',f.id,'filename',f.filename,'stopId',f.stop_id) end
    || case
      when document is null then '{}'::jsonb
      when d.kind='direct' or include_file_content then jsonb_build_object('sections',(
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'locationEn',x.location_en,'text',x.body)) order by x.position)
        from cs_private.sections x where x.document_id=d.id and x.revision=s.revision))
      when lower(right(f.filename,5))='.xlsx' then jsonb_build_object('sheetNames',(
        select jsonb_agg(x.location order by x.position) from cs_private.sections x
        where x.document_id=d.id and x.revision=s.revision))
      else '{}'::jsonb end
    order by s.title,d.id),'[]') into result
  from cs_private.documents d
  join lateral (select x.title,x.revision,x.direct_source from cs_private.sections x
    where x.document_id=d.id order by x.revision desc,x.position limit 1) s on true
  left join cs_private.file_imports f on document is not null and f.document_id=d.id and f.published_version=s.revision
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create or replace function public.cs_complete(job uuid, token uuid, body text, cited uuid[], route jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  snapshot jsonb;
  web jsonb;
begin
  select c.* into chat from cs_private.conversations c join cs_private.turns t on t.conversation_id=c.id
    where t.id=job for update of c;
  if not found then return false; end if;
  select * into turn from cs_private.turns where id=job and status='working' and lease=token and lease_until>clock_timestamp() for update;
  if not found then return false; end if;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id for share of b;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return false;
  end if;
  -- Publication's trigger takes the same bot lock. This also covers uncited documents
  -- that could change the answer (including a previously missing or conflicting fact).
  if turn.corpus_epoch is distinct from bot.corpus_epoch then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'documentId',d.id,'sectionId',s.id,'title',s.title,'version',s.revision,'location',
    coalesce(route->'workbookLocations'->>s.id::text,s.location),'locationEn',s.location_en))
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot.id and s.id=any(cited);
  if jsonb_array_length(snapshot)<>cardinality(cited) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('kind','web','title',e->>'title','url',e->>'url',
      'registeredUrl',r.url,'retrievedAt',e->>'retrievedAt',
      'via',case when r.id is null then 'search' end,
      'evidenceKind',case when r.id is null then e->>'evidenceKind' end,
      'receivedAt',case when r.id is null then e->>'receivedAt' end,
      'offsets',case when r.id is null then e->'offsets' end,
      'foundUrl',case when r.id is null then e->>'foundUrl' end)) order by n),'[]') into web
    from jsonb_array_elements(coalesce(route->'webSources','[]')) with ordinality as refs(e,n)
    left join cs_private.reference_sites r on r.bot_id=bot.id and r.id=(e->>'site')::uuid
    where e->>'url' ~ '^https?://' and length(e->>'title')>0 and (
      (r.id is not null and (e->>'retrievedAt')::timestamptz is not null)
      or (not (e ? 'site') and e->>'via'='search' and e->>'foundUrl' ~ '^https?://' and (
        (e->>'evidenceKind'='search_quote' and e->>'url'=e->>'foundUrl'
          and (e->>'receivedAt')::timestamptz is not null and not (e ? 'retrievedAt'))
        or (e->>'evidenceKind'='page_body' and (e->>'retrievedAt')::timestamptz is not null and not (e ? 'receivedAt'))
      ))
    );
  if jsonb_array_length(web) <> jsonb_array_length(coalesce(route->'webSources','[]')) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot || web,model_route=route-'webSources',
    failure_reason=null,lease=null,lease_until=null where id=job and answer_deadline>clock_timestamp();
  return found;
end $$;

commit;
