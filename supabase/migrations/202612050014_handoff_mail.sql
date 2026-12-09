begin;

create table cs_private.handoff_mail_attempts (
  id uuid primary key default gen_random_uuid(),
  handoff_id uuid not null references cs_private.handoff_delivery_jobs(handoff_id) on delete cascade,
  number integer not null,
  retry_of uuid unique,
  state text not null default 'pending' check (state in ('pending','checking','sent','failed')),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  account_scope text,
  payload text,
  lease uuid,
  lease_until timestamptz,
  dispatched_at timestamptz,
  next_try timestamptz not null default now(),
  provider_id text,
  reason text,
  unique(handoff_id,number)
);
alter table cs_private.handoff_mail_attempts enable row level security;
create index mail_work on cs_private.handoff_mail_attempts(next_try) where state in ('pending','checking');

create function cs_private.create_mail_attempt() returns trigger language plpgsql set search_path='' as $$
begin
  insert into cs_private.handoff_mail_attempts(id,handoff_id,number) values(new.handoff_id,new.handoff_id,1);
  return new;
end $$;
create trigger mail_attempt after insert on cs_private.handoff_delivery_jobs
  for each row execute function cs_private.create_mail_attempt();
-- Existing receipts were accepted for the admin inbox before mail delivery was enabled.

create function public.cs_mail_due() returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(id),'[]') from (
    select a.id from cs_private.handoff_mail_attempts a join cs_private.handoffs h on h.id=a.handoff_id
    where a.state in ('pending','checking') and h.expires_at>now() and a.next_try<=now()
      and (a.started_at is null or a.started_at+interval '23 hours 55 minutes'>now())
      and (a.lease_until is null or a.lease_until<=now())
      and (a.dispatched_at is null or a.dispatched_at<now()-interval '5 minutes')
    order by a.next_try,a.id limit 100
  ) due;
$$;
create function public.cs_mail_dispatched(jobs uuid[]) returns void language sql security definer set search_path='' as $$
  update cs_private.handoff_mail_attempts set dispatched_at=now() where id=any(jobs) and state in ('pending','checking') and next_try<=now() and (lease_until is null or lease_until<=now());
$$;

