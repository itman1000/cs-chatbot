begin;

create function cs_private.valid_retry_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select model='none' or (model<>'default' and cs_private.valid_answer_model(model));
$$;

alter table cs_private.bots add column retry_model text not null default 'none'
  check (cs_private.valid_retry_model(retry_model));
alter table cs_private.turns add column retry_model text not null default 'none'
  check (cs_private.valid_retry_model(retry_model));
update cs_private.bots set retry_model='gpt-6.2-sol' where sol_retry_enabled;
update cs_private.turns set retry_model='gpt-6.2-sol' where sol_retry_enabled;
alter table cs_private.turns rename column sol_retry_reason to verification_retry_reason;
alter table cs_private.bots drop column sol_retry_enabled;
alter table cs_private.turns drop column sol_retry_enabled;

create or replace function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version,'answerModel',b.answer_model,
    'answerTimeoutSeconds',b.answer_timeout_seconds,'retryModel',b.retry_model,'solRetryEnabled',b.retry_model='gpt-6.2-sol')
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

drop function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean);
create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null,timeout_seconds integer default null,
  sol_retry_enabled boolean default null,retry_model text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare requested_retry text := retry_model;
begin
  perform cs_private.require_member(actor,bot);
  if timeout_seconds not between 10 and 300 then
    raise sqlstate 'PT400' using message='invalid_answer_timeout';
  end if;
  if not cs_private.valid_answer_model(answer_model) then
    raise sqlstate 'PT400' using message='invalid_answer_model';
  end if;
  if sol_retry_enabled is not null then
    if requested_retry is null then
      requested_retry := case when sol_retry_enabled then 'gpt-6.2-sol' else 'none' end;
    elsif sol_retry_enabled<>(requested_retry='gpt-6.2-sol') then
      raise sqlstate 'PT400' using message='invalid_retry_model';
    end if;
  end if;
  if not cs_private.valid_retry_model(requested_retry) then
    raise sqlstate 'PT400' using message='invalid_retry_model';
  end if;
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null and answer_model is null
      and timeout_seconds is null and requested_retry is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_timeout_seconds=coalesce(timeout_seconds,b.answer_timeout_seconds),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),
    retry_model=coalesce(requested_retry,b.retry_model),settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
declare route jsonb;
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds),b.retry_model
    into strict new.answer_model,new.answer_deadline,new.retry_model from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  if new.answer_model='default' then
    route := cs_private.server_answer_route(nullif(current_setting('cs.answer_default',true),'')::jsonb);
    new.answer_model := route->>'model';
    new.answer_provider := route->>'provider';
  end if;
  return new;
end $$;

create function public.cs_reserve_verification_retry(job uuid,token uuid,reason text,required_model text default null)
returns text language sql security definer set search_path='' as $$
  update cs_private.turns set verification_retry_reason=reason
    where id=job and status='working' and lease=token and lease_until>clock_timestamp()
      and answer_deadline>clock_timestamp() and verification_retry_reason is null
      and retry_model<>'none' and retry_model<>answer_model
      and (required_model is null or retry_model=required_model)
      and reason in ('missing_workbook_evidence','invalid_workbook_evidence','missing_research_items')
    returning retry_model;
$$;

-- Workers from before the model selector can only dispatch Sol.
create or replace function public.cs_reserve_sol_retry(job uuid,token uuid,reason text) returns boolean
language sql security definer set search_path='' as $$
  select public.cs_reserve_verification_retry(job,token,reason,'gpt-6.2-sol') is not null;
$$;

revoke all on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean,text),
  public.cs_reserve_verification_retry(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean,text),
  public.cs_reserve_verification_retry(uuid,uuid,text,text) to service_role;
commit;
