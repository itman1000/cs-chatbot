begin;

-- Existing conversations keep the same deadlines they had before this migration.
alter table cs_private.bots
  add column ordinary_retention_minutes integer not null default 1 check (ordinary_retention_minutes>=0),
  add column settings_version integer not null default 1;
alter table cs_private.conversations
  add column idle_timeout interval,
  add column ordinary_retention_minutes integer not null default 1 check (ordinary_retention_minutes>=0);
update cs_private.conversations c set idle_timeout=b.idle_timeout
  from cs_private.installations i join cs_private.bots b on b.id=i.bot_id where c.installation_id=i.id;
alter table cs_private.conversations alter column idle_timeout set not null;
grant select (idle_timeout) on cs_private.conversations to authenticated;

create function cs_private.capture_chat_settings() returns trigger
language plpgsql set search_path='' as $$
begin
  select b.idle_timeout,b.ordinary_retention_minutes into strict new.idle_timeout,new.ordinary_retention_minutes
    from cs_private.installations i join cs_private.bots b on b.id=i.bot_id
    where i.id=new.installation_id for share of b;
  return new;
end $$;
create trigger capture_chat_settings before insert on cs_private.conversations
  for each row execute function cs_private.capture_chat_settings();

create function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version)
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b
    set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
      ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
      settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;

revoke all on function public.cs_admin_chat_settings(uuid),public.cs_update_chat_settings(uuid,uuid,integer,integer,integer)
  from public,anon,authenticated;
grant execute on function public.cs_admin_chat_settings(uuid) to authenticated;
grant execute on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer) to service_role;

-- All access paths, including late worker results and the admin inbox, use the
-- timeout captured when this conversation started.
alter policy member_active_conversations on cs_private.conversations using (
  closed_at is null and last_active+idle_timeout>now() and exists (
    select 1 from cs_private.installations i where i.id=conversations.installation_id and i.revoked_at is null
  )
);


create or replace function public.cs_chat(action text, key_digest text, site_origin text, subject_id text,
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

create or replace function public.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
  earlier_questions jsonb;
  prior_lookup jsonb;
  history jsonb;
begin
  select * into turn from cs_private.turns where id=job for update;
  if not found or turn.status not in ('pending','working') then return null; end if;
  if turn.lease_until>now() then return null; end if;
  select * into strict chat from cs_private.conversations where id=turn.conversation_id;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+chat.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return null;
  end if;
  if exists(select from cs_private.turns where conversation_id=chat.id and position<turn.position
      and status in ('pending','working')) then
    update cs_private.turns set dispatched_at=null where id=job;
    return null;
  end if;
  if turn.attempts>=5 then
    update cs_private.turns set status='failed',failure_reason=coalesce(failure_reason,'retry_limit'),lease=null,lease_until=null where id=job;
    return null;
  end if;
  update cs_private.turns set status='working',corpus_epoch=bot.corpus_epoch,attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into turn;


  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',s.id,'documentId',d.id,'title',s.title,'version',s.revision,'location',s.location,
    -- Earlier imports kept the source row and the footnote excerpt in JSON.
    -- A historical confirmed/corrected price already has its published wording in s.body.
    'text',case when s.sheet_row ? 'pdf' and not (s.sheet_row->'values' ? 'price') then
      concat_ws(' ', s.sheet_row->'pdf'->>'region', s.sheet_row->'pdf'->>'contract',
        '基本送料（税込・1個あたり）', (s.sheet_row->'pdf'->>'baseYen') || '円',
        '注記：' || case s.sheet_row->'pdf'->>'note' when '適用先が未確認' then '表に対応する注番号の記載なし' else s.sheet_row->'pdf'->>'note' end,
        (select string_agg('p.' || (e->>'page') || ' ' || regexp_replace(e->>'excerpt', '^OCRの読取候補（原本との照合が必要）\n', ''), E'\n' order by n)
         from jsonb_array_elements(s.sheet_row->'pdf'->'evidence') with ordinality notes(e,n)
         where not coalesce((e->>'imageOnly')::boolean,false)
           or (e->>'excerpt') like E'OCRの読取候補（原本との照合が必要）\n%'))
      else s.body end,
    'sheetRow',case when s.sheet_row is not null and not (s.sheet_row ? 'pdf') then s.sheet_row end
  )) order by d.id,s.position),'[]') into candidates
  from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
  where d.bot_id=bot.id;
  select coalesce(jsonb_agg(q.question order by q.position),'[]'),
    coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('question',q.question,'answer',q.answer)) order by q.position),'[]')
    into earlier_questions,history from (
      select t.question,t.position,case when t.corpus_epoch=bot.corpus_epoch then t.answer end as answer
      from cs_private.turns t where t.conversation_id=chat.id and t.position<turn.position
      and t.status='answered' order by t.position desc limit 8
    ) q;
  if fixture then
  -- Carry only the user's conditions into the immediately following turn. Resolve the
  -- logical table against the currently published revision, including after a price change.
  select jsonb_build_object('table',head.id,'filters',t.model_route->'filters',
    'tierKey',t.model_route->'tierKey','outcome',t.model_route->>'outcome') into prior_lookup
  from cs_private.turns t join cs_private.sections old on old.id=(t.model_route->>'table')::uuid
  join cs_private.documents d on d.id=old.document_id and d.bot_id=bot.id
  cross join lateral (
    select s.id,s.sheet_row from cs_private.sections s where s.document_id=d.id and s.revision=d.revision
      and s.sheet_row->>'sheet'=old.sheet_row->>'sheet' order by s.position limit 1
  ) head
  where t.conversation_id=chat.id and t.position=turn.position-1 and t.status='answered'
    and t.model_route->>'outcome' in ('clarify_table','lookup_matched')
    and head.sheet_row->'columns'=old.sheet_row->'columns';
  end if;
  return jsonb_build_object('bot',bot.id,'token',turn.lease,'question',turn.question,
    'previousQuestions',earlier_questions,'history',history,'sources',candidates,
    'tables',case when fixture then cs_private.sheet_catalog(bot.id,turn.question,prior_lookup) else '[]'::jsonb end,
    'priorLookup',prior_lookup);
