begin;

alter table cs_private.bots
  add column display_language text not null default 'ja' check (display_language in ('ja','en','auto')),
  add column answer_language text not null default 'ja' check (answer_language in ('ja','en','auto')),
  add column mail_language text not null default 'ja' check (mail_language in ('ja','en'));
alter table cs_private.turns
  add column answer_language text not null default 'ja' check (answer_language in ('ja','en'));
alter table cs_private.handoff_delivery_jobs
  add column mail_language text not null default 'ja' check (mail_language in ('ja','en'));

-- Installation credentials and origin are checked even though this read only returns a language.
create function public.cs_chat_display_language(key_digest text,site_origin text) returns text
language plpgsql stable security definer set search_path='' as $$
declare language text;
begin
  select b.display_language into language from cs_private.installations i join cs_private.bots b on b.id=i.bot_id
    where i.revoked_at is null and i.origin=site_origin and i.key_hash=key_digest;
  if not found then raise sqlstate 'PT401' using message='unauthorized'; end if;
  return language;
end $$;

create function cs_private.resolve_answer_language(setting text,display text,question text) returns text
language sql immutable strict set search_path='' as $$
  select case
    when setting<>'auto' then setting
    when question ~ '[ぁ-ゖァ-ヺ一-龯々]' and
      length(regexp_replace(question,'[^ぁ-ゖァ-ヺ一-龯々]','','g'))*2 >= length(regexp_replace(question,'[^A-Za-z]','','g')) then 'ja'
    when question ~ '[A-Za-z]' then 'en'
    when display='en' then 'en'
    else 'ja'
  end;
$$;

create or replace function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version,'answerModel',b.answer_model,
    'displayLanguage',b.display_language,'answerLanguage',b.answer_language,'mailLanguage',b.mail_language,
    'answerTimeoutSeconds',b.answer_timeout_seconds,'retryModel',b.retry_model,'solRetryEnabled',b.retry_model='gpt-6.2-sol')
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

drop function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean,text);
create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null,timeout_seconds integer default null,
  sol_retry_enabled boolean default null,retry_model text default null,
  display_language text default null,answer_language text default null,mail_language text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare requested_retry text := retry_model;
begin
  perform cs_private.require_member(actor,bot);
  if timeout_seconds not between 10 and 300 then
    raise sqlstate 'PT400' using message='invalid_answer_timeout';
  end if;
  if not cs_private.valid_answer_model(answer_model) then
    raise sqlstate 'PT400' using message='invalid_answer_model';
  end if;
  if sol_retry_enabled is not null then
    if requested_retry is null then
      requested_retry := case when sol_retry_enabled then 'gpt-6.2-sol' else 'none' end;
    elsif sol_retry_enabled<>(requested_retry='gpt-6.2-sol') then
      raise sqlstate 'PT400' using message='invalid_retry_model';
    end if;
  end if;
  if not cs_private.valid_retry_model(requested_retry) then
    raise sqlstate 'PT400' using message='invalid_retry_model';
  end if;
  if display_language not in ('ja','en','auto') or answer_language not in ('ja','en','auto') or mail_language not in ('ja','en') then
    raise sqlstate 'PT400' using message='invalid_language';
  end if;
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null and answer_model is null
      and timeout_seconds is null and requested_retry is null and display_language is null
      and answer_language is null and mail_language is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_timeout_seconds=coalesce(timeout_seconds,b.answer_timeout_seconds),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),
    display_language=coalesce(cs_update_chat_settings.display_language,b.display_language),
    answer_language=coalesce(cs_update_chat_settings.answer_language,b.answer_language),
    mail_language=coalesce(cs_update_chat_settings.mail_language,b.mail_language),
    retry_model=coalesce(requested_retry,b.retry_model),settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
declare route jsonb;
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds),b.retry_model,
    cs_private.resolve_answer_language(b.answer_language,b.display_language,new.question)
    into strict new.answer_model,new.answer_deadline,new.retry_model,new.answer_language from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  if new.answer_model='default' then
    route := cs_private.server_answer_route(nullif(current_setting('cs.answer_default',true),'')::jsonb);
    new.answer_model := route->>'model';
    new.answer_provider := route->>'provider';
  end if;
  return new;
end $$;

create or replace function public.cs_claim_answer(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; report_turns jsonb; provider text; language text; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;

  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning answer_provider,answer_language,lease_until into strict provider,language,expires;

  -- The worker projects these turns into active reports before calling the model.
  -- A prior answer is needed only for a short confirmation of an instruction.
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'question',t.question,'answer',case when t.answer like '%ください%' or t.answer ~* '\mplease\M' then t.answer end,
    'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps'
  )) order by t.position),'[]') into report_turns
  from cs_private.turns current_turn join cs_private.turns t
    on t.conversation_id=current_turn.conversation_id and t.position<current_turn.position
  where current_turn.id=job;
  return claim || jsonb_strip_nulls(jsonb_build_object('answerProvider',provider,'answerLanguage',language,'leaseUntil',expires,'reportTurns',report_turns));
