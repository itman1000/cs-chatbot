begin;

-- A stop belongs to one published file version. Repeated stops of that same
-- version get different IDs so a delayed request cannot reverse a later decision.
alter table cs_private.file_imports add column stop_id uuid, add column base_stop_id uuid;
update cs_private.file_imports f set stop_id=gen_random_uuid()
from cs_private.documents d where d.kind='file' and d.revision is null and d.id=f.document_id
  and f.published_version=(select max(i.published_version) from cs_private.file_imports i where i.document_id=d.id);

update cs_private.file_imports draft set base_stop_id=base.stop_id
from cs_private.file_imports base where base.stop_id is not null and base.document_id=draft.document_id
  and base.published_version=draft.base_version and draft.base_pointer is null and draft.state<>'published';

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
  -- A draft prepared by an earlier worker can still be published without reimporting it.
  if lower(right(f.filename,5))='.xlsx' and exists (
    select from jsonb_array_elements(f.sections) i where i ? 'sheetRow'
  ) then
    select jsonb_agg(jsonb_build_object('location',name,'text','回答時にExcel原本を参照します。') order by pos)
      into f.sections from (
        select coalesce(i.val->'sheetRow'->>'sheet',i.val->>'location') as name,min(i.ord) as pos
        from jsonb_array_elements(f.sections) with ordinality as i(val,ord) group by 1
      ) sheets;
  end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,body,sheet_row)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'text',i.val->'sheetRow'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

create function public.cs_set_document_publication(actor uuid, bot uuid, document uuid, expected_revision integer,
  expected_stop_id uuid, publish boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d cs_private.documents; f record;
begin
  perform cs_private.require_member(actor,bot);
  select * into d from cs_private.documents where id=document and bot_id=bot for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;

  if d.kind='direct' then
    if publish or d.revision is null or d.revision is distinct from expected_revision then
      raise sqlstate 'PT409' using message='version_conflict';
    end if;
    update cs_private.documents set revision=null where id=d.id;
    return jsonb_build_object('published',false);
  end if;

  select id,published_version,stop_id into f from cs_private.file_imports
    where document_id=d.id and published_version is not null order by published_version desc limit 1;
  if not found or f.published_version is distinct from expected_revision or f.stop_id is distinct from expected_stop_id then
    raise sqlstate 'PT409' using message='version_conflict';
  end if;
  if publish then
    if f.stop_id is null then raise sqlstate 'PT409' using message='version_conflict'; end if;
    -- A retry for this stop can acknowledge success without invalidating answers again.
    if d.revision is null then
      update cs_private.documents set revision=f.published_version where id=d.id;
    end if;
  else
    if d.revision is distinct from expected_revision then raise sqlstate 'PT409' using message='version_conflict'; end if;
    update cs_private.file_imports set stop_id=gen_random_uuid() where id=f.id returning stop_id into f.stop_id;
    update cs_private.documents set revision=null where id=d.id;
  end if;
  return jsonb_build_object('published',publish,'stopId',f.stop_id);
end $$;

-- Existing callers can still stop direct text and a file's original publication.
create or replace function public.cs_stop_direct(actor uuid, bot uuid, document uuid, expected_revision integer) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform public.cs_set_document_publication(actor,bot,document,expected_revision,null,false);
end $$;

revoke all on function public.cs_set_document_publication(uuid,uuid,uuid,integer,uuid,boolean) from public,anon,authenticated;
grant execute on function public.cs_set_document_publication(uuid,uuid,uuid,integer,uuid,boolean) to service_role;

create or replace function public.cs_admin_documents(bot uuid, document uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',coalesce(s.direct_source,s.body))
       else jsonb_build_object('importId',f.id,'filename',f.filename,'stopId',f.stop_id) end
    || case
      when document is null then '{}'::jsonb
      when d.kind='direct' or include_file_content then jsonb_build_object('sections',(
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'text',x.body,'sheetRow',x.sheet_row)) order by x.position)
        from cs_private.sections x where x.document_id=d.id and x.revision=s.revision))
      when lower(right(f.filename,5))='.xlsx' then jsonb_build_object('sheetNames',(
        select jsonb_agg(name order by first_pos) from (
          select coalesce(x.sheet_row->>'sheet',x.location) as name,min(x.position) as first_pos
          from cs_private.sections x where x.document_id=d.id and x.revision=s.revision group by 1
        ) names))
      else '{}'::jsonb end
    order by s.title,d.id),'[]') into result
  from cs_private.documents d
  join lateral (select x.title,x.revision,x.body,x.direct_source from cs_private.sections x
    where x.document_id=d.id order by x.revision desc,x.position limit 1) s on true
  left join cs_private.file_imports f on document is not null and f.document_id=d.id and f.published_version=s.revision
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

commit;
