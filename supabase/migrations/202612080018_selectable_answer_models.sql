begin;

-- Existing CHECK constraints keep their function OIDs. A settings update
-- validates only the choices explicitly supplied by the administrator.
alter function cs_private.valid_answer_model(text) rename to stored_answer_model;
alter function cs_private.valid_retry_model(text) rename to stored_retry_model;

create function cs_private.valid_answer_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select model in ('default','gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','claude-opus-5-5','gemini-4-neon');
$$;
create function cs_private.valid_retry_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select model='none' or (model<>'default' and cs_private.valid_answer_model(model));
$$;
create or replace function cs_private.stored_answer_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select cs_private.valid_answer_model(model) or model in ('gpt-6-luna','gemini-4-hydrogen','claude-sonnet-5-5');
$$;
create or replace function cs_private.stored_retry_model(model text) returns boolean
language sql immutable strict set search_path='' as $$
  select model='none' or (model<>'default' and cs_private.stored_answer_model(model));
$$;

commit;
