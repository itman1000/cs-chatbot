begin;

create function cs_private.valid_answer_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select model in ('default','gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna',
    'claude-opus-5-5','claude-sonnet-5-5','gemini-4-neon','gemini-4-hydrogen');
$$;

alter table cs_private.bots drop constraint bots_answer_model_check,
  add constraint bots_answer_model_check check (cs_private.valid_answer_model(answer_model));

create or replace function public.cs_update_chat_settings(actor uuid,bot uuid,expected_version integer,
  idle_minutes integer,retention_minutes integer,answer_model text default null,timeout_seconds integer default null) returns jsonb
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
    or (idle_minutes is null and retention_minutes is null and answer_model is null and timeout_seconds is null) then
    raise sqlstate 'PT400' using message='invalid_chat_settings';
  end if;
  update cs_private.bots b set idle_timeout=coalesce(make_interval(mins=>idle_minutes),b.idle_timeout),
    ordinary_retention_minutes=coalesce(retention_minutes,b.ordinary_retention_minutes),
    answer_timeout_seconds=coalesce(timeout_seconds,b.answer_timeout_seconds),
    answer_model=coalesce(cs_update_chat_settings.answer_model,b.answer_model),settings_version=b.settings_version+1
    where b.id=bot and b.settings_version=expected_version;
  if not found then raise sqlstate 'PT409' using message='chat_settings_conflict'; end if;
  return public.cs_admin_chat_settings(bot);
end $$;

commit;
