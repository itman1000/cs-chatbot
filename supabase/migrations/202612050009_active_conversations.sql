begin;

grant select (id,installation_id,created_at,last_active,closed_at)
  on cs_private.conversations to authenticated;
grant select (id,conversation_id,position,question,status,answer,sources)
  on cs_private.turns to authenticated;

-- Installation RLS already scopes membership and hides the admin test installation.
-- Put the expiry rule on the rows so list, detail and direct SELECT agree before cleanup runs.
create policy member_active_conversations on cs_private.conversations for select to authenticated
  using (closed_at is null and exists (
    select 1 from cs_private.installations i join cs_private.bots b on b.id=i.bot_id
    where i.id=conversations.installation_id and i.revoked_at is null
      and conversations.last_active+b.idle_timeout>now()
  ));
create policy member_active_turns on cs_private.turns for select to authenticated
  using (exists (select 1 from cs_private.conversations c where c.id=turns.conversation_id));

create function public.cs_admin_conversations(bot uuid, before_time numeric, before_id uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select 1 from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  return (
    with candidates as (
      select c.id,c.created_at,c.last_active,i.origin,c.last_active+b.idle_timeout as expires,
        left(t.question,100) as preview
      from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
      join cs_private.bots b on b.id=i.bot_id
      cross join lateral (select q.question from cs_private.turns q
        where q.conversation_id=c.id order by q.position desc limit 1) t
      where i.bot_id=bot and (before_time is null or
        (extract(epoch from c.created_at),c.id)<(before_time,before_id))
      order by c.created_at desc,c.id desc limit 26
    ), page as (select * from candidates order by created_at desc,id desc limit 25)
    select jsonb_build_object(
      'items',coalesce(jsonb_agg(jsonb_build_object('id',p.id,'origin',p.origin,
        'lastActive',p.last_active,'question',p.preview) order by p.created_at desc,p.id desc),'[]'),
      'remainingMs',ceil(extract(epoch from (min(p.expires)-now()))*1000),
      'next',case when (select count(*) from candidates)>25 then
        (select extract(epoch from created_at)::text || ',' || id::text
         from page order by created_at,id limit 1) end)
    from page p
  );
end $$;

create function public.cs_admin_conversation(bot uuid, conversation uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('id',c.id,'origin',i.origin,'lastActive',c.last_active,
    'remainingMs',ceil(extract(epoch from (c.last_active+b.idle_timeout-now()))*1000),
    'turns',jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,'status',t.status,
      'answer',t.answer,'sources',t.sources) order by t.position))
    into result from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
    join cs_private.bots b on b.id=i.bot_id join cs_private.turns t on t.conversation_id=c.id
    where c.id=conversation and i.bot_id=bot
    group by c.id,i.origin,b.idle_timeout;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

revoke all on function public.cs_admin_conversations(uuid,numeric,uuid),public.cs_admin_conversation(uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.cs_admin_conversations(uuid,numeric,uuid),public.cs_admin_conversation(uuid,uuid)
  to authenticated;
commit;
