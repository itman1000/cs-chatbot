begin;

alter table cs_private.handoffs add column attempted_steps text not null default ''
  check (length(attempted_steps)<=4000);

-- Expose only the reports selected from the conversation its owner can already read.
create or replace function cs_private.cs_chat(action text, key_digest text, site_origin text, subject_id text,
    conversation uuid, request_id uuid, question text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  site cs_private.installations;
  chat cs_private.conversations;
  bot cs_private.bots;
  turn cs_private.turns;
  result jsonb;
  new_turn boolean := false;
begin
  select * into site from cs_private.installations where revoked_at is null and origin=site_origin
    and key_hash=key_digest;
  if not found then raise sqlstate 'PT401' using message='unauthorized'; end if;
  select * into strict bot from cs_private.bots where id=site.bot_id;
  if action='start' then
    perform pg_advisory_xact_lock(hashtextextended(bot.id::text,1));
    if exists (select from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
      where i.bot_id=bot.id and c.created_at>now()-interval '1 minute'
      having count(*)>=120 or count(*) filter (where i.id=site.id and c.subject=subject_id)>=10) then
      raise sqlstate 'PT429' using message='rate_limited';
    end if;
    insert into cs_private.conversations(installation_id,subject) values(site.id,subject_id) returning * into chat;
    return jsonb_build_object('conversationId',chat.id);
  end if;
  select * into chat from cs_private.conversations where id=conversation and installation_id=site.id
    and subject=subject_id for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  if action='close' then
    update cs_private.conversations set closed_at=least(now(),chat.last_active+chat.idle_timeout)
      where id=conversation and closed_at is null;
    return jsonb_build_object('closed',true);
  end if;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=now() then
    raise sqlstate 'PT410' using message='conversation_ended';
  end if;
  if action='read' then
    perform cs_private.stop_timed_out_answers(null,conversation);
    select coalesce(jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,
      'status',t.status,'answer',t.answer,'sources',t.sources) || jsonb_strip_nulls(jsonb_build_object(
      'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps')) order by position),'[]') into result
      from cs_private.turns t where conversation_id=conversation;
    return jsonb_build_object('conversationId',conversation,'turns',result,'expiresAt',chat.last_active+chat.idle_timeout,
      'remainingMs',ceil(extract(epoch from (chat.last_active+chat.idle_timeout-now()))*1000));
  end if;
  if action <> 'post' then raise sqlstate 'PT400' using message='invalid_action'; end if;
  select * into turn from cs_private.turns t where conversation_id=conversation and t.request_id=cs_chat.request_id;
  if found then
    if turn.question<>question then raise sqlstate 'PT409' using message='request_conflict'; end if;
  else
    -- Serialise only admissions to the same bot, including requests on different installations.
    perform pg_advisory_xact_lock(hashtextextended(bot.id::text,1));
    if exists (
      select from cs_private.turns t
      join cs_private.conversations c on c.id=t.conversation_id
     join cs_private.installations i on i.id=c.installation_id
      where i.bot_id=bot.id
        and (t.created_at>now()-interval '1 minute' or t.status in ('pending','working'))
      having count(*) filter (where t.created_at>now()-interval '1 minute') >= 120
        or count(*) filter (where c.closed_at is null and t.status in ('pending','working')) >= 20
        or count(*) filter (where i.id=site.id and c.subject=subject_id and t.created_at>now()-interval '1 minute') >= 20
        or count(*) filter (where i.id=site.id and c.subject=subject_id and c.closed_at is null and t.status in ('pending','working')) >= 4
    ) then
      raise sqlstate 'PT429' using message='rate_limited';
    end if;
    new_turn := true;
    insert into cs_private.turns(conversation_id,request_id,position,question)
      select conversation,cs_chat.request_id,coalesce(max(t.position),0)+1,cs_chat.question
      from cs_private.turns t where conversation_id=conversation returning * into turn;
    update cs_private.conversations set last_active=now() where id=conversation;
  end if;
  return jsonb_build_object('jobId',turn.id,'dispatch',new_turn);
end $$;

drop function public.cs_accept_handoff(text,text,text,uuid,uuid,text,text,boolean);
create function public.cs_accept_handoff(key_digest text,site_origin text,subject_id text,conversation uuid,
    request_id uuid,reply_to text,summary text,consented boolean,attempted_steps text default '') returns jsonb
language plpgsql security definer set search_path='' as $$
declare h cs_private.handoffs; b cs_private.bots;
begin
  -- The original read checks the installation, owner and active lifetime and locks the conversation.
  perform cs_private.cs_chat('read',key_digest,site_origin,subject_id,conversation,null,null);
  if consented is not true or request_id is null or reply_to is null or length(reply_to)>254 or
    reply_to !~ '^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+[.][^[:space:]@,;<>]+$' or
    attempted_steps is null or length(attempted_steps)>4000 or summary is null or length(btrim(summary)) not between 1 and 4000 then
    raise sqlstate 'PT400' using message='invalid_handoff';
  end if;
  if not exists(select from cs_private.turns t where t.conversation_id=conversation) then
    raise sqlstate 'PT409' using message='question_required';
  end if;
  select * into h from cs_private.handoffs x where x.conversation_id=conversation and x.request_id=cs_accept_handoff.request_id;
  if found then
    if h.reply_to<>reply_to or h.summary<>btrim(summary) or h.attempted_steps<>btrim(attempted_steps) then raise sqlstate 'PT409' using message='request_conflict'; end if;
    if h.expires_at<=now() then raise sqlstate 'PT410' using message='handoff_expired'; end if;
  else
    select bot.* into strict b from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
      join cs_private.bots bot on bot.id=i.bot_id where c.id=conversation for share of bot;
    if b.handoff_email is null then raise sqlstate 'PT409' using message='handoff_disabled'; end if;
    if (select count(*) from cs_private.handoffs x where x.conversation_id=conversation and x.accepted_at>now()-interval '1 minute')>=10 then
      raise sqlstate 'PT429' using message='rate_limited';
    end if;
    insert into cs_private.handoffs(bot_id,conversation_id,request_id,reply_to,summary,attempted_steps,expires_at)
      values(b.id,conversation,request_id,reply_to,btrim(summary),btrim(attempted_steps),now()+make_interval(days=>b.handoff_days)) returning * into h;
    insert into cs_private.handoff_delivery_jobs(handoff_id,recipient) values(h.id,b.handoff_email);
    update cs_private.conversations set had_handoff=true,last_active=now() where id=conversation;
  end if;
  return jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at,'expiresAt',h.expires_at);
end $$;

revoke all on function public.cs_accept_handoff(text,text,text,uuid,uuid,text,text,boolean,text) from public,anon,authenticated;
grant execute on function public.cs_accept_handoff(text,text,text,uuid,uuid,text,text,boolean,text) to service_role;

create or replace function public.cs_claim_mail(job uuid,sender text,admin_origin text,scope text) returns jsonb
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
      E'\n\n相談内容\n',h.summary,
      case when h.attempted_steps<>'' then E'\n\n試した手順\n' || h.attempted_steps end,E'\n\n返信先\n',h.reply_to,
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

create or replace function public.cs_admin_handoff(bot uuid,handoff uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  perform cs_private.require_member(auth.uid(),bot);
  select jsonb_build_object('replyTo',h.reply_to,'summary',h.summary,'attemptedSteps',h.attempted_steps,'acceptedAt',h.accepted_at,'expiresAt',h.expires_at,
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

commit;
