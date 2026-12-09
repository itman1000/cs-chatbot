begin;

update storage.buckets set allowed_mime_types=array['text/plain',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
  where id='cs-text-originals';
alter table cs_private.file_imports drop constraint file_imports_bytes_check,
  add constraint file_imports_bytes_check check (bytes between 1 and
    case when lower(right(filename,5)) in ('.docx','.xlsx') then 2097152 else 262144 end);

-- Numeric cells stay JSON numbers. Header names, types, units and cell addresses belong to this version.
alter table cs_private.sections add column sheet_row jsonb;
create index sections_sheet on cs_private.sections(document_id,revision,(sheet_row->>'sheet'),position)
  where sheet_row is not null;

create or replace function public.cs_publish_import(actor uuid,bot uuid,job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare f cs_private.file_imports; d cs_private.documents; v integer;
begin
  perform cs_private.require_member(actor,bot);
  select * into f from cs_private.file_imports where id=job and bot_id=bot for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  if f.state='published' then return jsonb_build_object('documentId',f.document_id,'version',f.published_version); end if;
  if f.state<>'review' then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  select * into strict d from cs_private.documents where id=f.document_id and bot_id=bot for update;
  select coalesce(max(s.revision),0) into v from cs_private.sections s where s.document_id=d.id;
  if v<>f.base_version or d.revision is distinct from f.base_pointer then raise sqlstate 'PT409' using message='version_conflict'; end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,body,sheet_row)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'text',i.val->'sheetRow'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

-- The model sees column definitions and text conditions mentioned by the caller. Prices are available only through lookup.
create function cs_private.sheet_catalog(bot uuid, question text, prior jsonb) returns jsonb
language sql stable set search_path='' as $$
  with heads as (
    select distinct on (s.document_id,s.sheet_row->>'sheet') s.*
    from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
    where d.bot_id=bot and s.sheet_row is not null
    order by s.document_id,s.sheet_row->>'sheet',s.position
  ), catalog as (
    select h.id,h.title,h.sheet_row->>'sheet' as name,h.sheet_row->'columns' as columns,
      h.revision,coalesce(m.hints,'[]') as hints,
      (case when strpos(question,h.title)>0 or strpos(question,h.sheet_row->>'sheet')>0 then 4 else 0 end
       + case when prior->>'table'=h.id::text then 2 else 0 end
       + case when m.hints is not null then 1 else 0 end) as priority
    from heads h left join lateral (
      select jsonb_agg(to_jsonb(distinct_vals)) hints from (
        select distinct c->>'key' as key,s.sheet_row->'values'->>(c->>'key') as value
        from cs_private.sections s cross join lateral jsonb_array_elements(h.sheet_row->'columns') c
        where s.document_id=h.document_id and s.revision=h.revision and s.sheet_row->>'sheet'=h.sheet_row->>'sheet'
          and c->>'type'='text' and c->>'role'='condition'
          and strpos(lower(normalize(question,NFKC)),lower(normalize(s.sheet_row->'values'->>(c->>'key'),NFKC)))>0
        order by 1,2 limit 32
      ) distinct_vals
    ) m on true
    order by priority desc,h.title,name,h.id limit 12
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'title',title,'name',name,'columns',columns,
    'version',revision,'hints',hints) order by priority desc,title,name,id),'[]') from catalog;
$$;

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
  select t.model_route into prior_lookup from cs_private.turns t where t.conversation_id=chat.id
    and t.position=turn.position-1 and t.model_route->>'outcome'='clarify_table';
  return jsonb_build_object('tables',cs_private.sheet_catalog(bot.id,turn.question,prior_lookup),
    'priorLookup',prior_lookup,'token',turn.lease,'question',turn.question,'previousQuestions',earlier_questions,'sources',candidates);
end $$;

create function public.cs_lookup_sheet(job uuid, token uuid, sheet_id uuid, filters jsonb, tier_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare head cs_private.sections; col jsonb; missing jsonb := '[]'; matches jsonb; exact_filters jsonb;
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
  if jsonb_array_length(missing)>0 then return jsonb_build_object('status','missing','columns',missing); end if;

  exact_filters := case when tier_key is null then filters else filters-tier_key end;
  with candidates as (
    select s.id,s.body,s.title,s.location,s.revision,
      case when tier_key is not null then (s.sheet_row->'values'->>tier_key)::numeric end as ceiling
    from cs_private.sections s where s.document_id=head.document_id and s.revision=head.revision
      and s.sheet_row->>'sheet'=head.sheet_row->>'sheet' and s.sheet_row->'values' @> exact_filters
      and (tier_key is null or (s.sheet_row->'values'->>tier_key)::numeric >= (filters->>tier_key)::numeric)
  ), best as (
    select * from candidates where tier_key is null or ceiling=(select min(ceiling) from candidates) limit 2
  ) select coalesce(jsonb_agg(jsonb_build_object('id',id,'text',body,'location',location,'title',title,'version',revision)),'[]')
    into matches from best;
  if jsonb_array_length(matches)=0 then return jsonb_build_object('status','none'); end if;
  if jsonb_array_length(matches)>1 then return jsonb_build_object('status','ambiguous'); end if;
  return jsonb_build_object('status','matched','source',matches->0);
end $$;

revoke all on function cs_private.sheet_catalog(uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.cs_lookup_sheet(uuid,uuid,uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.cs_lookup_sheet(uuid,uuid,uuid,jsonb,text) to service_role;
create or replace function public.cs_admin_documents(bot uuid, document uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists (select from cs_private.bots where id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',s.body)
       else jsonb_build_object('importId',(select f.id from cs_private.file_imports f
         where f.document_id=d.id and f.published_version=s.revision),
         'sections',(select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('location',x.location,'text',x.body,'sheetRow',x.sheet_row)) order by x.position)
         from cs_private.sections x where x.document_id=d.id and x.revision=s.revision)) end
    order by s.title,d.id), '[]') into result
  from cs_private.documents d
  cross join lateral (select x.title,x.revision,x.body from cs_private.sections x
    where x.document_id=d.id order by x.revision desc limit 1) s
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

commit;
