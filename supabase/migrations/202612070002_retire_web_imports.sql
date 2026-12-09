begin;

-- Freeze the old owners before copying their versions and detaching the live URL registrations.
lock table cs_private.documents, cs_private.reference_sites in access exclusive mode;

drop trigger sync_web_site on cs_private.documents;
drop trigger exclude_web_document on cs_private.documents;
drop function cs_private.sync_web_site(), cs_private.exclude_web_document();
drop function public.cs_register_web_site(uuid,uuid,text,bigint,jsonb),
  public.cs_web_registration_state(uuid,text),
  public.cs_save_web_draft(uuid,uuid,uuid,integer,boolean,uuid,text,jsonb),
  public.cs_publish_web(uuid,uuid,uuid,uuid);

-- Existing registrations retain their IDs and bot ownership when the old documents are retired.
alter table cs_private.reference_sites drop column document_id;

-- Keep user-authored drafts, saved versions and section IDs outside the application's data paths.
-- Revision zero records document metadata, including any unpublished draft.
create table cs_private.archived_web_imports (
  bot_id uuid not null references cs_private.bots on delete cascade,
  document_id uuid not null, revision integer not null, snapshot jsonb not null,
  primary key(document_id,revision)
);
alter table cs_private.archived_web_imports enable row level security;
revoke all on cs_private.archived_web_imports from public, anon, authenticated, service_role;

insert into cs_private.archived_web_imports
  select d.bot_id,d.id,0,to_jsonb(d) from cs_private.documents d where d.kind='web';
insert into cs_private.archived_web_imports
  select d.bot_id,d.id,v.revision,to_jsonb(v) || jsonb_build_object('sections',(
    select jsonb_agg(to_jsonb(s) order by s.position) from cs_private.sections s
    where s.document_id=d.id and s.revision=v.revision))
  from cs_private.web_versions v join cs_private.documents d on d.id=v.document_id;

-- A previously known redirect must still be excluded when its registration is removed.
-- Explicit registration re-enables only the registered URL and its last published destination.
create table cs_private.reference_site_urls (
  bot_id uuid not null references cs_private.bots on delete cascade,
  registered_url text not null, url text not null, resume boolean not null,
  primary key(bot_id,registered_url,url)
);
alter table cs_private.reference_site_urls enable row level security;
insert into cs_private.reference_site_urls
  select d.bot_id,d.web_url,u.url,u.url in (d.web_url,v.final_url)
  from cs_private.documents d join cs_private.web_document_urls u on u.document_id=d.id
  join lateral (select final_url from cs_private.web_versions
    where document_id=d.id order by revision desc limit 1) v on true;

delete from cs_private.sections s using cs_private.documents d where d.id=s.document_id and d.kind='web';
delete from cs_private.documents where kind='web';
drop table cs_private.web_versions, cs_private.web_document_urls;
alter table cs_private.documents drop column web_draft, drop column web_url,
  drop constraint documents_kind_check, add check (kind in ('direct','file'));

create or replace function public.cs_admin_reference_sites(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'url',s.url) order by s.url,s.id),'[]')
    from cs_private.reference_sites s where s.bot_id=bot);
end $$;

