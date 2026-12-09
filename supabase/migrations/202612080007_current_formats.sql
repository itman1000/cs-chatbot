begin;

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
  -- A draft may replace the same base version once the operator has resumed it.
  -- While stopped, only a draft reserved during this particular stop may publish.
  if v<>f.base_version or (d.revision is null and (f.base_pointer is not null or f.base_stop_id is distinct from (
    select i.stop_id from cs_private.file_imports i where i.document_id=d.id and i.published_version=v
  ))) then raise sqlstate 'PT409' using message='version_conflict'; end if;
  v:=v+1;
  insert into cs_private.sections(document_id,revision,position,title,location,body)
    select d.id,v,i.ord,f.title,i.val->>'location',i.val->>'text'
    from jsonb_array_elements(f.sections) with ordinality as i(val,ord);
  if not found then raise sqlstate 'PT409' using message='import_not_ready'; end if;
  update cs_private.documents set revision=v where id=d.id;
  update cs_private.file_imports set state='published',published_version=v,sections=null where id=job;
  return jsonb_build_object('documentId',d.id,'version',v);
end $$;

create or replace function public.cs_admin_imports(bot uuid, job uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'documentId',f.document_id,'title',f.title,
    'filename',f.filename,'size',f.bytes,'version',f.base_version+1,'status',f.state,'error',f.error)
    || case
      when job is null then '{}'::jsonb
      when include_file_content then jsonb_build_object('sections',f.sections)
      when lower(right(f.filename,5))='.xlsx' and f.state='review' then jsonb_build_object('sheetNames',(
        select jsonb_agg(part->>'location' order by pos)
        from jsonb_array_elements(f.sections) with ordinality parts(part,pos)))
      else '{}'::jsonb end
    order by f.created_at desc,f.id),'[]') into result
  from cs_private.file_imports f where f.bot_id=bot and ((job is null and f.state<>'published') or f.id=job);
  if job is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create or replace function public.cs_admin_documents(bot uuid, document uuid, include_file_content boolean) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  if not exists(select from cs_private.bots where id=bot) then raise sqlstate 'PT404' using message='not_found'; end if;
  select coalesce(jsonb_agg(
    jsonb_build_object('id',d.id,'kind',d.kind,'title',s.title,'version',s.revision,'published',d.revision is not null)
    || case when document is null then '{}'::jsonb when d.kind='direct' then jsonb_build_object('text',s.direct_source)
       else jsonb_build_object('importId',f.id,'filename',f.filename,'stopId',f.stop_id) end
    || case
      when document is null then '{}'::jsonb
      when d.kind='direct' or include_file_content then jsonb_build_object('sections',(
        select jsonb_agg(jsonb_build_object('location',x.location,'text',x.body) order by x.position)
        from cs_private.sections x where x.document_id=d.id and x.revision=s.revision))
      when lower(right(f.filename,5))='.xlsx' then jsonb_build_object('sheetNames',(
        select jsonb_agg(x.location order by x.position) from cs_private.sections x
        where x.document_id=d.id and x.revision=s.revision))
      else '{}'::jsonb end
    order by s.title,d.id),'[]') into result
  from cs_private.documents d
  join lateral (select x.title,x.revision,x.direct_source from cs_private.sections x
    where x.document_id=d.id order by x.revision desc,x.position limit 1) s on true
  left join cs_private.file_imports f on document is not null and f.document_id=d.id and f.published_version=s.revision
  where d.bot_id=bot and (document is null or d.id=document);
  if document is null then return result; end if;
  if jsonb_array_length(result)=0 then raise sqlstate 'PT404' using message='not_found'; end if;
  return result->0;
end $$;

create or replace function cs_private.cs_claim(job uuid, fixture boolean default false) returns jsonb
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
    'text',case when x.id is not null then '' else s.body end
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

create or replace function public.cs_queue_import(actor uuid,bot uuid,job uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.file_imports set state='queued',attempts=0,sent_at=null,error=null where id=job and bot_id=bot
    and (state='uploading' or (state='failed' and error in (
      'storage_unavailable','retry_limit','pdf_ocr_unavailable','pdf_ocr_incomplete','invalid_pdf_ocr','pdf_page_unreadable',
      'image_ocr_disabled','image_ocr_unavailable','image_ocr_incomplete','invalid_image_ocr')));
  return found;
end $$;

create or replace function public.cs_chat(action text,key_digest text,site_origin text,subject_id text,conversation uuid,request_id uuid,question text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  result := cs_private.cs_chat(action,key_digest,site_origin,subject_id,conversation,request_id,question);
  if action='read' then
    result := result || jsonb_build_object('handoffEnabled',exists (
      select from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id
        join cs_private.bots b on b.id=i.bot_id where c.id=conversation and
          (b.handoff_email is not null or i.origin='urn:cs-chatbot:admin-test')),
      'handoffSuggested',coalesce((select t.model_route->>'outcome' in ('insufficient','handoff')
        from cs_private.turns t where t.conversation_id=conversation order by t.position desc limit 1),false),
      'handoffs',(select coalesce(jsonb_agg(jsonb_build_object('handoffId',h.id,'status','accepted','acceptedAt',h.accepted_at,
        'deliveryState',a.state,'simulated',coalesce(a.account_scope in ('demo','mailpit'),false))
        order by h.sequence_id),'[]') from cs_private.handoffs h
        join lateral (select state,account_scope from cs_private.handoff_mail_attempts where handoff_id=h.id
          order by number desc limit 1) a on true where h.conversation_id=conversation and h.expires_at>now()));
  end if;
  return result;
end $$;

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
declare route jsonb;
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds)
    into strict new.answer_model,new.answer_deadline from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  if new.answer_model='default' then
    route := cs_private.server_answer_route(nullif(current_setting('cs.answer_default',true),'')::jsonb);
    new.answer_model := route->>'model';
    new.answer_provider := route->>'provider';
  end if;
  return new;
end $$;

drop function public.cs_claim_answer(uuid,jsonb);
drop function cs_private.cs_claim_answer(uuid,jsonb);

create or replace function public.cs_claim_answer(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; report_turns jsonb; provider text; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;

  update cs_private.turns set lease_until=least(answer_deadline, clock_timestamp()
    + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning answer_provider,lease_until into strict provider,expires;

  -- The worker projects these turns into active reports before calling the model.
  -- A prior answer is needed only for a short confirmation of an instruction.
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'question',t.question,'answer',case when t.answer like '%ください%' then t.answer end,
    'attemptedSteps',t.model_route->'attemptedSteps','correctedSteps',t.model_route->'correctedSteps'
  )) order by t.position),'[]') into report_turns
  from cs_private.turns current_turn join cs_private.turns t
    on t.conversation_id=current_turn.conversation_id and t.position<current_turn.position
  where current_turn.id=job;
  return claim || jsonb_strip_nulls(jsonb_build_object('answerProvider',provider,'leaseUntil',expires,'reportTurns',report_turns));
end $$;

revoke all on function public.cs_claim_answer(uuid) from public,anon,authenticated;
grant execute on function public.cs_claim_answer(uuid) to service_role;

alter table cs_private.sections drop column sheet_row;

commit;