end $$;

create or replace function public.cs_complete(job uuid, token uuid, body text, cited uuid[], route jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  snapshot jsonb;
begin
  select c.* into chat from cs_private.conversations c join cs_private.turns t on t.conversation_id=c.id
    where t.id=job for update of c;
  if not found then return false; end if;
  select * into turn from cs_private.turns where id=job and status='working' and lease=token and lease_until>now() for update;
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
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',s.location)
    order by s.id),'[]') into snapshot
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot.id and s.id=any(cited);
  if jsonb_array_length(snapshot)<>cardinality(cited) then
    update cs_private.turns set status='pending',lease=null,lease_until=null,dispatched_at=null where id=job;
    return false;
  end if;
  update cs_private.turns set status='answered',answer=body,sources=snapshot,model_route=route,
    failure_reason=null,lease=null,lease_until=null where id=job;
  return true;
end $$;

create or replace function public.cs_admin_conversation(bot uuid, conversation uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('id',c.id,'origin',i.origin,'lastActive',c.last_active,
    'remainingMs',ceil(extract(epoch from (c.last_active+c.idle_timeout-now()))*1000),
    'turns',jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,'status',t.status,
      'answer',t.answer,'sources',t.sources) order by t.position))
    into result from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
    join cs_private.turns t on t.conversation_id=c.id
    where c.id=conversation and i.bot_id=bot
    group by c.id,i.origin;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

create or replace function public.cs_admin_conversations(bot uuid, before_time numeric, before_id uuid,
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
      select c.id,c.created_at,c.last_active,i.origin,c.last_active+c.idle_timeout as expires,
        left(latest.question,100) as preview,latest.position,latest.status
      from cs_private.installations i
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

create or replace function public.cs_maintenance() returns setof uuid
language plpgsql security definer set search_path = '' as $$
begin
  update cs_private.conversations c set closed_at=c.last_active+c.idle_timeout
    where c.closed_at is null and c.last_active+c.idle_timeout<=now();
  -- Ordinary chats are no longer visible once closed. Cancel unfinished jobs
  -- while awaiting deletion; a later handoff implementation must exempt its retained chats.
  update cs_private.turns t set status='cancelled',lease=null,lease_until=null
    from cs_private.conversations c where c.id=t.conversation_id and c.closed_at is not null
      and t.status in ('pending','working');
  delete from cs_private.conversations c where c.closed_at is not null
    and c.closed_at+make_interval(mins=>c.ordinary_retention_minutes)<=now();
  return query select t.id from cs_private.turns t where
    (t.status='pending' and (t.dispatched_at is null or t.dispatched_at<now()-interval '5 minutes'))
    or (t.status='working' and t.lease_until<=now())
    order by t.created_at limit 100;
end $$;

commit;
