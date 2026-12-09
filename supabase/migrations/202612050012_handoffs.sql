begin;

alter table cs_private.bots
  add column handoff_email text,
  add column handoff_days integer not null default 30 check (handoff_days between 1 and 1491308),
  add column handoff_version integer not null default 1;
alter table cs_private.conversations add column had_handoff boolean not null default false;

create table cs_private.handoffs (
  id uuid primary key default gen_random_uuid(),
  sequence_id bigint generated always as identity unique,
  bot_id uuid not null references cs_private.bots,
  conversation_id uuid not null references cs_private.conversations on delete cascade,
  request_id uuid not null,
  reply_to text not null,
  summary text not null check (length(summary) between 1 and 4000),
  accepted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (conversation_id,request_id)
);
create index on cs_private.handoffs(bot_id,sequence_id desc);
create index on cs_private.handoffs(expires_at);
-- Keep the recipient at the time of consent. A later change of operator must
-- not redirect an already accepted notification.
create table cs_private.handoff_delivery_jobs (
  handoff_id uuid primary key references cs_private.handoffs on delete cascade,
  recipient text not null,
  created_at timestamptz not null default now()
);
alter table cs_private.handoffs enable row level security;
alter table cs_private.handoff_delivery_jobs enable row level security;
create policy member_valid_handoffs on cs_private.handoffs for select to authenticated using (
  expires_at>now() and bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid()))
);
grant select on cs_private.handoffs to authenticated;

create function public.cs_handoff_settings(bot uuid) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('email',coalesce(b.handoff_email,''),'days',b.handoff_days,'version',b.handoff_version)
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create function public.cs_save_handoff_settings(actor uuid,bot uuid,expected_version integer,email text,days integer)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  if days is null or days not between 1 and 1491308 or email is null or
    (email<>'' and (length(email)>254 or email !~ '^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+[.][^[:space:]@,;<>]+$')) then
    raise sqlstate 'PT400' using message='invalid_handoff_settings';
  end if;
  update cs_private.bots b set handoff_email=nullif(email,''),handoff_days=days,handoff_version=b.handoff_version+1
    where b.id=bot and b.handoff_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='handoff_settings_conflict'; end if;
  return public.cs_handoff_settings(bot);
end $$;

-- Reuse the existing ownership/timeout/idempotency checks, including the row
-- lock shared with close. Only the visitor-facing read contract is extended.
alter function public.cs_chat(text,text,text,text,uuid,uuid,text) set schema cs_private;
revoke all on function cs_private.cs_chat(text,text,text,text,uuid,uuid,text) from public,anon,authenticated,service_role;
create function public.cs_chat(action text,key_digest text,site_origin text,subject_id text,conversation uuid,request_id uuid,question text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  result := cs_private.cs_chat(action,key_digest,site_origin,subject_id,conversation,request_id,question);
  if action='read' then
    result := result || jsonb_build_object('handoffEnabled',exists (
      select from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
        join cs_private.bots b on b.id=i.bot_id where c.id=conversation and
          (b.handoff_email is not null or i.origin='urn:cs-chatbot:admin-test')),
      'handoffSuggested',coalesce((select t.model_route->>'outcome' in ('insufficient','handoff')
        from cs_private.turns t where t.conversation_id=conversation order by t.position desc limit 1),false),
      'handoffs',(select coalesce(jsonb_agg(jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at)
        order by h.sequence_id),'[]') from cs_private.handoffs h where h.conversation_id=conversation and h.expires_at>now()));
  end if;
  return result;
end $$;

create function public.cs_accept_handoff(key_digest text,site_origin text,subject_id text,conversation uuid,
    request_id uuid,reply_to text,summary text,consented boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare h cs_private.handoffs; b cs_private.bots;
begin
  -- The original read checks the installation, owner and active lifetime and locks the conversation.
  perform cs_private.cs_chat('read',key_digest,site_origin,subject_id,conversation,null,null);
  if consented is not true or request_id is null or reply_to is null or length(reply_to)>254 or
    reply_to !~ '^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+[.][^[:space:]@,;<>]+$' or
    summary is null or length(btrim(summary)) not between 1 and 4000 then
    raise sqlstate 'PT400' using message='invalid_handoff';
  end if;
  if not exists(select from cs_private.turns t where t.conversation_id=conversation) then
    raise sqlstate 'PT409' using message='question_required';
  end if;
  select * into h from cs_private.handoffs x where x.conversation_id=conversation and x.request_id=cs_accept_handoff.request_id;
  if found then
    if h.reply_to<>reply_to or h.summary<>btrim(summary) then raise sqlstate 'PT409' using message='request_conflict'; end if;
    if h.expires_at<=now() then raise sqlstate 'PT410' using message='handoff_expired'; end if;
  else
    select bot.* into strict b from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
      join cs_private.bots bot on bot.id=i.bot_id where c.id=conversation for share of bot;
    if b.handoff_email is null then raise sqlstate 'PT409' using message='handoff_disabled'; end if;
    if (select count(*) from cs_private.handoffs x where x.conversation_id=conversation and x.accepted_at>now()-interval '1 minute')>=10 then
      raise sqlstate 'PT429' using message='rate_limited';
    end if;
    insert into cs_private.handoffs(bot_id,conversation_id,request_id,reply_to,summary,expires_at)
      values(b.id,conversation,request_id,reply_to,btrim(summary),now()+make_interval(days=>b.handoff_days)) returning * into h;
    insert into cs_private.handoff_delivery_jobs(handoff_id,recipient) values(h.id,b.handoff_email);
    update cs_private.conversations set had_handoff=true,last_active=now() where id=conversation;
  end if;
  return jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at,'expiresAt',h.expires_at);
