begin;

alter table cs_private.handoff_mail_attempts
  add column reviewed_by uuid,
  add column review_evidence text,
  add constraint handoff_mail_review_complete check (
    (reviewed_by is null and review_evidence is null) or
    (reviewed_by is not null and review_evidence is not null and finished_at is not null and state in ('sent','failed'))
  );

create function cs_private.mail_retry_until(started timestamptz) returns timestamptz
language sql stable strict set search_path='' as $$
  select started + interval '23 hours 55 minutes';
$$;

create function cs_private.mail_needs_review(a cs_private.handoff_mail_attempts, as_of timestamptz) returns boolean
language sql stable set search_path='' as $$
  select a.state='checking' and a.started_at is not null and cs_private.mail_retry_until(a.started_at)<=as_of
    and (a.lease_until is null or a.lease_until<=as_of);
$$;

revoke all on function cs_private.mail_retry_until(timestamptz),
  cs_private.mail_needs_review(cs_private.handoff_mail_attempts,timestamptz) from public,anon,authenticated;

create or replace function public.cs_mail_due() returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(id),'[]') from (
    select a.id from cs_private.handoff_mail_attempts a join cs_private.handoffs h on h.id=a.handoff_id
    where a.state in ('pending','checking') and h.expires_at>now() and a.next_try<=now()
      and (a.started_at is null or cs_private.mail_retry_until(a.started_at)>now())
      and (a.lease_until is null or a.lease_until<=now())
      and (a.dispatched_at is null or a.dispatched_at<now()-interval '5 minutes')
    order by a.next_try,a.id limit 100
  ) due;
$$;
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
  deadline := least(h.expires_at,cs_private.mail_retry_until(coalesce(a.started_at,started)),started+interval '1 minute');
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
      'tags',jsonb_build_array(jsonb_build_object('name','attempt_id','value',a.id)),
      'subject','サポート窓口に新しい相談が届きました','text',body_text)::text;
  end if;
  a.lease := gen_random_uuid();
  update cs_private.handoff_mail_attempts set started_at=coalesce(started_at,started),state='checking',
    account_scope=scope,payload=a.payload,lease=a.lease,lease_until=started+interval '1 minute'
    where id=job;
  return jsonb_build_object('token',a.lease,'payload',a.payload,'firstSend',first_send,
    'remainingMs',floor(extract(epoch from (deadline-clock_timestamp()))*1000));
end $$;

-- Manual review records a provider result on the original attempt. Only the
-- separate retry operation can create another attempt and enqueue a delivery.
create function public.cs_reconcile_handoff_mail(actor uuid,bot uuid,handoff uuid,attempt uuid,outcome text,evidence text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  a cs_private.handoff_mail_attempts;
  deadline timestamptz;
  checked_at timestamptz;
  new_state text;
begin
  perform cs_private.require_member(actor,bot);
  select h.expires_at into deadline from cs_private.handoffs h where h.id=handoff and h.bot_id=bot for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  select * into a from cs_private.handoff_mail_attempts where handoff_id=handoff order by number desc limit 1 for update;
  checked_at := clock_timestamp();
  if deadline<=checked_at then raise sqlstate 'PT404' using message='not_found'; end if;
  if a.id is null or a.id is distinct from attempt then raise sqlstate 'PT409' using message='mail_review_unavailable'; end if;
  new_state := case outcome when 'accepted' then 'sent' when 'not_accepted' then 'failed' end;
  evidence := btrim(evidence);
  if new_state is null or evidence is null or length(evidence) not between 1 and 300 or evidence !~ '[^[:space:]]' then
    raise sqlstate 'PT400' using message='invalid_mail_review';
  end if;
  if a.reviewed_by=actor and a.state=new_state and a.review_evidence=evidence then return true; end if;
  if not cs_private.mail_needs_review(a,checked_at) then raise sqlstate 'PT409' using message='mail_review_unavailable'; end if;

  update cs_private.handoff_mail_attempts set state=new_state,finished_at=checked_at,reviewed_by=actor,review_evidence=evidence,
    reason=case when new_state='failed' then 'confirmed_not_accepted' end,lease=null,lease_until=null where id=a.id;
  return true;
end $$;

revoke all on function public.cs_reconcile_handoff_mail(uuid,uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.cs_reconcile_handoff_mail(uuid,uuid,uuid,uuid,text,text) to service_role;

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
      jsonb_build_object('jobId',t.id,'question',t.question,'answer',t.answer,'sources',t.sources,'status',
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
