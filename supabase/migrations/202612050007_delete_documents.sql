begin;

-- Only identifiers and cleanup scheduling survive removal. Never reuse an object path
-- targeted by a previously signed upload URL or a delayed import/cleanup job.
create table cs_private.retired_documents (id uuid primary key, bot_id uuid not null);
alter table cs_private.retired_documents enable row level security;
create table cs_private.retired_imports (
  job_id uuid primary key,
  bot_id uuid not null,
  next_attempt timestamptz,
  sweep_after timestamptz,
  lease uuid
);
alter table cs_private.retired_imports enable row level security;
create index retired_imports_due on cs_private.retired_imports(next_attempt) where next_attempt is not null;
create index retired_imports_lease on cs_private.retired_imports(lease) where lease is not null;

create function cs_private.check_import_id() returns trigger
language plpgsql set search_path='' as $$
begin
  if exists(select from cs_private.retired_imports r where r.job_id=new.id)
    or exists(select from cs_private.retired_documents d where d.id=new.document_id) then
    raise sqlstate 'PT409' using message='import_deleted';
  end if;
  return new;
end $$;
create trigger prevent_import_id_reuse before insert on cs_private.file_imports
  for each row execute function cs_private.check_import_id();

create function public.cs_delete_document(actor uuid, bot uuid, document uuid, expected_version integer,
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

create function public.cs_claim_original_cleanup(batch uuid) returns jsonb
language sql security definer set search_path='' as $$
  with due as (
    select job_id from cs_private.retired_imports where next_attempt<=now()
    order by next_attempt,job_id limit 50 for update skip locked
  ), claimed as (
    update cs_private.retired_imports r set lease=batch,next_attempt=now()+interval '2 minutes'
    from due where r.job_id=due.job_id returning r.bot_id,r.job_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('bot',bot_id,'job',job_id)),'[]') from claimed;
$$;

create function public.cs_finish_original_cleanup(batch uuid) returns void
language sql security definer set search_path='' as $$
  -- Remove once promptly and once after pre-existing upload URLs expire.
  update cs_private.retired_imports set lease=null,next_attempt=sweep_after,sweep_after=null where lease=batch;
$$;

revoke all on function public.cs_delete_document(uuid,uuid,uuid,integer,boolean),
  public.cs_claim_original_cleanup(uuid), public.cs_finish_original_cleanup(uuid) from public,anon,authenticated;
grant execute on function public.cs_delete_document(uuid,uuid,uuid,integer,boolean),
  public.cs_claim_original_cleanup(uuid), public.cs_finish_original_cleanup(uuid) to service_role;
commit;
