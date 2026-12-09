begin;

-- An internal origin keeps test conversations in the normal queue and retention
-- lifecycle. Neither its origin nor its key digest can be supplied by a website.
alter policy member_installations on cs_private.installations
  using (origin <> 'urn:cs-chatbot:admin-test'
    and bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid())));

create or replace function public.cs_change_installation_key(actor uuid,bot uuid,installation uuid,expected_version integer,
  key_digest text) returns void
language plpgsql security definer set search_path='' as $$
declare site cs_private.installations;
begin
  perform cs_private.require_member(actor,bot);
  select * into site from cs_private.installations i where i.id=installation and i.bot_id=bot
    and i.origin <> 'urn:cs-chatbot:admin-test' for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  if key_digest is null and site.revoked_at is not null and site.key_version-1=expected_version then
    return;
  end if;
  if site.revoked_at is not null or site.key_version <> expected_version then
    raise sqlstate 'PT409' using message='installation_conflict';
  end if;
  update cs_private.installations set key_version=key_version+1,
    key_hash=coalesce(key_digest,key_hash), revoked_at=case when key_digest is null then now() end
    where id=installation;
end $$;

create function public.cs_admin_test_chat(actor uuid, bot uuid, action text, conversation uuid,
    request_id uuid, question text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  test_origin constant text := 'urn:cs-chatbot:admin-test';
  test_digest text := 'admin-test:' || bot::text;
  result jsonb;
  items jsonb;
begin
  perform cs_private.require_member(actor,bot);
  if action='start' then
    insert into cs_private.installations(bot_id,origin,key_hash)
      values(bot,test_origin,test_digest) on conflict (key_hash) do nothing;
  elsif not exists(select from cs_private.installations i where i.bot_id=bot and i.key_hash=test_digest) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  result := public.cs_chat(action,test_digest,test_origin,actor::text,conversation,request_id,question);
  if action='read' then
    select coalesce(jsonb_agg(item || jsonb_build_object('models',coalesce(t.model_route->'models','[]'))
      order by t.position),'[]') into items
      from jsonb_array_elements(result->'turns') as snapshot(item)
      join cs_private.turns t on t.id=(item->>'jobId')::uuid and t.conversation_id=conversation;
    result := jsonb_set(result,'{turns}',items);
  end if;
  return result;
end $$;

revoke all on function public.cs_admin_test_chat(uuid,uuid,text,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.cs_admin_test_chat(uuid,uuid,text,uuid,uuid,text) to service_role;
commit;
