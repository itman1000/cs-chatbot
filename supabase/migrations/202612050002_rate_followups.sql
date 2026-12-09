begin;

create or replace function public.cs_claim(job uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
  earlier_questions jsonb;
  prior_lookup jsonb;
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

  -- Rank current sections by matches in the document title, heading path and body.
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
    select s.id,s.title,s.body,s.location,s.revision,count(*) as hits
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    join grams g on strpos(lower(s.title || ' ' || s.location || ' ' || s.body),g.gram)>0
    where d.bot_id=bot.id and s.sheet_row is null group by s.id order by hits desc,s.id limit 4
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'title',title,'text',body,'location',location,'version',revision)
    order by hits desc,id),'[]') into candidates from ranked;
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
  return jsonb_build_object('tables',cs_private.sheet_catalog(bot.id,turn.question,prior_lookup),
    'priorLookup',prior_lookup,'token',turn.lease,'question',turn.question,'previousQuestions',earlier_questions,'sources',candidates);
end $$;

create or replace function public.cs_lookup_sheet(job uuid, token uuid, sheet_id uuid, filters jsonb, tier_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare head cs_private.sections; col jsonb; missing jsonb := '[]'; exact_filters jsonb;
  hits cs_private.sections[]; hit cs_private.sections; per_parcel boolean; no_destination boolean; qty numeric;
begin
  select s.* into head from cs_private.turns t
    join cs_private.conversations c on c.id=t.conversation_id
    join cs_private.installations i on i.id=c.installation_id
    join cs_private.documents d on d.bot_id=i.bot_id
    join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where t.id=job and t.status='working' and t.lease=token and t.lease_until>now()
      and c.closed_at is null and s.id=sheet_id and s.sheet_row is not null;
  if not found then return jsonb_build_object('status','stale'); end if;
  if jsonb_typeof(filters) is distinct from 'object' then raise exception 'invalid_sheet_filter'; end if;
  exact_filters := filters;
  for col in select value from jsonb_array_elements(head.sheet_row->'columns') loop
    if col->>'role'='price' then continue; end if;
    if filters ? (col->>'key') then
      if jsonb_typeof(filters->(col->>'key')) <> (case when col->>'type'='number' then 'number' else 'string' end) then
        raise exception 'invalid_sheet_filter'; end if;
      exact_filters := exact_filters - (col->>'key');
    else missing := missing || jsonb_build_array(col->>'name'); end if;
  end loop;
  if exact_filters<>'{}' then raise exception 'invalid_sheet_filter'; end if;
  if tier_key is not null and not exists (select from jsonb_array_elements(head.sheet_row->'columns') c
    where c->>'key'=tier_key and c->>'role'='upper' and filters ? tier_key) then raise exception 'invalid_sheet_filter'; end if;
  per_parcel := head.sheet_row ? 'pdf';
  if per_parcel and filters ? 'quantity' then
    qty := (filters->>'quantity')::numeric;
    if qty < 1 or qty <> trunc(qty) or qty > 9007199254740991 then
      return jsonb_build_object('status','invalid_quantity');
    end if;
  end if;
  no_destination := per_parcel and not (filters ? 'destination') and jsonb_array_length(missing)=1;
  if jsonb_array_length(missing)>0 and not no_destination then
    return jsonb_build_object('status','missing','columns',missing);
  end if;
  exact_filters := case when tier_key is null then filters else filters-tier_key end;
  -- A published PDF row is a quote for one parcel, including any confirmed per-parcel surcharge.
  if per_parcel then exact_filters := jsonb_set(exact_filters,'{quantity}','1'); end if;
  with candidates as (
    select s as section, case when tier_key is not null then (s.sheet_row->'values'->>tier_key)::numeric end as ceiling
    from cs_private.sections s where s.document_id=head.document_id and s.revision=head.revision
      and s.sheet_row->>'sheet'=head.sheet_row->>'sheet' and s.sheet_row->'values' @> exact_filters
      and (tier_key is null or (s.sheet_row->'values'->>tier_key)::numeric >= (filters->>tier_key)::numeric)
  ), best as (
    select section from candidates where tier_key is null or ceiling=(select min(ceiling) from candidates) limit 3
  ) select array_agg(section) into hits from best;
  if hits is null then return jsonb_build_object('status','none'); end if;
  hit := hits[1];
  if no_destination then
    -- Both destinations are emitted for each PDF row. Only an explicitly unconditional row
    -- is usable without the destination; two different rows or an unresolved footnote are insufficient.
    if cardinality(hits)<>2 or hit.sheet_row->'row' is distinct from (hits[2]).sheet_row->'row'
        or hit.sheet_row->'pdf'->>'note' is distinct from 'なし' then
      return jsonb_build_object('status','missing','columns',missing);
    end if;
  elsif cardinality(hits)>1 then return jsonb_build_object('status','ambiguous'); end if;
  return jsonb_build_object('status','matched','source',jsonb_build_object('id',hit.id,'text',hit.body,
      'location',hit.location,'title',hit.title,'version',hit.revision))
    || case when per_parcel then jsonb_build_object('unitYen',hit.sheet_row->'values'->'price',
      'commonDestination',no_destination) else '{}'::jsonb end;
end $$;

commit;
