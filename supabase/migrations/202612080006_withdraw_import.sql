begin;

-- Retire the original storage keys in the same transaction that removes the imports.
create function cs_private.retire_file_imports(document uuid, job uuid) returns void
language sql set search_path='' as $$
  with removed as (
    delete from cs_private.file_imports f where f.document_id=document and (job is null or f.id=job)
    returning f.id,f.bot_id
  )
  insert into cs_private.retired_imports(job_id,bot_id,next_attempt,sweep_after)
    select id,bot_id,now(),now()+interval '3 hours' from removed;
$$;
revoke all on function cs_private.retire_file_imports(uuid,uuid) from public,anon,authenticated;

create function public.cs_withdraw_import(actor uuid, bot uuid, job uuid) returns void
language plpgsql security definer set search_path='' as $$
declare target uuid; status text;
begin
  perform cs_private.require_member(actor,bot);
  -- Take the same locks in the same order as publication.
  select f.document_id,f.state into target,status from cs_private.file_imports f
    where f.id=job and f.bot_id=bot for update;
  if not found then
    if exists(select from cs_private.retired_imports where job_id=job and bot_id=bot) then return; end if;
    raise sqlstate 'PT404' using message='not_found';
  end if;
  if status='published' then raise sqlstate 'PT409' using message='import_already_published'; end if;
  perform 1 from cs_private.documents where id=target and bot_id=bot for update;
  perform cs_private.retire_file_imports(target,job);

  -- A document may have several first-version drafts, or a stopped publication.
  if not exists(select from cs_private.file_imports where document_id=target)
    and not exists(select from cs_private.sections where document_id=target) then
    insert into cs_private.retired_documents(id,bot_id) values(target,bot);
    delete from cs_private.documents where id=target;
  end if;
end $$;
revoke all on function public.cs_withdraw_import(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_withdraw_import(uuid,uuid,uuid) to service_role;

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
  perform cs_private.retire_file_imports(document,null);
  delete from cs_private.sections where document_id=document;
  delete from cs_private.documents where id=document;
exception when lock_not_available then
  raise sqlstate 'PT409' using message='version_conflict';
end $$;

create or replace function public.cs_reserve_import(actor uuid, bot uuid, job uuid, document uuid, expected_version integer,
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
  -- The first import's ID may still identify a document with other imports.
  if exists(select from cs_private.retired_imports where job_id=job) then
    raise sqlstate 'PT409' using message='import_deleted';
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
  insert into cs_private.file_imports(id,bot_id,document_id,filename,title,bytes,base_version,base_pointer,base_stop_id)
    values(job,bot,d.id,filename,title,bytes,expected_version,d.revision,
      (select i.stop_id from cs_private.file_imports i where d.revision is null and i.document_id=d.id and i.published_version=expected_version));
end $$;

commit;
