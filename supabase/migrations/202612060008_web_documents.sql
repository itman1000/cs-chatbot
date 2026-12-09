begin;

alter table cs_private.documents drop constraint documents_kind_check,
  add check (kind in ('direct','file','web')),
  add column web_url text, add column web_draft jsonb,
  add check ((kind='web')=(web_url is not null));

create table cs_private.web_versions (
  document_id uuid references cs_private.documents on delete cascade,
  revision integer not null, final_url text not null, retrieved_at timestamptz not null,
  draft_id uuid not null, primary key(document_id,revision)
);
alter table cs_private.web_versions enable row level security;
grant select on cs_private.web_versions to authenticated;
create policy member_web_versions on cs_private.web_versions for select to authenticated
  using (exists(select from cs_private.documents d where d.id=document_id));

-- Reserve both registered and redirect URLs within a bot. Deletion releases ownership
-- but leaves the exclusions in place until the page is explicitly published again.
create table cs_private.web_document_urls (
  bot_id uuid references cs_private.bots on delete cascade, url text not null,
  document_id uuid not null references cs_private.documents on delete cascade, primary key(bot_id,url)
);
create index web_document_urls_owner on cs_private.web_document_urls(document_id);
create table cs_private.excluded_web_urls (
  bot_id uuid references cs_private.bots on delete cascade, url text not null, primary key(bot_id,url)
);
alter table cs_private.web_document_urls enable row level security;
alter table cs_private.excluded_web_urls enable row level security;

create function cs_private.exclude_web_document() returns trigger language plpgsql set search_path='' as $$
begin
  if old.kind='web' and (tg_op='DELETE' or (old.revision is not null and new.revision is null)) then
    insert into cs_private.excluded_web_urls(bot_id,url)
      select bot_id,url from cs_private.web_document_urls where document_id=old.id on conflict do nothing;
    -- Unpublished documents can also be deleted; invalidate active research in this case.
    if tg_op='DELETE' and old.revision is null and found then
      update cs_private.bots set corpus_epoch=corpus_epoch+1 where id=old.bot_id;
    end if;
    if tg_op='UPDATE' then new.web_draft := null; end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
create trigger exclude_web_document before update of revision or delete on cs_private.documents
  for each row execute function cs_private.exclude_web_document();

