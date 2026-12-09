begin;

-- Explicit bot choices use their registered provider. A server default can also
-- name a provider-specific deployment outside the bot model list.
alter table cs_private.turns add column answer_provider text;

create function cs_private.server_answer_route(config jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
begin
  if jsonb_typeof(config->'model') is distinct from 'string' or btrim(config->>'model') in ('','default') or
     coalesce(config->>'provider','') not in ('openai','anthropic','google') then
    raise exception 'invalid_server_answer_route';
  end if;
  return config;
end $$;

create or replace function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
declare route jsonb;
begin
  select b.answer_model,new.created_at+make_interval(secs=>b.answer_timeout_seconds)
    into strict new.answer_model,new.answer_deadline from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id join cs_private.bots b on b.id=i.bot_id
    where c.id=new.conversation_id for share of b;
  -- During a rolling deployment an old API cannot supply its worker's default.
  -- Its jobs follow the same recovery path as jobs created before migration.
  route := nullif(current_setting('cs.answer_default',true),'')::jsonb;
  if new.answer_model='default' and route is not null then
    route := cs_private.server_answer_route(route);
    new.answer_model := route->>'model';
    new.answer_provider := route->>'provider';
  end if;
  return new;
end $$;

-- Scope the API's trusted default to this call. Both existing admission paths
-- insert through the trigger above; an idempotent replay does not insert.
create function public.cs_chat(action text,key_digest text,site_origin text,subject_id text,
    conversation uuid,request_id uuid,question text,server_default jsonb) returns jsonb
language plpgsql security definer set search_path='' set cs.answer_default='' as $$
begin
  perform set_config('cs.answer_default',coalesce(server_default::text,'null'),true);
  return public.cs_chat(action,key_digest,site_origin,subject_id,conversation,request_id,question);
end $$;

create function public.cs_admin_test_chat(actor uuid,bot uuid,action text,conversation uuid,
    request_id uuid,question text,server_default jsonb) returns jsonb
language plpgsql security definer set search_path='' set cs.answer_default='' as $$
begin
  perform set_config('cs.answer_default',coalesce(server_default::text,'null'),true);
  return public.cs_admin_test_chat(actor,bot,action,conversation,request_id,question);
end $$;

drop function public.cs_claim_answer(uuid);
create function public.cs_claim_answer(job uuid,legacy_default jsonb default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; legacy_route jsonb; saved_model text; saved_provider text; expires timestamptz;
begin
  claim := public.cs_claim(job);
  if claim is null then return null; end if;
  -- A legacy worker omits legacy_default and still resolves its own configuration.
  -- The first updated worker pins the route for an unresolved legacy job.
  if claim->>'answerModel'='default' and legacy_default is not null then
    legacy_route := cs_private.server_answer_route(legacy_default);
  end if;
  update cs_private.turns set
    answer_model=coalesce(legacy_route->>'model',answer_model),
    answer_provider=coalesce(legacy_route->>'provider',answer_provider),
    lease_until=least(answer_deadline, clock_timestamp()
      + make_interval(secs=>cs_private.answer_lease_seconds(answer_deadline)))
    where id=job returning answer_model,answer_provider,lease_until into strict saved_model,saved_provider,expires;
  return claim || jsonb_strip_nulls(jsonb_build_object(
    'answerModel',saved_model,'answerProvider',saved_provider,'leaseUntil',expires));
end $$;

revoke all on function cs_private.server_answer_route(jsonb) from public,anon,authenticated;
revoke all on function public.cs_chat(text,text,text,text,uuid,uuid,text,jsonb),
  public.cs_admin_test_chat(uuid,uuid,text,uuid,uuid,text,jsonb),public.cs_claim_answer(uuid,jsonb)
  from public,anon,authenticated;
grant execute on function public.cs_chat(text,text,text,text,uuid,uuid,text,jsonb),
  public.cs_admin_test_chat(uuid,uuid,text,uuid,uuid,text,jsonb),public.cs_claim_answer(uuid,jsonb)
  to service_role;

commit;
