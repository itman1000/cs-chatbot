begin;

alter table cs_private.bots add column answer_model text not null default 'default'
  check (answer_model in ('default','gpt-6.2-sol','gpt-6.2-astra','claude-opus-5-5'));
alter table cs_private.turns add column answer_model text not null default 'default';

-- Capture the choice once, including for admin test turns and queue redeliveries.
create function cs_private.capture_turn_model() returns trigger
language plpgsql set search_path='' as $$
begin
  select b.answer_model into strict new.answer_model from cs_private.conversations c
    join cs_private.installations i on i.id=c.installation_id
    join cs_private.bots b on b.id=i.bot_id where c.id=new.conversation_id for share of b;
  return new;
end $$;
create trigger capture_turn_model before insert on cs_private.turns
  for each row execute function cs_private.capture_turn_model();

create or replace function public.cs_admin_chat_settings(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('idleMinutes',extract(epoch from b.idle_timeout)/60,
    'retentionMinutes',b.ordinary_retention_minutes,'version',b.settings_version,'answerModel',b.answer_model)
    into result from cs_private.bots b where b.id=bot;
  if result is null then raise sqlstate 'PT404' using message='not_found'; end if;
  return result;
end $$;

drop function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer);
create function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  if answer_model not in ('default','gpt-6.2-sol','gpt-6.2-astra','claude-opus-5-5') then
    raise sqlstate 'PT400' using message='invalid_answer_model';
  end if;
  if expected_version is null or expected_version<1 or idle_minutes<1 or retention_minutes<0
    or (idle_minutes is null and retention_minutes is null and answer_model is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;
revoke all on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text) from public,anon,authenticated;
grant execute on function public.cs_update_chat_settings(uuid,uuid,integer,integer,integer,text) to service_role;

create or replace function public.cs_claim(job uuid, fixture boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare claim jsonb; sites jsonb;
begin
  claim := cs_private.cs_claim(job,fixture);
  if claim is null then return null; end if;
  select claim || jsonb_build_object('answerModel',t.answer_model) into claim from cs_private.turns t where t.id=job;
  select jsonb_agg(jsonb_build_object('id',r.id,'url',r.url) order by r.url) into sites
    from cs_private.reference_sites r where r.bot_id=(claim->>'bot')::uuid;
  if sites is null then return claim; end if;
  update cs_private.turns set lease_until=now()+interval '5 minutes' where id=job;
  return claim || jsonb_build_object('referenceSites',sites);
end $$;

commit;