create function public.cs_save_web_draft(actor uuid,bot uuid,document uuid,expected_version integer,
  was_published boolean,expected_draft uuid,site_url text,preview jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d cs_private.documents; v integer; candidate text; draft uuid := gen_random_uuid();
begin
  perform cs_private.require_member(actor,bot);
  if document is null then
    insert into cs_private.documents(bot_id,kind,revision,web_url) values(bot,'web',null,site_url) returning * into d;
  else
    select * into d from cs_private.documents where id=document and bot_id=bot and kind='web' for update;
    if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  end if;
  select coalesce(max(x.revision),0) into v from cs_private.web_versions x where x.document_id=d.id;
  if d.web_url is distinct from site_url or v is distinct from expected_version
    or (d.revision is not null) is distinct from was_published
    or (d.web_draft->>'id')::uuid is distinct from expected_draft then
    raise sqlstate 'PT409' using message='version_conflict';
  end if;
  for candidate in select distinct u from unnest(array[site_url,preview->>'url']) u order by u loop
    insert into cs_private.web_document_urls as owned(bot_id,url,document_id) values(bot,candidate,d.id)
      on conflict(bot_id,url) do update set document_id=excluded.document_id where owned.document_id=excluded.document_id;
    if not found then raise sqlstate 'PT409' using message='web_page_registered'; end if;
  end loop;
  update cs_private.documents set web_draft=preview || jsonb_build_object('id',draft) where id=d.id;
  return jsonb_build_object('documentId',d.id,'draftId',draft);
end $$;

create function public.cs_publish_web(actor uuid,bot uuid,document uuid,draft uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d cs_private.documents; v integer; page jsonb;
begin
  perform cs_private.require_member(actor,bot);
  select * into d from cs_private.documents where id=document and bot_id=bot and kind='web' for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  page := d.web_draft;
  if page is null or (page->>'id')::uuid is distinct from draft then
    if exists(select from cs_private.web_versions where document_id=document and revision=d.revision and draft_id=draft) then
      return jsonb_build_object('documentId',d.id,'version',d.revision);
    end if;
    raise sqlstate 'PT409' using message='version_conflict';
  end if;
  select coalesce(max(x.revision),0)+1 into v from cs_private.web_versions x where x.document_id=d.id;
  insert into cs_private.web_versions values(d.id,v,page->>'url',(page->>'retrievedAt')::timestamptz,draft);
  insert into cs_private.sections(document_id,revision,position,title,location,body)
    select d.id,v,n,page->>'title',part->>'location',part->>'text'
    from jsonb_array_elements(page->'sections') with ordinality as parts(part,n);
  delete from cs_private.excluded_web_urls where bot_id=bot and url in (d.web_url,page->>'url');
  update cs_private.documents set revision=v,web_draft=null where id=d.id;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

create function public.cs_web_exclusions(job uuid,token uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce((select jsonb_agg(x.url) from cs_private.excluded_web_urls x where x.bot_id=b.id),'[]')
  from cs_private.turns t join cs_private.conversations c on c.id=t.conversation_id
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
  where t.id=job and t.status='working' and t.lease=token and t.lease_until>now()
    and t.corpus_epoch=b.corpus_epoch and c.closed_at is null and c.last_active+c.idle_timeout>now()
$$;

revoke all on function public.cs_save_web_draft(uuid,uuid,uuid,integer,boolean,uuid,text,jsonb),
  public.cs_publish_web(uuid,uuid,uuid,uuid), public.cs_web_exclusions(uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_save_web_draft(uuid,uuid,uuid,integer,boolean,uuid,text,jsonb),
  public.cs_publish_web(uuid,uuid,uuid,uuid), public.cs_web_exclusions(uuid,uuid) to service_role;

create or replace function public.cs_admin_documents(bot uuid, document uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists (select from cs_private.bots where id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',coalesce(s.title,d.web_draft->>'title'),'version',coalesce(s.revision,0),'published',d.revision is not null)
    || case when d.kind='web' then jsonb_build_object('hasDraft',d.web_draft is not null) else '{}'::jsonb end
    || case when document is not null and d.kind='web' then jsonb_build_object('webUrl',d.web_url,'webDraft',d.web_draft,
      'webVersion',(select jsonb_build_object('url',w.final_url,'retrievedAt',w.retrieved_at) from cs_private.web_versions w
        where w.document_id=d.id and w.revision=s.revision)) else '{}'::jsonb end
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',s.body)
       else jsonb_build_object('importId',(select f.id from cs_private.file_imports f
         where f.document_id=d.id and f.published_version=s.revision),
         'sections',(select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'text',x.body,'sheetRow',x.sheet_row)) order by x.position)
         from cs_private.sections x where x.document_id=d.id and x.revision=s.revision)) end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  left join lateral (select x.title,x.revision,x.body from cs_private.sections x
    where x.document_id=d.id order by x.revision desc limit 1) s on true
  where d.bot_id=bot and (s.revision is not null or d.web_draft is not null) and (document is null or d.id=document);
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
  if expected_version is distinct from (select coalesce(max(revision),case when d.kind='web' then 0 end) from cs_private.sections where document_id=document)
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
    'url',w.final_url,'retrievedAt',w.retrieved_at,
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
  left join cs_private.web_versions w on w.document_id=d.id and w.revision=s.revision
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
    || case when w.final_url is null then '{}'::jsonb else jsonb_build_object('registeredUrl',d.web_url,
      'url',w.final_url,'retrievedAt',w.retrieved_at) end
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    left join cs_private.web_versions w on w.document_id=d.id and w.revision=s.revision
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