end $$;

create function public.cs_admin_handoffs(bot uuid,before_seq bigint) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  return (with candidates as (select h.* from cs_private.handoffs h where h.bot_id=bot
      and (before_seq is null or h.sequence_id<before_seq) order by h.sequence_id desc limit 26),
    page as (select * from candidates order by sequence_id desc limit 25)
    select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('id',id,'summary',left(summary,100),
      'acceptedAt',accepted_at) order by sequence_id desc),'[]'), 'next',case when (select count(*) from candidates)>25
      then min(sequence_id)::text end, 'remainingMs',ceil(extract(epoch from (min(expires_at)-now()))*1000)) from page);
end $$;

-- Active-chat RLS deliberately hides closed conversations. Grant historical
-- access only via this specific, still-valid request and the signed-in member.
create function public.cs_admin_handoff(bot uuid,handoff uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  perform cs_private.require_member(auth.uid(),bot);
  select jsonb_build_object('replyTo',h.reply_to,'summary',h.summary,'acceptedAt',h.accepted_at,'expiresAt',h.expires_at,
    'remainingMs',ceil(extract(epoch from (h.expires_at-now()))*1000),'turns',(select coalesce(jsonb_agg(
      jsonb_build_object('jobId',t.id,'question',t.question,'answer',t.answer,'sources',t.sources,'status',
        case when t.status in ('pending','working') and (c.closed_at is not null or c.last_active+c.idle_timeout<=now())
          then 'cancelled' else t.status end)
      order by t.position),'[]') from cs_private.turns t where t.conversation_id=h.conversation_id))
    into result from cs_private.handoffs h join cs_private.conversations c on c.id=h.conversation_id
    where h.bot_id=bot and h.id=handoff and h.expires_at>now();
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create or replace function public.cs_maintenance() returns setof uuid
language plpgsql security definer set search_path='' as $$
begin
  update cs_private.conversations c set closed_at=c.last_active+c.idle_timeout
    where c.closed_at is null and c.last_active+c.idle_timeout<=now();
  update cs_private.turns t set status='cancelled',lease=null,lease_until=null
    from cs_private.conversations c where c.id=t.conversation_id and c.closed_at is not null and t.status in ('pending','working');
  delete from cs_private.handoffs where expires_at<=now();
  delete from cs_private.conversations c where c.closed_at is not null and
    ((not c.had_handoff and c.closed_at+make_interval(mins=>c.ordinary_retention_minutes)<=now()) or
     (c.had_handoff and not exists(select from cs_private.handoffs h where h.conversation_id=c.id)));
  return query select t.id from cs_private.turns t where
    (t.status='pending' and (t.dispatched_at is null or t.dispatched_at<now()-interval '5 minutes'))
    or (t.status='working' and t.lease_until<=now()) order by t.created_at limit 100;
end $$;

revoke all on function public.cs_chat(text,text,text,text,uuid,uuid,text),
  public.cs_accept_handoff(text,text,text,uuid,uuid,text,text,boolean),
  public.cs_save_handoff_settings(uuid,uuid,integer,text,integer),public.cs_handoff_settings(uuid),
  public.cs_admin_handoffs(uuid,bigint),public.cs_admin_handoff(uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_chat(text,text,text,text,uuid,uuid,text),
  public.cs_accept_handoff(text,text,text,uuid,uuid,text,text,boolean),
  public.cs_save_handoff_settings(uuid,uuid,integer,text,integer) to service_role;
grant execute on function public.cs_handoff_settings(uuid),public.cs_admin_handoffs(uuid,bigint),
  public.cs_admin_handoff(uuid,uuid) to authenticated;
commit;
