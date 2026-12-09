begin;

-- A saved page and its live research entry share the lifetime of the publication.
-- Older research-only entries have no snapshot and remain usable without a migration fetch.
alter table cs_private.reference_sites add column document_id uuid unique
  references cs_private.documents(id) on delete cascade;

insert into cs_private.reference_sites(bot_id,url,document_id)
  select bot_id,web_url,id from cs_private.documents where kind='web' and revision is not null
  on conflict(bot_id,url) do update set document_id=excluded.document_id;

create function cs_private.sync_web_site() returns trigger language plpgsql set search_path='' as $$
begin
  if new.kind='web' and new.revision is distinct from old.revision then
    if new.revision is null then
      delete from cs_private.reference_sites where document_id=new.id;
    else
      insert into cs_private.reference_sites as r(bot_id,url,document_id) values(new.bot_id,new.web_url,new.id)
        on conflict(bot_id,url) do update set document_id=excluded.document_id,id=gen_random_uuid()
        where r.document_id is distinct from excluded.document_id;
    end if;
  end if;
  return null;
end $$;
create trigger sync_web_site after update of revision on cs_private.documents
  for each row execute function cs_private.sync_web_site();

create or replace function public.cs_admin_reference_sites(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  return (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',s.id,'url',s.url,
      'documentId',s.document_id)) order by s.url,s.id),'[]')
    from cs_private.reference_sites s where s.bot_id=bot);
end $$;

-- Authorize the network read first. Recheck the generation before publishing its result,
-- so a slow response cannot revive a site stopped while the request was running.
create function public.cs_web_registration_state(bot uuid,site_url text) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object('epoch',b.corpus_epoch,'documentId',r.document_id)
    from cs_private.bots b left join cs_private.reference_sites r on r.bot_id=b.id and r.url=site_url
    where b.id=bot
$$;

create function public.cs_register_web_site(actor uuid,bot uuid,site_url text,expected_epoch bigint,preview jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare current_epoch bigint; existing uuid; draft jsonb; published jsonb;
begin
  perform cs_private.require_member(actor,bot);
  select corpus_epoch into strict current_epoch from cs_private.bots where id=bot for update;
  select r.document_id into existing from cs_private.reference_sites r where r.bot_id=bot and r.url=site_url;
  if existing is not null then return jsonb_build_object('added',false,'documentId',existing); end if;
  if current_epoch is distinct from expected_epoch then raise sqlstate 'PT409' using message='web_registration_changed'; end if;
  -- A stopped page or a previously prepared draft can only be resumed from its own document.
  if exists(select from cs_private.web_document_urls u where u.bot_id=bot and u.url in (site_url,preview->>'url')) then
    raise sqlstate 'PT409' using message='web_page_registered';
  end if;
  draft := public.cs_save_web_draft(actor,bot,null,0,false,null,site_url,preview);
  published := public.cs_publish_web(actor,bot,(draft->>'documentId')::uuid,(draft->>'draftId')::uuid);
  return published || jsonb_build_object('added',true);
exception when deadlock_detected then
  raise sqlstate 'PT409' using message='web_registration_changed';
end $$;

create or replace function public.cs_remove_reference_site(actor uuid,bot uuid,site uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare doc uuid;
begin
  perform cs_private.require_member(actor,bot);
  select document_id into doc from cs_private.reference_sites where id=site and bot_id=bot;
  if not found then return false; end if;
  if doc is not null then
    perform 1 from cs_private.documents where id=doc and bot_id=bot for update;
    if not exists(select from cs_private.reference_sites where id=site and bot_id=bot and document_id=doc) then return false; end if;
    update cs_private.documents set revision=null where id=doc and bot_id=bot and revision is not null;
    return found;
  end if;
  delete from cs_private.reference_sites where id=site and bot_id=bot and document_id is null;
  return found;
end $$;

-- In the unified screen, stopping a legacy research-only site excludes the root page
-- as well. Existing API clients may still remove just the research preference.
create function public.cs_stop_web_site(actor uuid,bot uuid,site uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare root text;
begin
  select r.url into root from cs_private.reference_sites r where r.bot_id=bot and r.id=site;
  if not public.cs_remove_reference_site(actor,bot,site) then return false; end if;
  insert into cs_private.excluded_web_urls(bot_id,url) values(bot,root) on conflict do nothing;
  return true;
end $$;

revoke all on function public.cs_web_registration_state(uuid,text), public.cs_register_web_site(uuid,uuid,text,bigint,jsonb),
  public.cs_stop_web_site(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_web_registration_state(uuid,text) to authenticated;
grant execute on function public.cs_register_web_site(uuid,uuid,text,bigint,jsonb), public.cs_stop_web_site(uuid,uuid,uuid) to service_role;
commit;
