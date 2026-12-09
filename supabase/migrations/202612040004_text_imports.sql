begin;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('cs-text-originals','cs-text-originals',false,262144,array['text/plain'])
  on conflict (id) do update set public=false,file_size_limit=excluded.file_size_limit,
    allowed_mime_types=excluded.allowed_mime_types;

alter table cs_private.documents add column kind text not null default 'direct' check (kind in ('direct','file'));
alter table cs_private.sections drop constraint sections_document_id_revision_key,
  add column position integer not null default 1,
  add column location text not null default '本文',
  add unique(document_id,revision,position);

create table cs_private.file_imports (
  id uuid primary key, bot_id uuid not null references cs_private.bots,
  document_id uuid not null references cs_private.documents, filename text not null,
  title text not null, bytes integer not null check(bytes between 1 and 262144),
  base_version integer not null, base_pointer integer, published_version integer,
  state text not null default 'uploading' check(state in ('uploading','queued','processing','review','failed','published')),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  sections jsonb, error text, attempts integer not null default 0,
  lease uuid, lease_until timestamptz, sent_at timestamptz, created_at timestamptz not null default now()
);
create unique index on cs_private.file_imports(document_id,published_version) where published_version is not null;
create index on cs_private.file_imports(bot_id,created_at desc);
create index on cs_private.file_imports(state,created_at) where state in ('queued','processing');
alter table cs_private.file_imports enable row level security;
grant select on cs_private.file_imports to authenticated;
create policy member_file_imports on cs_private.file_imports for select to authenticated
 using (bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid())));

create function public.cs_reserve_import(actor uuid, bot uuid, job uuid, document uuid, expected_version integer,
  was_published boolean, filename text, title text, bytes integer) returns void
language plpgsql security definer set search_path='' as $$
declare d cs_private.documents; f cs_private.file_imports;
begin
  perform cs_private.require_member(actor,bot);
  perform pg_advisory_xact_lock(hashtextextended(job::text,2));
  select * into f from cs_private.file_imports where id=job;
  if found then
    if f.bot_id<>bot or f.document_id<>coalesce(document,job) or f.title<>title or f.filename<>filename
      or f.bytes<>bytes or f.base_version<>expected_version or (f.base_pointer is not null)<>was_published then
      raise sqlstate 'PT409' using message='request_conflict';
    end if;
    return;
  end if;
  if document is null then
    if expected_version<>0 or was_published then raise sqlstate 'PT409' using message='version_conflict'; end if;
    insert into cs_private.documents(id,bot_id,revision,kind) values(job,bot,null,'file') returning * into d;
  else
    select * into d from cs_private.documents where id=document and bot_id=bot and kind='file' for update;
    if not found then raise sqlstate 'PT404' using message='not_found'; end if;
    if (d.revision is not null)<>was_published or expected_version<>(select coalesce(max(s.revision),0)
      from cs_private.sections s where s.document_id=d.id) then raise sqlstate 'PT409' using message='version_conflict'; end if;
  end if;
  insert into cs_private.file_imports(id,bot_id,document_id,filename,title,bytes,base_version,base_pointer)
    values(job,bot,d.id,filename,title,bytes,expected_version,d.revision);
end $$;

