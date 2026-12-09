begin;

-- Keep the exact editable input on the first section of each new direct-text version.
-- Earlier versions already contain the whole input in their single section.
alter table cs_private.sections add column direct_source text;

create function public.cs_publish_direct(actor uuid, bot uuid, document uuid, expected_revision integer,
  title text, body text, chunks jsonb, resume boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare publication jsonb; target uuid; version_no integer;
begin
  if body is null or octet_length(body)>262144 or jsonb_typeof(chunks) is distinct from 'array'
    or jsonb_array_length(chunks) not between 1 and 512 then
    raise sqlstate 'PT400' using message='invalid_document_text';
  end if;
  -- The original publishing functions enforce membership and serialize revisions,
  -- including the checked transition from a stopped version.
  if resume then
    publication := public.cs_resume_direct(actor,bot,document,expected_revision,title,chunks->0->>'text');
  else
    publication := public.cs_publish(actor,bot,document,expected_revision,title,chunks->0->>'text');
  end if;
  target := (publication->>'documentId')::uuid;
  version_no := (publication->>'version')::integer;
  update cs_private.sections s set direct_source=cs_publish_direct.body, location=chunks->0->>'location'
    where s.document_id=target and s.revision=version_no and s.position=1;
  insert into cs_private.sections(document_id,revision,position,title,location,body)
    select target,version_no,n,cs_publish_direct.title,part->>'location',part->>'text'
    from jsonb_array_elements(chunks) with ordinality as items(part,n) where n>1;
  return publication;
end $$;

revoke all on function public.cs_publish_direct(uuid,uuid,uuid,integer,text,text,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.cs_publish_direct(uuid,uuid,uuid,integer,text,text,jsonb,boolean) to service_role;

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
    || case when document is null then '{}'::jsonb else
         jsonb_build_object('sections',(select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'text',x.body,'sheetRow',x.sheet_row)) order by x.position)
           from cs_private.sections x where x.document_id=d.id and x.revision=s.revision))
         || case when d.kind='direct' then jsonb_build_object('text',coalesce(s.direct_source,s.body))
            else jsonb_build_object('importId',(select f.id from cs_private.file_imports f
              where f.document_id=d.id and f.published_version=s.revision)) end
       end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  left join lateral (select x.title,x.revision,x.body,x.direct_source from cs_private.sections x
    where x.document_id=d.id order by x.revision desc,x.position limit 1) s on true
  where d.bot_id=bot and (s.revision is not null or d.web_draft is not null) and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

commit;
