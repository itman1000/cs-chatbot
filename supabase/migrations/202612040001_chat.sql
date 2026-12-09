begin;

-- Only the Edge Function and the queue consumer may call the public RPCs.
create schema cs_private;
revoke all on schema cs_private from public, anon, authenticated;

create table cs_private.bots (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 100),
  idle_timeout interval not null default interval '30 minutes' check (idle_timeout > interval '0')
);

create table cs_private.bot_members (
  bot_id uuid references cs_private.bots on delete cascade,
  user_id uuid references auth.users on delete cascade,
  primary key (bot_id, user_id)
);

create table cs_private.installations (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references cs_private.bots,
  origin text not null,
  key_hash text not null unique,
  revoked_at timestamptz
);

create table cs_private.documents (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references cs_private.bots,
  revision integer not null default 0
);

-- Each direct-text input is one section; publication switches the revision atomically.
create table cs_private.sections (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references cs_private.documents,
  revision integer not null,
  title text not null check (length(trim(title)) between 1 and 120),
  body text not null check (length(trim(body)) between 1 and 4000),
  unique (document_id, revision)
);

create table cs_private.conversations (
  id uuid primary key default gen_random_uuid(),
  installation_id uuid not null references cs_private.installations,
  subject text not null check (length(subject) between 1 and 160),
  created_at timestamptz not null default now(),
  last_active timestamptz not null default now(),
  closed_at timestamptz
);
create index on cs_private.conversations(installation_id, subject, created_at);
create index on cs_private.conversations(last_active) where closed_at is null;

-- A turn owns its question, single answer and dispatch record in one row.
create table cs_private.turns (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references cs_private.conversations on delete cascade,
  request_id uuid not null,
  position integer not null,
  question text not null check (length(trim(question)) between 1 and 4000),
  status text not null default 'pending' check (status in ('pending','working','answered','failed','cancelled')),
  dispatched_at timestamptz,
  attempts integer not null default 0,
  lease uuid,
  lease_until timestamptz,
  answer text,
  sources jsonb not null default '[]',
  model_route jsonb,
  failure_reason text,
  created_at timestamptz not null default now(),
  unique (conversation_id, request_id),
  unique (conversation_id, position)
);
create index on cs_private.turns(created_at) where status in ('pending','working');

alter table cs_private.bots enable row level security;
alter table cs_private.bot_members enable row level security;
alter table cs_private.installations enable row level security;
alter table cs_private.documents enable row level security;
alter table cs_private.sections enable row level security;
alter table cs_private.conversations enable row level security;
alter table cs_private.turns enable row level security;