create function public.cs_admin_imports(bot uuid, job uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'documentId',f.document_id,'title',f.title,
    'filename',f.filename,'size',f.bytes,'version',f.base_version+1,'status',f.state,'error',f.error)
    || case when job is null then '{}'::jsonb else jsonb_build_object('sections',f.sections) end
    order by f.created_at desc,f.id),'[]') into result
  from cs_private.file_imports f where f.bot_id=bot and
    ((job is null and f.state<>'published') or f.id=job);
  if job is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create function public.cs_queue_import(actor uuid,bot uuid,job uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.file_imports set state='queued',attempts=0,sent_at=null,error=null where id=job and bot_id=bot
    and (state='uploading' or (state='failed' and error in ('storage_unavailable','retry_limit')));
  return found;
end $$;

create function public.cs_take_import(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare f cs_private.file_imports;
begin
  select * into f from cs_private.file_imports where id=job for update;
  if not found or not (f.state='queued' or (f.state='processing' and f.lease_until<=now())) then return null; end if;
  if f.attempts>=5 then
    update cs_private.file_imports set state='failed',error='retry_limit',lease=null,lease_until=null where id=job;
    return null;
  end if;
  update cs_private.file_imports set state='processing',attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into f;
  return jsonb_build_object('token',f.lease,'bot',f.bot_id,'filename',f.filename,'size',f.bytes);
end $$;

create function public.cs_finish_import(job uuid, token uuid, chunks jsonb, fingerprint text, failure text, retryable boolean) returns void
language sql security definer set search_path='' as $$
  update cs_private.file_imports set
    state=case when failure is null then 'review' when retryable and attempts<5 then 'queued' else 'failed' end,
    sections=chunks,sha256=fingerprint,error=failure,lease=null,lease_until=null
  where id=job and state='processing' and lease=token and lease_until>now();
$$;

create function public.cs_imports_due() returns jsonb language sql security definer set search_path='' as $$
  select coalesce(jsonb_agg(q.id),'[]') from (select id from cs_private.file_imports
    where (state='queued' and (sent_at is null or sent_at<now()-interval '5 minutes'))
       or (state='processing' and lease_until<=now()) order by created_at limit 100) q;
$$;
create function public.cs_imports_sent(jobs uuid[]) returns void language sql security definer set search_path='' as $$
  update cs_private.file_imports set sent_at=now() where id=any(jobs) and state='queued';
$$;
create function public.cs_dead_import(job uuid) returns void language sql security definer set search_path='' as $$
  update cs_private.file_imports set state='failed',error='retry_limit',lease=null,lease_until=null
  where id=job and (state='queued' or (state='processing' and lease_until<=now()));
$$;

create function public.cs_publish_import(actor uuid,bot uuid,job uuid) returns jsonb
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
  if v<>f.base_version or d.revision is distinct from f.base_pointer then raise sqlstate 'PT409' using message='version_conflict'; end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,body)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'text'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

create or replace function public.cs_publish(actor uuid, bot uuid, document uuid, expected_revision integer, title text, body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare revision_no integer;
begin
  perform cs_private.require_member(actor,bot);
  if document is null then
    insert into cs_private.documents(bot_id) values(bot) returning id into document;
  end if;
  update cs_private.documents d set revision=d.revision+1 where id=document and bot_id=bot and d.kind='direct' and revision=expected_revision
    returning revision into revision_no;
  if not found then raise sqlstate 'PT409' using message='version_conflict'; end if;
  insert into cs_private.sections(document_id,revision,title,body) values(document,revision_no,title,body);
  return jsonb_build_object('documentId',document,'version',revision_no);
end $$;

create or replace function public.cs_claim(job uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
  earlier_questions jsonb;
  query_text text;
begin
  select * into turn from cs_private.turns where id=job for update;
  if not found or turn.status not in ('pending','working') then return null; end if;
  if turn.lease_until>now() then return null; end if;
  select * into strict chat from cs_private.conversations where id=turn.conversation_id;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+bot.idle_timeout<=now() then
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
  update cs_private.turns set status='working',attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into turn;

  -- Rank current sections by matches in the document title, heading path and body.
  select coalesce(jsonb_agg(q.question order by q.position),'[]') into earlier_questions from (
    select t.question,t.position from cs_private.turns t where t.conversation_id=chat.id
      and t.position<turn.position order by t.position desc limit 2
  ) q;
  query_text := lower(left(turn.question,300) || ' ' || left(coalesce(earlier_questions->>-1,''),100));
  with grams as (
    select distinct substr(query_text,n,2) as gram
    from generate_series(1,greatest(length(query_text)-1,0)) n
    where substr(query_text,n,2) !~ '[[:space:][:punct:]]'
  ), ranked as (
    select s.id,s.title,s.body,s.location,s.revision,count(*) as hits
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    join grams g on strpos(lower(s.title || ' ' || s.location || ' ' || s.body),g.gram)>0
    where d.bot_id=bot.id group by s.id order by hits desc,s.id limit 4
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'title',title,'text',body,'location',location,'version',revision)
    order by hits desc,id),'[]') into candidates from ranked;
  return jsonb_build_object('token',turn.lease,'question',turn.question,'previousQuestions',earlier_questions,'sources',candidates);
end $$;

create or replace function public.cs_complete(job uuid, token uuid, body text, cited uuid[], route jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  snapshot jsonb;
begin
  select c.* into chat from cs_private.conversations c join cs_private.turns t on t.conversation_id=c.id
    where t.id=job for update of c;
  if not found then return false; end if;
  select * into turn from cs_private.turns where id=job and status='working' and lease=token and lease_until>now() for update;
  if not found then return false; end if;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+bot.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return false;
  end if;
  -- Hold the publication row until commit so a concurrent revision cannot slip
  -- between the current-version check and saving the answer.
  perform 1 from cs_private.documents d join cs_private.sections s on s.document_id=d.id
    where s.id=any(cited) order by d.id for share of d;
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',s.location)
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot.id and s.id=any(cited);
  if jsonb_array_length(snapshot)<>cardinality(cited) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot,model_route=route,
    failure_reason=null,lease=null,lease_until=null where id=job;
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
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',s.body)
       else jsonb_build_object('importId',(select f.id from cs_private.file_imports f
         where f.document_id=d.id and f.published_version=s.revision),
         'sections',(select jsonb_agg(jsonb_build_object('location',x.location,'text',x.body) order by x.position)
         from cs_private.sections x where x.document_id=d.id and x.revision=s.revision)) end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  cross join lateral (select x.title,x.revision,x.body from cs_private.sections x
    where x.document_id=d.id order by x.revision desc limit 1) s
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

revoke all on function public.cs_admin_imports(uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_admin_imports(uuid,uuid) to authenticated;
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in ('cs_reserve_import','cs_queue_import','cs_take_import',
      'cs_finish_import','cs_imports_due','cs_imports_sent','cs_dead_import','cs_publish_import')
  loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
commit;
