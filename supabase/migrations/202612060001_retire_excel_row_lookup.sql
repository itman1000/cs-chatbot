begin;

-- Keep the RPC signature for deployed workers that still send fixture=false.
create or replace function public.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  turn cs_private.turns;
  chat cs_private.conversations;
  bot cs_private.bots;
  candidates jsonb;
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
      else s.body end
  )) order by d.id,s.position),'[]') into candidates
  from cs_private.documents d join cs_private.sections s on s.document_id=d.id and s.revision=d.revision
  left join cs_private.file_imports x on x.document_id=d.id and x.bot_id=d.bot_id
    and x.published_version=d.revision and x.state='published' and lower(right(x.filename,5))='.xlsx'
  where d.bot_id=bot.id and (x.id is null or s.position=1);
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('question',q.question,'answer',q.answer)) order by q.position),'[]')
    into history from (
      select t.question,t.position,case when t.corpus_epoch=bot.corpus_epoch then t.answer end as answer
      from cs_private.turns t where t.conversation_id=chat.id and t.position<turn.position
      and t.status='answered' order by t.position desc limit 8
    ) q;
  return jsonb_build_object('bot',bot.id,'token',turn.lease,'question',turn.question,
    'history',history,'sources',candidates);
end $$;

drop function public.cs_lookup_sheet(uuid,uuid,uuid,jsonb,text);
drop function cs_private.sheet_catalog(uuid,text,jsonb);
drop index cs_private.sections_sheet;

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
  -- A draft prepared by an earlier worker can still be published without reimporting it.
  if lower(right(f.filename,5))='.xlsx' and exists (
    select from jsonb_array_elements(f.sections) i where i ? 'sheetRow'
  ) then
    select jsonb_agg(jsonb_build_object('location',name,'text','回答時にExcel原本を参照します。') order by pos)
      into f.sections from (
        select coalesce(i.val->'sheetRow'->>'sheet',i.val->>'location') as name,min(i.ord) as pos
        from jsonb_array_elements(f.sections) with ordinality as i(val,ord) group by 1
      ) sheets;
  end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,body,sheet_row)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'text',i.val->'sheetRow'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

commit;
