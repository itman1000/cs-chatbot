begin;

alter table cs_private.bots add column answer_timeout_seconds integer not null default 120
  check (answer_timeout_seconds between 10 and 300);
alter table cs_private.turns add column answer_deadline timestamptz;
update cs_private.turns set answer_deadline=created_at+interval '120 seconds',
  lease_until=least(lease_until,created_at+interval '120 seconds')
  where status='working';
update cs_private.turns set answer_deadline=created_at+interval '120 seconds' where status='pending';
create index turns_answer_deadline on cs_private.turns(answer_deadline) where status in ('pending','working');

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds)
    into strict new.answer_model,new.answer_deadline from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  return new;
end $$;

-- An active lease may also report a shorter, individual HTTP timeout.
create function cs_private.stop_timed_out_answers(target_job uuid,target_chat uuid,worker_lease uuid default null)
returns void language sql set search_path='' as $$
  update cs_private.turns set status='failed',failure_reason='answer_timeout',
    answer='回答に時間がかかったため、この質問の処理を中断しました。',lease=null,lease_until=null
  where status in ('pending','working')
    and (target_job is null or id=target_job) and (target_chat is null or conversation_id=target_chat)
    and (answer_deadline<=clock_timestamp() or (id=target_job and status='working' and lease=worker_lease));
$$;
revoke all on function cs_private.stop_timed_out_answers(uuid,uuid,uuid) from public,anon,authenticated;

create or replace function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version,'answerModel',b.answer_model,
    'answerTimeoutSeconds',b.answer_timeout_seconds)
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

drop function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text);
create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null,timeout_seconds integer default null) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  if timeout_seconds not between 10 and 300 then
    raise sqlstate 'PT400' using message='invalid_answer_timeout';
  end if;
  if answer_model not in ('default','gpt-6.2-sol','gpt-6.2-astra','claude-opus-5-5') then
    raise sqlstate 'PT400' using message='invalid_answer_model';
  end if;
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null and answer_model is null and timeout_seconds is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_timeout_seconds=coalesce(timeout_seconds,b.answer_timeout_seconds),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;
revoke all on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer) from public,anon,authenticated;
grant execute on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer) to service_role;

create or replace function public.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; sites jsonb; deadline timestamptz; model text;
begin
  perform cs_private.stop_timed_out_answers(job,null);
  claim := cs_private.cs_claim(job,fixture);
  if claim is null then return null; end if;
  update cs_private.turns t set lease_until=t.answer_deadline where t.id=job
    returning t.answer_deadline,t.answer_model into deadline,model;
  select jsonb_agg(jsonb_build_object('id',r.id,'url',r.url) order by r.url) into sites
    from cs_private.reference_sites r where r.bot_id=(claim->>'bot')::uuid;
  if deadline<=clock_timestamp() then
    perform cs_private.stop_timed_out_answers(job,null);
    return null;
  end if;
  return claim || jsonb_strip_nulls(jsonb_build_object('answerModel',model,'answerDeadline',deadline,'referenceSites',sites));
end $$;

create or replace function public.cs_web_search_context(job uuid, token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare turn cs_private.turns; questions jsonb;
begin
  select t.* into turn from cs_private.turns t join cs_private.conversations c on c.id=t.conversation_id
    join cs_private.installations i on i.id=c.installation_id
    join cs_private.bots b on b.id=i.bot_id
    where t.id=job and t.lease=token and t.status='working' and t.lease_until>clock_timestamp()
      and c.closed_at is null and c.last_active+c.idle_timeout>now()
      and t.corpus_epoch=b.corpus_epoch;
  if not found then return null; end if;
  select jsonb_agg(q.question order by q.position desc) into questions from (
    select t.question,t.position from cs_private.turns t where t.conversation_id=turn.conversation_id
      and (t.id=job or (t.position<turn.position and t.status='answered'))
      order by t.position desc limit 9
  ) q;
  return questions;
end $$;
create or replace function public.cs_fail_answer(job uuid, token uuid, reason text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if reason='answer_timeout' then
    perform cs_private.stop_timed_out_answers(job,null,token);
  else
    update cs_private.turns set status='failed',failure_reason=reason,lease=null,lease_until=null
      where id=job and status='working' and lease=token and lease_until>clock_timestamp();
  end if;
end $$;

-- Keep a deadline failure terminal even if an older worker or the DLQ arrives first.
create or replace function public.cs_retry(job uuid, token uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.stop_timed_out_answers(job,null);
  update cs_private.turns set status=case when attempts>=5 then 'failed' else 'pending' end,
    failure_reason='answer_processing_error',lease=null,lease_until=null
    where id=job and lease=token and status='working';
end $$;

create or replace function public.cs_dead_letter(job uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.stop_timed_out_answers(job,null);
  update cs_private.turns set status='failed',failure_reason='queue_retry_limit',lease=null,lease_until=null
    where id=job and (status='pending' or (status='working' and lease_until<=now()));
end $$;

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
      'status',t.status,'answer',t.answer,'sources',t.sources) order by position),'[]') into result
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
  perform cs_private.stop_timed_out_answers(null,null);
  return query select t.id from cs_private.turns t where
    (t.status='pending' and (t.dispatched_at is null or t.dispatched_at<now()-interval '5 minutes'))
    or (t.status='working' and t.lease_until<=now()) order by t.created_at limit 100;
end $$;

create or replace function public.cs_complete(job uuid, token uuid, body text, cited uuid[], route jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  snapshot jsonb;
  web jsonb;
begin
  select c.* into chat from cs_private.conversations c join cs_private.turns t on t.conversation_id=c.id
    where t.id=job for update of c;
  if not found then return false; end if;
  select * into turn from cs_private.turns where id=job and status='working' and lease=token and lease_until>clock_timestamp() for update;
  if not found then return false; end if;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id for share of b;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return false;
  end if;
  -- Publication's trigger takes the same bot lock. This also covers uncited documents
  -- that could change the answer (including a previously missing or conflicting fact).
  if turn.corpus_epoch is distinct from bot.corpus_epoch then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',
    coalesce(route->'workbookLocations'->>s.id::text,s.location))
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot.id and s.id=any(cited);
  if jsonb_array_length(snapshot)<>cardinality(cited) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('kind','web','title',e->>'title','url',e->>'url',
      'registeredUrl',r.url,'retrievedAt',e->>'retrievedAt',
      'via',case when r.id is null then 'search' end,
      'offsets',case when r.id is null then e->'offsets' end,
      'foundUrl',case when r.id is null then e->>'foundUrl' end)) order by n),'[]') into web
    from jsonb_array_elements(coalesce(route->'webSources','[]')) with ordinality as refs(e,n)
    left join cs_private.reference_sites r on r.bot_id=bot.id and r.id=(e->>'site')::uuid
    where ((r.id is not null) or (not (e ? 'site') and e->>'via'='search' and e->>'foundUrl' ~ '^https?://'))
      and e->>'url' ~ '^https?://' and length(e->>'title')>0 and (e->>'retrievedAt')::timestamptz is not null;
  if jsonb_array_length(web) <> jsonb_array_length(coalesce(route->'webSources','[]')) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot || web,model_route=route-'webSources',
    failure_reason=null,lease=null,lease_until=null where id=job and answer_deadline>clock_timestamp();
  return found;
end $$;
commit;
