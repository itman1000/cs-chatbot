begin;

-- NULL removes the current version from both retrieval and in-flight citation
-- validation. The immutable sections still contain the last editable version.
alter table cs_private.documents alter column revision drop not null;

grant usage on schema cs_private to authenticated;
grant select on cs_private.bot_members, cs_private.bots, cs_private.documents, cs_private.sections to authenticated;
create policy own_memberships on cs_private.bot_members for select to authenticated
  using (user_id=(select auth.uid()));
create policy member_bots on cs_private.bots for select to authenticated
  using (id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid())));
create policy member_documents on cs_private.documents for select to authenticated
  using (bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid())));
create policy member_sections on cs_private.sections for select to authenticated
  using (exists (select from cs_private.documents d where d.id=document_id));

create function public.cs_admin_bots() returns jsonb
language sql stable security invoker set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',b.id,'name',b.name) order by b.name,b.id),'[]')
  from cs_private.bots b;
$$;

create function public.cs_admin_documents(bot uuid, document uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists (select from cs_private.bots where id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb else jsonb_build_object('text',s.body) end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  cross join lateral (select x.title,x.revision,x.body from cs_private.sections x
    where x.document_id=d.id order by x.revision desc limit 1) s
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create function public.cs_stop_direct(actor uuid, bot uuid, document uuid, expected_revision integer) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.documents set revision=null
    where id=document and bot_id=bot and revision=expected_revision;
  if not found then raise sqlstate 'PT409' using message='version_conflict'; end if;
end $$;

create function public.cs_resume_direct(actor uuid, bot uuid, document uuid, expected_revision integer, title text, body text)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.documents d set revision=expected_revision
    where d.id=document and d.bot_id=bot and d.revision is null and expected_revision=(
      select max(s.revision) from cs_private.sections s where s.document_id=d.id);
  if not found then raise sqlstate 'PT409' using message='version_conflict'; end if;
  -- Both writes commit together. A republished version gets new citation IDs.
  return public.cs_publish(actor,bot,document,expected_revision,title,body);
end $$;

revoke all on function public.cs_admin_bots(), public.cs_admin_documents(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.cs_admin_bots(), public.cs_admin_documents(uuid,uuid) to authenticated;
revoke all on function public.cs_stop_direct(uuid,uuid,uuid,integer), public.cs_resume_direct(uuid,uuid,uuid,integer,text,text)
  from public, anon, authenticated;
grant execute on function public.cs_stop_direct(uuid,uuid,uuid,integer), public.cs_resume_direct(uuid,uuid,uuid,integer,text,text)
  to service_role;
commit;
