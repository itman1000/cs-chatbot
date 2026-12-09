begin;

-- A change to the reference list invalidates in-flight answers and facts from prior turns.
create function cs_private.reference_sites_changed() returns trigger language plpgsql set search_path='' as $$
begin
  update cs_private.bots set corpus_epoch=corpus_epoch+1 where id=coalesce(new.bot_id,old.bot_id);
  return null;
end $$;
create trigger reference_sites_changed after insert or delete on cs_private.reference_sites
  for each row execute function cs_private.reference_sites_changed();

alter function public.cs_claim(uuid,boolean) set schema cs_private;
revoke all on function cs_private.cs_claim(uuid,boolean) from public,anon,authenticated,service_role;

create function public.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; sites jsonb;
begin
  claim := cs_private.cs_claim(job,fixture);
  if claim is null then return null; end if;
  select jsonb_agg(jsonb_build_object('id',r.id,'url',r.url) order by r.url) into sites
    from cs_private.reference_sites r where r.bot_id=(claim->>'bot')::uuid;
  if sites is null then return claim; end if;
  -- Allow for two model calls (including workbook analysis) and the intervening page reads.
  update cs_private.turns set lease_until=now()+interval '5 minutes' where id=job;
  return claim || jsonb_build_object('referenceSites',sites);
end $$;

-- The reader accepts an active lease and a site ID. It cannot fetch a URL supplied by the user or model.
create function public.cs_reference_page_url(job uuid, token uuid, site uuid) returns text
language sql stable security definer set search_path='' as $$
  select r.url from cs_private.turns t join cs_private.conversations c on c.id=t.conversation_id
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    join cs_private.reference_sites r on r.bot_id=b.id and r.id=site
    where t.id=job and t.lease=token and t.status='working' and t.lease_until>now()
      and t.corpus_epoch=b.corpus_epoch and c.closed_at is null and c.last_active+c.idle_timeout>now()
$$;
revoke all on function public.cs_claim(uuid,boolean), public.cs_reference_page_url(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_claim(uuid,boolean), public.cs_reference_page_url(uuid,uuid,uuid) to service_role;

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
  select * into turn from cs_private.turns where id=job and status='working' and lease=token and lease_until>now() for update;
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
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',
    coalesce(route->'workbookLocations'->>s.id::text,s.location))
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot.id and s.id=any(cited);
  if jsonb_array_length(snapshot)<>cardinality(cited) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('kind','web','title',e->>'title','url',e->>'url',
      'registeredUrl',r.url,'retrievedAt',e->>'retrievedAt') order by n),'[]') into web
    from jsonb_array_elements(coalesce(route->'webSources','[]')) with ordinality as refs(e,n)
    join cs_private.reference_sites r on r.bot_id=bot.id and r.id=(e->>'site')::uuid
    where e->>'url' ~ '^https?://' and length(e->>'title')>0 and (e->>'retrievedAt')::timestamptz is not null;
  if jsonb_array_length(web) <> jsonb_array_length(coalesce(route->'webSources','[]')) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot || web,model_route=route-'webSources',
    failure_reason=null,lease=null,lease_until=null where id=job;
  return true;
end $$;
commit;
