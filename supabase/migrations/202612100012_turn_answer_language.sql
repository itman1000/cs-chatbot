begin;

grant select (answer_language) on cs_private.turns to authenticated;

-- Render each turn with the language selected at admission, including failed turns.
create or replace function cs_private.cs_chat(action text, key_digest text, site_origin text, subject_id text,
    conversation uuid, request_id uuid, question text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  site cs_private.installations;
  chat cs_private.conversations;
  bot cs_private.bots;
  turn cs_private.turns;
  result jsonb;
  operated_at timestamptz;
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
  -- Decide expiry after acquiring the conversation lock, including time spent waiting.
  operated_at := clock_timestamp();
  if action='close' then
    update cs_private.conversations set closed_at=least(operated_at,chat.last_active+chat.idle_timeout)
      where id=conversation and closed_at is null;
    return jsonb_build_object('closed',true);
  end if;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=operated_at then
    raise sqlstate 'PT410' using message='conversation_ended';
  end if;
  if action in ('activity','test_handoff') then
    if action='test_handoff' and (site.origin<>'urn:cs-chatbot:admin-test' or not exists (
      select from cs_private.turns t where t.conversation_id=chat.id
    )) then raise sqlstate 'PT409' using message='question_required'; end if;
    update cs_private.conversations set last_active=greatest(last_active,operated_at) where id=chat.id;
    return jsonb_build_object('remainingMs',extract(epoch from chat.idle_timeout)*1000);
  end if;
  if action='read' then
    perform cs_private.stop_timed_out_answers(null,conversation);
    select coalesce(jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,'answerLanguage',t.answer_language,
      'status',t.status,'answer',t.answer,'sources',t.sources) || jsonb_strip_nulls(jsonb_build_object(
      'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps')) order by position),'[]') into result
      from cs_private.turns t where conversation_id=conversation;
    return jsonb_build_object('conversationId',conversation,'turns',result,'expiresAt',chat.last_active+chat.idle_timeout,
      'remainingMs',ceil(extract(epoch from (chat.last_active+chat.idle_timeout-operated_at))*1000));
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
    update cs_private.conversations set last_active=greatest(last_active,operated_at) where id=conversation;
  end if;
  return jsonb_build_object('jobId',turn.id,'dispatch',new_turn);
end $$;

create or replace function public.cs_admin_conversation(bot uuid, conversation uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('id',c.id,'origin',i.origin,'lastActive',c.last_active,
    'remainingMs',ceil(extract(epoch from (c.last_active+c.idle_timeout-now()))*1000),
    'turns',jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,'answerLanguage',t.answer_language,'status',t.status,
      'answer',t.answer,'sources',t.sources) order by t.position))
    into result from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
    join cs_private.turns t on t.conversation_id=c.id
    where c.id=conversation and i.bot_id=bot
    group by c.id,i.origin;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create or replace function public.cs_admin_handoff(bot uuid,handoff uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  perform cs_private.require_member(auth.uid(),bot);
  select jsonb_build_object('replyTo',h.reply_to,'summary',h.summary,'attemptedSteps',h.attempted_steps,'acceptedAt',h.accepted_at,'expiresAt',h.expires_at,
    'recipient',j.recipient,
    'mailAttempts',(select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'number',a.number,'state',a.state,
      'startedAt',a.started_at,'needsReview',cs_private.mail_needs_review(a,now()),
      'review',case when a.reviewed_by is not null then jsonb_build_object(
        'by',a.reviewed_by,'at',a.finished_at,'evidence',a.review_evidence) end,
      'createdAt',a.created_at,'finishedAt',a.finished_at,'reason',a.reason,'simulated',coalesce(a.account_scope in ('demo','mailpit'),false)) order by a.number desc),'[]')
      from cs_private.handoff_mail_attempts a where a.handoff_id=h.id),
    'handledAt',h.handled_at,'remainingMs',ceil(extract(epoch from (h.expires_at-now()))*1000),
    'turns',(select coalesce(jsonb_agg(
      jsonb_build_object('jobId',t.id,'question',t.question,'answerLanguage',t.answer_language,'answer',t.answer,'sources',t.sources,'status',
        case when t.status in ('pending','working') and (c.closed_at is not null or c.last_active+c.idle_timeout<=now())
          then 'cancelled' else t.status end)
      order by t.position),'[]') from cs_private.turns t where t.conversation_id=h.conversation_id))
    into result from cs_private.handoffs h join cs_private.conversations c on c.id=h.conversation_id
    left join cs_private.handoff_delivery_jobs j on j.handoff_id=h.id
    where h.bot_id=bot and h.id=handoff and h.expires_at>now();
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

commit;
