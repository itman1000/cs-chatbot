begin;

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
  select coalesce(jsonb_agg(jsonb_build_object(
    'documentId',d.id,'sectionId',s.id,'title',s.title,'version',s.revision,'location',
    coalesce(route->'workbookLocations'->>s.id::text,s.location))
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
      'offsets',case when r.id is null then e->'offsets' end,
      'foundUrl',case when r.id is null then e->>'foundUrl' end)) order by n),'[]') into web
    from jsonb_array_elements(coalesce(route->'webSources','[]')) with ordinality as refs(e,n)
    left join cs_private.reference_sites r on r.bot_id=bot.id and r.id=(e->>'site')::uuid
    where ((r.id is not null) or (not (e ? 'site') and e->>'via'='search' and e->>'foundUrl' ~ '^https?://'))
      and e->>'url' ~ '^https?://' and length(e->>'title')>0 and (e->>'retrievedAt')::timestamptz is not null;
  if jsonb_array_length(web) <> jsonb_array_length(coalesce(route->'webSources','[]')) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot || web,model_route=route-'webSources',
    failure_reason=null,lease=null,lease_until=null where id=job and answer_deadline>clock_timestamp();
  return found;
end $$;

-- Resolve the cited edition even when the publication pointer has moved or is null.
create function public.cs_admin_source_section(bot uuid, document uuid, version integer, section uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_strip_nulls(jsonb_build_object(
    'text',case when lower(right(f.filename,5))='.xlsx' then null else s.body end,
    'filename',f.filename,'importId',f.id)) into result
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id
    left join cs_private.file_imports f on f.document_id=d.id and f.bot_id=d.bot_id and f.published_version=s.revision
    where d.bot_id=bot and d.id=document and s.revision=version and s.id=section;
  if found then return result; end if;

  if exists(select from cs_private.bots where id=bot)
    and not exists(select from cs_private.documents where bot_id=bot and id=document) then
    raise sqlstate 'PT404' using message='source_document_missing';
  end if;
  raise sqlstate 'PT404' using message='not_found';
end $$;

revoke all on function public.cs_admin_source_section(uuid,uuid,integer,uuid) from public,anon,authenticated;
grant execute on function public.cs_admin_source_section(uuid,uuid,integer,uuid) to authenticated;

commit;