end $$;

create or replace function cs_private.stop_timed_out_answers(target_job uuid,target_chat uuid,worker_lease uuid default null)
returns void language sql set search_path='' as $$
  update cs_private.turns set status='failed',failure_reason='answer_timeout',
    answer=case when answer_language='en' then 'This question timed out before an answer could be completed.'
      else '回答に時間がかかったため、この質問の処理を中断しました。' end,lease=null,lease_until=null
  where status in ('pending','working')
    and (target_job is null or id=target_job) and (target_chat is null or conversation_id=target_chat)
    and (answer_deadline<=clock_timestamp() or (id=target_job and status='working'
      and lease=worker_lease and lease_until>clock_timestamp()));
$$;

create or replace function public.cs_accept_handoff(key_digest text,site_origin text,subject_id text,conversation uuid,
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
    insert into cs_private.handoff_delivery_jobs(handoff_id,recipient,mail_language) values(h.id,b.handoff_email,b.mail_language);
    update cs_private.conversations set had_handoff=true,last_active=greatest(last_active,clock_timestamp()) where id=conversation;
  end if;
  return jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at,'expiresAt',h.expires_at);
end $$;

create or replace function public.cs_claim_mail(job uuid,sender text,admin_origin text,scope text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  a cs_private.handoff_mail_attempts; h cs_private.handoffs; recipient text; question text; language text; subject text;
  started timestamptz; deadline timestamptz; first_send boolean; body_text text;
begin
  select * into a from cs_private.handoff_mail_attempts where id=job for update;
  if not found or a.state not in ('pending','checking') then return null; end if;
  select * into strict h from cs_private.handoffs where id=a.handoff_id;
  started := clock_timestamp();
  first_send := a.started_at is null;
  deadline := least(h.expires_at,cs_private.mail_retry_until(coalesce(a.started_at,started)),started+interval '1 minute');
  if deadline<=started or a.lease_until>started or a.next_try>started then return null; end if;
  if not first_send and a.account_scope is distinct from scope then
    update cs_private.handoff_mail_attempts set next_try=started+interval '5 minutes',reason='account_changed' where id=job;
    return null;
  end if;
  if first_send then
    select j.recipient,j.mail_language into strict recipient,language from cs_private.handoff_delivery_jobs j where j.handoff_id=h.id;
    select t.question into question from cs_private.turns t where t.conversation_id=h.conversation_id
      and t.created_at<=h.accepted_at order by t.position desc limit 1;
    if language='en' then
      subject := 'New support request';
      body_text := concat('A user submitted a support request.',E'\n\nQuestion\n',question,
        E'\n\nRequest\n',h.summary,
        case when h.attempted_steps<>'' then E'\n\nSteps tried\n' || h.attempted_steps end,E'\n\nReply to\n',h.reply_to,
        E'\n\nView the conversation in the admin dashboard\n',admin_origin,'/admin/?bot=',h.bot_id,'&handoff=',h.id);
    else
      subject := 'サポート窓口に新しい相談が届きました';
      body_text := concat('利用者から担当者への相談を受け付けました。',E'\n\n質問\n',question,
        E'\n\n相談内容\n',h.summary,
        case when h.attempted_steps<>'' then E'\n\n試した手順\n' || h.attempted_steps end,E'\n\n返信先\n',h.reply_to,
        E'\n\n管理画面で会話を確認\n',admin_origin,'/admin/?bot=',h.bot_id,'&handoff=',h.id);
    end if;
    a.payload := jsonb_build_object('from',sender,'to',jsonb_build_array(recipient),'reply_to',h.reply_to,
      'tags',jsonb_build_array(jsonb_build_object('name','attempt_id','value',a.id)),
      'subject',subject,'text',body_text)::text;
  end if;
  a.lease := gen_random_uuid();
  update cs_private.handoff_mail_attempts set started_at=coalesce(started_at,started),state='checking',
    account_scope=scope,payload=a.payload,lease=a.lease,lease_until=started+interval '1 minute'
    where id=job;
  return jsonb_build_object('token',a.lease,'payload',a.payload,'firstSend',first_send,
    'remainingMs',floor(extract(epoch from (deadline-clock_timestamp()))*1000));
end $$;

revoke all on function public.cs_chat_display_language(text,text), public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.cs_chat_display_language(text,text), public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean,text,text,text,text) to service_role;
revoke all on function cs_private.resolve_answer_language(text,text,text) from public,anon,authenticated;

commit;