create function public.cs_create_bot(actor uuid, bot_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare new_id uuid;
begin
  insert into cs_private.bots(name) values(bot_name) returning id into new_id;
  insert into cs_private.bot_members values(new_id,actor);
  return new_id;
end $$;

create function cs_private.require_member(actor uuid, bot uuid) returns void
language plpgsql set search_path = '' as $$
begin
  if not exists(select from cs_private.bot_members where bot_id=bot and user_id=actor) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
end $$;

create function public.cs_install(actor uuid, bot uuid, site_origin text, key_digest text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare new_id uuid;
begin
  perform cs_private.require_member(actor,bot);
  insert into cs_private.installations(bot_id,origin,key_hash)
    values(bot,site_origin,key_digest) returning id into new_id;
  return new_id;
end $$;

create function public.cs_publish(actor uuid, bot uuid, document uuid, expected_revision integer, title text, body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare revision_no integer;
begin
  perform cs_private.require_member(actor,bot);
  if document is null then
    insert into cs_private.documents(bot_id) values(bot) returning id into document;
  end if;
  update cs_private.documents d set revision=d.revision+1 where id=document and bot_id=bot and revision=expected_revision
    returning revision into revision_no;
  if not found then raise sqlstate 'PT409' using message='version_conflict'; end if;
  insert into cs_private.sections(document_id,revision,title,body) values(document,revision_no,title,body);
  return jsonb_build_object('documentId',document,'version',revision_no);
end $$;

create function public.cs_chat(action text, key_digest text, site_origin text, subject_id text,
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
    update cs_private.conversations set closed_at=least(now(),chat.last_active+bot.idle_timeout)
      where id=conversation and closed_at is null;
    return jsonb_build_object('closed',true);
  end if;
  if chat.closed_at is not null or chat.last_active+bot.idle_timeout<=now() then
    raise sqlstate 'PT410' using message='conversation_ended';
  end if;
  if action='read' then
    select coalesce(jsonb_agg(jsonb_build_object('jobId',t.id,'question',t.question,
      'status',t.status,'answer',t.answer,'sources',t.sources) order by position),'[]') into result
      from cs_private.turns t where conversation_id=conversation;
    return jsonb_build_object('conversationId',conversation,'turns',result,'expiresAt',chat.last_active+bot.idle_timeout,
      'remainingMs',ceil(extract(epoch from (chat.last_active+bot.idle_timeout-now()))*1000));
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

-- Claim and completion use a fencing token. A worker returning after lease expiry
-- cannot overwrite a result from the next worker.
create function public.cs_claim(job uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
  earlier_questions jsonb;
  query_text text;
begin
  select * into turn from cs_private.turns where id=job for update;
  if not found or turn.status not in ('pending','working') then return null; end if;
  if turn.lease_until>now() then return null; end if;
  select * into strict chat from cs_private.conversations where id=turn.conversation_id;
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+bot.idle_timeout<=now() then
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
  update cs_private.turns set status='working',attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into turn;

  -- The first increment supports short, directly published text. Lexical pairs
  -- retain Japanese product terms without requiring a language-specific tokenizer.
  select coalesce(jsonb_agg(q.question order by q.position),'[]') into earlier_questions from (
    select t.question,t.position from cs_private.turns t where t.conversation_id=chat.id
      and t.position<turn.position order by t.position desc limit 2
  ) q;
  query_text := lower(left(turn.question,300) || ' ' || left(coalesce(earlier_questions->>-1,''),100));
  with grams as (
    select distinct substr(query_text,n,2) as gram
    from generate_series(1,greatest(length(query_text)-1,0)) n
    where substr(query_text,n,2) !~ '[[:space:][:punct:]]'
  ), ranked as (
    select s.id,s.title,s.body,s.revision,count(*) as hits
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    join grams g on strpos(lower(s.title || ' ' || s.body),g.gram)>0
    where d.bot_id=bot.id group by s.id order by hits desc,s.id limit 4
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'title',title,'text',body,'version',revision)
    order by hits desc,id),'[]') into candidates from ranked;
  return jsonb_build_object('token',turn.lease,'question',turn.question,'previousQuestions',earlier_questions,'sources',candidates);
end $$;

create function public.cs_complete(job uuid, token uuid, body text, cited uuid[], route jsonb) returns boolean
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
  select b.* into strict bot from cs_private.bots b join cs_private.installations i on b.id=i.bot_id where i.id=chat.installation_id;
  if chat.closed_at is not null or chat.last_active+bot.idle_timeout<=now() then
    update cs_private.turns set status='cancelled',lease=null,lease_until=null where id=job;
    return false;
  end if;
  -- Hold the publication row until commit so a concurrent revision cannot slip
  -- between the current-version check and saving the answer.
  perform 1 from cs_private.documents d join cs_private.sections s on s.document_id=d.id
    where s.id=any(cited) order by d.id for share of d;
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location','本文')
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

create function public.cs_retry(job uuid, token uuid) returns void
language sql security definer set search_path = '' as $$
  update cs_private.turns set status=case when attempts>=5 then 'failed' else 'pending' end,
    failure_reason='answer_processing_error',lease=null,lease_until=null
    where id=job and lease=token and status='working';
$$;

create function public.cs_dead_letter(job uuid) returns void
language sql security definer set search_path = '' as $$
  update cs_private.turns set status='failed',failure_reason='queue_retry_limit',lease=null,lease_until=null
    where id=job and (status='pending' or (status='working' and lease_until<=now()));
$$;

create function public.cs_mark_dispatched(jobs uuid[]) returns void
language sql security definer set search_path = '' as $$
  update cs_private.turns set dispatched_at=now() where id=any(jobs) and status='pending';
$$;

create function public.cs_maintenance() returns setof uuid
language plpgsql security definer set search_path = '' as $$
begin
  update cs_private.conversations c set closed_at=c.last_active+b.idle_timeout
    from cs_private.installations i join cs_private.bots b on b.id=i.bot_id
    where c.installation_id=i.id and c.closed_at is null and c.last_active+b.idle_timeout<=now();
  -- In this migration all conversations are ordinary conversations. A handoff
  -- migration must replace this predicate before accepting the first handoff.
  delete from cs_private.conversations where closed_at<=now()-interval '1 minute';
  return query select t.id from cs_private.turns t where
    (t.status='pending' and (t.dispatched_at is null or t.dispatched_at<now()-interval '5 minutes'))
    or (t.status='working' and t.lease_until<=now())
    order by t.created_at limit 100;
end $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in ('cs_create_bot','cs_install','cs_publish','cs_chat',
      'cs_claim','cs_complete','cs_retry','cs_dead_letter','cs_mark_dispatched','cs_maintenance')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
commit;