create or replace function public.cs_add_reference_site(actor uuid, bot uuid, site_url text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  insert into cs_private.reference_sites(bot_id,url) values(bot,site_url)
    on conflict(bot_id,url) do nothing;
  if not found then return false; end if;
  delete from cs_private.excluded_web_urls x where x.bot_id=bot and (x.url=site_url or x.url in (
    select u.url from cs_private.reference_site_urls u where u.bot_id=bot and u.registered_url=site_url and u.resume));
  return true;
end $$;

create or replace function public.cs_remove_reference_site(actor uuid, bot uuid, site uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare root text;
begin
  perform cs_private.require_member(actor,bot);
  delete from cs_private.reference_sites r where r.bot_id=bot and r.id=site returning r.url into root;
  if not found then return false; end if;
  insert into cs_private.excluded_web_urls(bot_id,url)
    select bot,u.url from cs_private.reference_site_urls u where u.bot_id=bot and u.registered_url=root
    on conflict do nothing;
  return true;
end $$;

create or replace function public.cs_admin_documents(bot uuid, document uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists (select from cs_private.bots where id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb else
         jsonb_build_object('sections',(select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'text',x.body,'sheetRow',x.sheet_row)) order by x.position)
           from cs_private.sections x where x.document_id=d.id and x.revision=s.revision))
         || case when d.kind='direct' then jsonb_build_object('text',coalesce(s.direct_source,s.body))
            else jsonb_build_object('importId',(select f.id from cs_private.file_imports f
              where f.document_id=d.id and f.published_version=s.revision)) end
       end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  join lateral (select x.title,x.revision,x.body,x.direct_source from cs_private.sections x
    where x.document_id=d.id order by x.revision desc,x.position limit 1) s on true
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create or replace function public.cs_delete_document(actor uuid, bot uuid, document uuid, expected_version integer,
  was_published boolean) returns void
language plpgsql security definer set search_path='' as $$
declare d cs_private.documents;
begin
  perform cs_private.require_member(actor,bot);
  select * into d from cs_private.documents where id=document and bot_id=bot for update;
  if not found then
    if exists(select from cs_private.retired_documents r where r.id=document and r.bot_id=bot) then return; end if;
    raise sqlstate 'PT404' using message='not_found';
  end if;
  if expected_version is distinct from (select max(revision) from cs_private.sections where document_id=document)
    or (d.revision is not null) is distinct from was_published then
    raise sqlstate 'PT409' using message='version_conflict';
  end if;
  -- A publisher may already hold an import lock while waiting for this document.
  perform 1 from cs_private.file_imports where document_id=document for update nowait;
  insert into cs_private.retired_documents (id,bot_id) values(document,bot);
  insert into cs_private.retired_imports (job_id,bot_id,next_attempt,sweep_after)
    select id,bot_id,now(),now()+interval '3 hours' from cs_private.file_imports where document_id=document;
  delete from cs_private.file_imports where document_id=document;
  delete from cs_private.sections where document_id=document;
  delete from cs_private.documents where id=document;
exception when lock_not_available then
  raise sqlstate 'PT409' using message='version_conflict';
end $$;

create or replace function cs_private.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
  history jsonb;
begin
  select * into turn from cs_private.turns where id=job for update;
  if not found or turn.status not in ('pending','working') then return null; end if;
  if turn.lease_until>now() then return null; end if;
  select * into strict chat from cs_private.conversations where id=turn.conversation_id;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return null;
  end if;
  if exists(select from cs_private.turns where conversation_id=chat.id and position<turn.position
      and status in ('pending','working')) then
    update cs_private.turns set dispatched_at=null where id=job;
    return null;
  end if;
  if turn.attempts>=5 then
    update cs_private.turns set status='failed',failure_reason=coalesce(failure_reason,'retry_limit'),lease=null,lease_until=null where id=job;
    return null;
  end if;
  update cs_private.turns set status='working',corpus_epoch=bot.corpus_epoch,attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into turn;

  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',s.id,'documentId',d.id,'title',s.title,'version',s.revision,'location',case when x.id is null then s.location else 'Excel原本' end,
    'workbook',case when x.id is not null then jsonb_build_object('importId',x.id,'size',x.bytes,'sha256',x.sha256) end,
    -- Earlier imports kept the source row and the footnote excerpt in JSON.
    -- A historical confirmed/corrected price already has its published wording in s.body.
    'text',case when x.id is not null then '' when s.sheet_row ? 'pdf' and not (s.sheet_row->'values' ? 'price') then
      concat_ws(' ', s.sheet_row->'pdf'->>'region', s.sheet_row->'pdf'->>'contract',
        '基本送料（税込・1個あたり）', (s.sheet_row->'pdf'->>'baseYen') || '円',
        '注記：' || case s.sheet_row->'pdf'->>'note' when '適用先が未確認' then '表に対応する注番号の記載なし' else s.sheet_row->'pdf'->>'note' end,
        (select string_agg('p.' || (e->>'page') || ' ' || regexp_replace(e->>'excerpt', '^OCRの読取候補（原本との照合が必要）\n', ''), E'\n' order by n)
         from jsonb_array_elements(s.sheet_row->'pdf'->'evidence') with ordinality notes(e,n)
         where not coalesce((e->>'imageOnly')::boolean,false)
           or (e->>'excerpt') like E'OCRの読取候補（原本との照合が必要）\n%'))
      else s.body end
  )) order by d.id,s.position),'[]') into candidates
  from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
  left join cs_private.file_imports x on x.document_id=d.id and x.bot_id=d.bot_id
    and x.published_version=d.revision and x.state='published' and lower(right(x.filename,5))='.xlsx'
  where d.bot_id=bot.id and (x.id is null or s.position=1);
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('question',q.question,'answer',q.answer)) order by q.position),'[]')
    into history from (
      select t.question,t.position,case when t.corpus_epoch=bot.corpus_epoch then t.answer end as answer
      from cs_private.turns t where t.conversation_id=chat.id and t.position<turn.position
      and t.status='answered' order by t.position desc limit 8
    ) q;
  return jsonb_build_object('bot',bot.id,'token',turn.lease,'question',turn.question,
    'history',history,'sources',candidates);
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
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',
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
      and not exists(select from cs_private.excluded_web_urls x where x.bot_id=bot.id
        and x.url in (e->>'url',e->>'foundUrl',r.url))
      and e->>'url' ~ '^https?://' and length(e->>'title')>0 and (e->>'retrievedAt')::timestamptz is not null;
  if jsonb_array_length(web) <> jsonb_array_length(coalesce(route->'webSources','[]')) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot || web,model_route=route-'webSources',
    failure_reason=null,lease=null,lease_until=null where id=job and answer_deadline>clock_timestamp();
  return found;
end $$;

commit;
