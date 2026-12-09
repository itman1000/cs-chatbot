begin;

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
    'id',s.id,'documentId',d.id,'title',s.title,'version',s.revision,'location',case when x.id is null then s.location else 'Excel原本' end,
    'workbook',case when x.id is not null then jsonb_build_object('importId',x.id,'size',x.bytes,'sha256',x.sha256) end,
    -- Earlier imports kept the source row and the footnote excerpt in JSON.
    -- A historical confirmed/corrected price already has its published wording in s.body.
    'text',case when x.id is not null then '' when s.sheet_row ? 'pdf' and not (s.sheet_row->'values' ? 'price') then
      concat_ws(' ', s.sheet_row->'pdf'->>'region', s.sheet_row->'pdf'->>'contract',
        '基本送料（税込・1個あたり）', (s.sheet_row->'pdf'->>'baseYen') || '円',
        '注記：' || case s.sheet_row->'pdf'->>'note' when '適用先が未確認' then '表に対応する注番号の記載なし' else s.sheet_row->'pdf'->>'note' end,
        (select string_agg('p.' || (e->>'page') || ' ' || regexp_replace(e->>'excerpt', '^OCRの読取候補（原本との照合が必要）\n', ''), E'\n' order by n)
         from jsonb_array_elements(s.sheet_row->'pdf'->'evidence') with ordinality notes(e,n)
         where not coalesce((e->>'imageOnly')::boolean,false)
           or (e->>'excerpt') like E'OCRの読取候補（原本との照合が必要）\n%'))
      else s.body end,
    'sheetRow',case when x.id is null and s.sheet_row is not null and not (s.sheet_row ? 'pdf') then s.sheet_row end
  )) order by d.id,s.position),'[]') into candidates
  from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
  left join cs_private.file_imports x on not fixture and x.document_id=d.id and x.bot_id=d.bot_id
    and x.published_version=d.revision and x.state='published' and lower(right(x.filename,5))='.xlsx'
  where d.bot_id=bot.id and (x.id is null or s.position=1);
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
  select coalesce(jsonb_agg(jsonb_build_object('title',s.title,'version',s.revision,'location',
    coalesce(route->'workbookLocations'->>s.id::text,s.location))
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

-- The accessible contents of existing published XLSX revisions change from rows to complete workbooks.
update cs_private.bots b set corpus_epoch=corpus_epoch+1 where exists (
  select from cs_private.documents d join cs_private.file_imports f
    on f.document_id=d.id and f.published_version=d.revision and f.bot_id=d.bot_id
    where d.bot_id=b.id and f.state='published' and lower(right(f.filename,5))='.xlsx'
);
commit;
