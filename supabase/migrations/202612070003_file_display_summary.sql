begin;

-- The admin screen requests metadata. The existing two-argument RPCs keep their detailed response.
create function public.cs_admin_imports(bot uuid, job uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'documentId',f.document_id,'title',f.title,
    'filename',f.filename,'size',f.bytes,'version',f.base_version+1,'status',f.state,'error',f.error)
    || case
      when job is null then '{}'::jsonb
      when include_file_content then jsonb_build_object('sections',f.sections)
      when lower(right(f.filename,5))='.xlsx' and f.state='review' then jsonb_build_object('sheetNames',(
        select jsonb_agg(name order by first_pos) from (
          select coalesce(part->'sheetRow'->>'sheet',part->>'location') as name,min(pos) as first_pos
          from jsonb_array_elements(f.sections) with ordinality parts(part,pos) group by 1
        ) names))
      else '{}'::jsonb end
    order by f.created_at desc,f.id),'[]') into result
  from cs_private.file_imports f where f.bot_id=bot and ((job is null and f.state<>'published') or f.id=job);
  if job is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create function public.cs_admin_documents(bot uuid, document uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',coalesce(s.direct_source,s.body))
       else jsonb_build_object('importId',f.id) end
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

create or replace function public.cs_admin_imports(bot uuid, job uuid) returns jsonb
language sql stable security invoker set search_path='' as $$ select public.cs_admin_imports(bot,job,true) $$;
create or replace function public.cs_admin_documents(bot uuid, document uuid) returns jsonb
language sql stable security invoker set search_path='' as $$ select public.cs_admin_documents(bot,document,true) $$;

revoke all on function public.cs_admin_imports(uuid,uuid,boolean), public.cs_admin_documents(uuid,uuid,boolean)
  from public,anon,authenticated;
grant execute on function public.cs_admin_imports(uuid,uuid,boolean), public.cs_admin_documents(uuid,uuid,boolean) to authenticated;
commit;
