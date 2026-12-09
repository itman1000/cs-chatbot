begin;

alter table cs_private.bots add column sol_retry_enabled boolean not null default false;
alter table cs_private.turns
  add column sol_retry_enabled boolean not null default false,
  add column sol_retry_reason text;

create or replace function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version,'answerModel',b.answer_model,
    'answerTimeoutSeconds',b.answer_timeout_seconds,'solRetryEnabled',b.sol_retry_enabled)
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

drop function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer);
create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null,timeout_seconds integer default null,
  sol_retry_enabled boolean default null) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  if timeout_seconds not between 10 and 300 then
    raise sqlstate 'PT400' using message='invalid_answer_timeout';
  end if;
  if not cs_private.valid_answer_model(answer_model) then
    raise sqlstate 'PT400' using message='invalid_answer_model';
  end if;
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null and answer_model is null
      and timeout_seconds is null and sol_retry_enabled is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_timeout_seconds=coalesce(timeout_seconds,b.answer_timeout_seconds),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),
    sol_retry_enabled=coalesce(cs_update_chat_settings.sol_retry_enabled,b.sol_retry_enabled),
    settings_version=b.settings_version+1 where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
declare route jsonb;
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds),b.sol_retry_enabled
    into strict new.answer_model,new.answer_deadline,new.sol_retry_enabled from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  if new.answer_model='default' then
    route := cs_private.server_answer_route(nullif(current_setting('cs.answer_default',true),'')::jsonb);
    new.answer_model := route->>'model';
    new.answer_provider := route->>'provider';
  end if;
  return new;
end $$;

-- Reserve before preparing files for OpenAI. A redelivery cannot spend this question's retry again.
create function public.cs_reserve_sol_retry(job uuid,token uuid,reason text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cs_private.turns set sol_retry_reason=reason
    where id=job and status='working' and lease=token and lease_until>clock_timestamp()
      and answer_deadline>clock_timestamp() and sol_retry_enabled and sol_retry_reason is null
      and answer_model<>'gpt-6.2-sol'
      and reason in ('missing_workbook_evidence','invalid_workbook_evidence','missing_research_items');
  return found;
end $$;

revoke all on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean),
  public.cs_reserve_sol_retry(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text,integer,boolean),
  public.cs_reserve_sol_retry(uuid,uuid,text) to service_role;
commit;
