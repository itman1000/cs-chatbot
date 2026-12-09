begin;

create table cs_private.answer_model_calls (
  id uuid primary key,
  job_id uuid not null references cs_private.turns(id) on delete cascade,
  attempt integer not null,
  ordinal integer not null check (ordinal > 0),
  purpose text not null check (purpose in ('answer','research_plan','evidence_check','web_search')),
  provider text not null check (provider in ('openai','anthropic','google')),
  model text not null check (model <> ''),
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  outcome text not null default 'unknown' check (outcome in ('unknown','succeeded','failed')),
  http_status integer,
  input_tokens bigint check (input_tokens >= 0),
  output_tokens bigint check (output_tokens >= 0),
  cache_read_tokens bigint check (cache_read_tokens >= 0),
  cache_write_tokens bigint check (cache_write_tokens >= 0),
  input_partial boolean not null default false,
  output_partial boolean not null default false,
  web_search_calls integer check (web_search_calls >= 0),
  unique(job_id, attempt, ordinal)
);

create function public.cs_start_model_call(job uuid, token uuid, call_id uuid, seq integer,
  call_purpose text, call_provider text, call_model text) returns boolean
language plpgsql security definer set search_path='' as $$
declare current_attempt integer;
begin
  select attempts into current_attempt from cs_private.turns
    where id=job and status='working' and lease=token and lease_until>clock_timestamp()
    and answer_deadline>clock_timestamp() for share;
  if not found then return false; end if;
  insert into cs_private.answer_model_calls(id,job_id,attempt,ordinal,purpose,provider,model)
    values(call_id,job,current_attempt,seq,call_purpose,call_provider,call_model)
    on conflict(id) do nothing;
  return exists(select 1 from cs_private.answer_model_calls where id=call_id and job_id=job
    and attempt=current_attempt and ordinal=seq and purpose=call_purpose and provider=call_provider
    and model=call_model and finished_at is null);
end $$;

-- The lease can expire while receiving the response. This can only finish the
-- original call and never modifies a question, another attempt, or a completed record.
create function public.cs_finish_model_call(job uuid, call_id uuid, result text, http_code integer, metrics jsonb)
returns void language sql security definer set search_path='' as $$
  update cs_private.answer_model_calls set finished_at=clock_timestamp(), outcome=result, http_status=http_code,
    input_tokens=(metrics->>'input')::bigint, output_tokens=(metrics->>'output')::bigint,
    cache_read_tokens=(metrics->>'cached')::bigint, cache_write_tokens=(metrics->>'cacheWrite')::bigint,
    input_partial=coalesce((metrics->>'inputPartial')::boolean,false),
    output_partial=coalesce((metrics->>'outputPartial')::boolean,false), web_search_calls=(metrics->>'webSearchCalls')::integer
  where id=call_id and job_id=job and finished_at is null;
$$;

-- SUM skips missing values; the per-metric counts make partial totals explicit.
create view cs_private.answer_model_usage as
  select job_id, count(*) as calls,
    sum(input_tokens) as known_input_tokens, count(input_tokens) filter(where not input_partial) as complete_input_calls,
    sum(output_tokens) as known_output_tokens, count(output_tokens) filter(where not output_partial) as complete_output_calls,
    sum(cache_read_tokens) as known_cache_read_tokens, count(cache_read_tokens) as reported_cache_read_calls,
    sum(cache_write_tokens) as known_cache_write_tokens, count(cache_write_tokens) as reported_cache_write_calls,
    sum(web_search_calls) as known_web_search_calls
  from cs_private.answer_model_calls group by job_id;

revoke all on cs_private.answer_model_calls, cs_private.answer_model_usage from public, anon, authenticated;
revoke all on function public.cs_start_model_call(uuid,uuid,uuid,integer,text,text,text),
  public.cs_finish_model_call(uuid,uuid,text,integer,jsonb) from public, anon, authenticated;
grant execute on function public.cs_start_model_call(uuid,uuid,uuid,integer,text,text,text),
  public.cs_finish_model_call(uuid,uuid,text,integer,jsonb) to service_role;
commit;
