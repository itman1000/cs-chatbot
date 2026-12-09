begin;

-- An existing request without an explicit completion stays in the pending inbox.
alter table cs_private.handoffs add column handled_at timestamptz;
create index handoffs_handled_page on cs_private.handoffs(bot_id, (handled_at is not null), sequence_id desc);

drop function public.cs_admin_handoffs(uuid,bigint);
create function public.cs_admin_handoffs(bot uuid,before_seq bigint,handled boolean default false) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  return (with candidates as (
      select h.id,h.sequence_id,h.summary,h.accepted_at,h.expires_at from cs_private.handoffs h
      where h.bot_id=bot and (h.handled_at is not null)=handled and (before_seq is null or h.sequence_id<before_seq)
      order by h.sequence_id desc limit 26),
    page as (select * from candidates order by sequence_id desc limit 25)
    select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('id',id,'summary',left(summary,100),
      'acceptedAt',accepted_at) order by sequence_id desc),'[]'), 'next',case when (select count(*) from candidates)>25
      then min(sequence_id)::text end, 'remainingMs',ceil(extract(epoch from (min(expires_at)-now()))*1000)) from page);
end $$;

create or replace function public.cs_admin_handoff(bot uuid,handoff uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  perform cs_private.require_member(auth.uid(),bot);
  select jsonb_build_object('replyTo',h.reply_to,'summary',h.summary,'acceptedAt',h.accepted_at,'expiresAt',h.expires_at,
    'handledAt',h.handled_at,'remainingMs',ceil(extract(epoch from (h.expires_at-now()))*1000),
    'turns',(select coalesce(jsonb_agg(
      jsonb_build_object('jobId',t.id,'question',t.question,'answer',t.answer,'sources',t.sources,'status',
        case when t.status in ('pending','working') and (c.closed_at is not null or c.last_active+c.idle_timeout<=now())
          then 'cancelled' else t.status end)
      order by t.position),'[]') from cs_private.turns t where t.conversation_id=h.conversation_id))
    into result from cs_private.handoffs h join cs_private.conversations c on c.id=h.conversation_id
    where h.bot_id=bot and h.id=handoff and h.expires_at>now();
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create function public.cs_mark_handoff_handled(actor uuid,bot uuid,handoff uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare completion timestamptz; deadline timestamptz; checked_at timestamptz;
begin
  perform cs_private.require_member(actor,bot);
  select h.handled_at,h.expires_at into completion,deadline from cs_private.handoffs h
    where h.id=handoff and h.bot_id=bot for update;
  checked_at := clock_timestamp();
  if deadline is null or deadline<=checked_at then raise sqlstate 'PT404' using message='not_found'; end if;
  if completion is null then
    completion := checked_at;
    update cs_private.handoffs set handled_at=completion where id=handoff;
  end if;
  return jsonb_build_object('handledAt',completion);
end $$;

revoke all on function public.cs_admin_handoffs(uuid,bigint,boolean),public.cs_mark_handoff_handled(uuid,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.cs_admin_handoffs(uuid,bigint,boolean) to authenticated;
grant execute on function public.cs_mark_handoff_handled(uuid,uuid,uuid) to service_role;
commit;
