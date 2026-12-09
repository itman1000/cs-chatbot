begin;

create index conversations_open_installation_started on cs_private.conversations
  (installation_id,created_at desc,id desc) where closed_at is null;

-- Keep the original three-argument call valid for existing API deployments.
drop function public.cs_admin_conversations(uuid,numeric,uuid);
create function public.cs_admin_conversations(bot uuid, before_time numeric, before_id uuid,
  keyword text default '', state_filter text default 'all')
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare term text := lower(btrim(keyword));
begin
  if not exists(select 1 from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  if term is null or length(term)>120 or state_filter is null
    or state_filter not in ('all','waiting','answered','failed') then
    raise sqlstate 'PT400' using message='invalid_conversation_filter';
  end if;
  return (
    with candidates as (
      select c.id,c.created_at,c.last_active,i.origin,c.last_active+b.idle_timeout as expires,
        left(latest.question,100) as preview,latest.position,latest.status
      from cs_private.installations i join cs_private.bots b on b.id=i.bot_id
      join cs_private.conversations c on c.installation_id=i.id
      cross join lateral (select t.question,t.position,t.status from cs_private.turns t
        where t.conversation_id=c.id order by t.position desc limit 1) latest
      where i.bot_id=bot and (before_time is null or
        (c.created_at,c.id)<(to_timestamp(before_time::double precision),before_id))
        and (state_filter='all' or latest.status=state_filter
          or (state_filter='waiting' and latest.status in ('pending','working')))
        and (term='' or starts_with(c.id::text,term) or exists (
          select 1 from cs_private.turns t where t.conversation_id=c.id
            and strpos(lower(t.question),term)>0))
      order by c.created_at desc,c.id desc limit 26
    ), page as (select * from candidates order by created_at desc,id desc limit 25)
    select jsonb_build_object(
      'items',coalesce(jsonb_agg(jsonb_build_object('id',p.id,'origin',p.origin,
        'lastActive',p.last_active,'question',p.preview,'firstQuestion',left(first_turn.question,100),
        'turnCount',p.position,'status',p.status) order by p.created_at desc,p.id desc),'[]'),
      'remainingMs',ceil(extract(epoch from (min(p.expires)-now()))*1000),
      'next',case when (select count(*) from candidates)>25 then
        (select extract(epoch from created_at)::text || ',' || id::text
         from page order by created_at,id limit 1) end)
    from page p join cs_private.turns first_turn on first_turn.conversation_id=p.id and first_turn.position=1
  );
end $$;

revoke all on function public.cs_admin_conversations(uuid,numeric,uuid,text,text) from public,anon,authenticated;
grant execute on function public.cs_admin_conversations(uuid,numeric,uuid,text,text) to authenticated;
commit;