create function public.cs_claim_mail(job uuid,sender text,admin_origin text,scope text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  a cs_private.handoff_mail_attempts; h cs_private.handoffs; recipient text; question text;
  started timestamptz; deadline timestamptz; first_send boolean; body_text text;
begin
  select * into a from cs_private.handoff_mail_attempts where id=job for update;
  if not found or a.state not in ('pending','checking') then return null; end if;
  select * into strict h from cs_private.handoffs where id=a.handoff_id;
  started := clock_timestamp();
  first_send := a.started_at is null;
  deadline := least(h.expires_at,coalesce(a.started_at,started)+interval '23 hours 55 minutes',started+interval '1 minute');
  if deadline<=started or a.lease_until>started or a.next_try>started then return null; end if;
  if not first_send and a.account_scope is distinct from scope then
    update cs_private.handoff_mail_attempts set next_try=started+interval '5 minutes',reason='account_changed' where id=job;
    return null;
  end if;
  if first_send then
    select j.recipient into strict recipient from cs_private.handoff_delivery_jobs j where j.handoff_id=h.id;
    select t.question into question from cs_private.turns t where t.conversation_id=h.conversation_id
      and t.created_at<=h.accepted_at order by t.position desc limit 1;
    body_text := concat('利用者から担当者への相談を受け付けました。',E'\n\n質問\n',question,
      E'\n\n相談内容・試したこと\n',h.summary,E'\n\n返信先\n',h.reply_to,
      E'\n\n管理画面で会話を確認\n',admin_origin,'/admin/?bot=',h.bot_id,'&handoff=',h.id);
    a.payload := jsonb_build_object('from',sender,'to',jsonb_build_array(recipient),'reply_to',h.reply_to,
      'subject','サポート窓口に新しい相談が届きました','text',body_text)::text;
  end if;
  a.lease := gen_random_uuid();
  update cs_private.handoff_mail_attempts set started_at=coalesce(started_at,started),state='checking',
    account_scope=scope,payload=a.payload,lease=a.lease,lease_until=started+interval '1 minute'
    where id=job;
  return jsonb_build_object('token',a.lease,'payload',a.payload,'firstSend',first_send,
    'remainingMs',floor(extract(epoch from (deadline-clock_timestamp()))*1000));
end $$;

create function public.cs_finish_mail(job uuid,token uuid,outcome text,reference_id text,reason_code text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if outcome not in ('sent','failed','checking') or outcome is null
    or (outcome='sent' and nullif(reference_id,'') is null) then raise exception 'invalid_mail_result'; end if;
  update cs_private.handoff_mail_attempts a set state=outcome,provider_id=reference_id,reason=reason_code,
    finished_at=case when outcome in ('sent','failed') then clock_timestamp() end,
    lease=null,lease_until=null,dispatched_at=null,next_try=clock_timestamp()+interval '1 minute'
    where a.id=job and a.lease=token and a.state='checking';
end $$;

create function public.cs_mail_dead_letter(job uuid) returns void language sql security definer set search_path='' as $$
  update cs_private.handoff_mail_attempts set
    state=case when started_at is null then 'failed' else 'checking' end,
    finished_at=case when started_at is null then now() end,
    reason=case when started_at is null then 'worker_failed' else 'response_unknown' end
  where id=job and state in ('pending','checking') and (lease_until is null or lease_until<=now());
$$;

create function public.cs_retry_handoff_mail(actor uuid,bot uuid,handoff uuid,failed_attempt uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare a cs_private.handoff_mail_attempts; existing uuid; deadline timestamptz;
begin
  perform cs_private.require_member(actor,bot);
  select h.expires_at into deadline from cs_private.handoffs h where h.id=handoff and h.bot_id=bot for update;
  if deadline is null or deadline<=clock_timestamp() then raise sqlstate 'PT404' using message='not_found'; end if;
  select id into existing from cs_private.handoff_mail_attempts where retry_of=failed_attempt and handoff_id=handoff;
  if found then return existing; end if;
  select * into a from cs_private.handoff_mail_attempts where handoff_id=handoff order by number desc limit 1;
  if not found or a.state<>'failed' or a.id is distinct from failed_attempt then
    raise sqlstate 'PT409' using message='mail_retry_unavailable'; end if;
  insert into cs_private.handoff_mail_attempts(handoff_id,number,retry_of) values(handoff,a.number+1,a.id)
    returning id into existing;
  return existing;
end $$;

create or replace function public.cs_admin_handoff(bot uuid,handoff uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  perform cs_private.require_member(auth.uid(),bot);
  select jsonb_build_object('replyTo',h.reply_to,'summary',h.summary,'acceptedAt',h.accepted_at,'expiresAt',h.expires_at,
    'mailAttempts',(select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'number',a.number,'state',a.state,
      'createdAt',a.created_at,'finishedAt',a.finished_at,'reason',a.reason,'simulated',coalesce(a.account_scope in ('demo','mailpit'),false)) order by a.number desc),'[]')
      from cs_private.handoff_mail_attempts a where a.handoff_id=h.id),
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

create or replace function public.cs_chat(action text,key_digest text,site_origin text,subject_id text,conversation uuid,request_id uuid,question text)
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
      'handoffs',(select coalesce(jsonb_agg(jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at,
        'deliveryState',coalesce(a.state,'legacy'),'simulated',coalesce(a.account_scope in ('demo','mailpit'),false))
        order by h.sequence_id),'[]') from cs_private.handoffs h
        left join lateral (select state,account_scope from cs_private.handoff_mail_attempts where handoff_id=h.id
          order by number desc limit 1) a on true where h.conversation_id=conversation and h.expires_at>now()));
  end if;
  return result;
end $$;

revoke all on function public.cs_mail_dead_letter(uuid),public.cs_mail_due(),public.cs_mail_dispatched(uuid[]),public.cs_claim_mail(uuid,text,text,text),
  public.cs_finish_mail(uuid,uuid,text,text,text),public.cs_retry_handoff_mail(uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.cs_mail_dead_letter(uuid),public.cs_mail_due(),public.cs_mail_dispatched(uuid[]),public.cs_claim_mail(uuid,text,text,text),
  public.cs_finish_mail(uuid,uuid,text,text,text),public.cs_retry_handoff_mail(uuid,uuid,uuid,uuid) to service_role;
commit;
