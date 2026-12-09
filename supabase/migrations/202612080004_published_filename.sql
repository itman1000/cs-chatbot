begin;

-- Return the stored filename from the same published import used for the download.
create or replace function public.cs_admin_documents(bot uuid, document uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',coalesce(s.direct_source,s.body))
       else jsonb_build_object('importId',f.id,'filename',f.filename) end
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
