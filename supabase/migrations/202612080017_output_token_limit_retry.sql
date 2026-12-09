create or replace function public.cs_reserve_verification_retry(job uuid,token uuid,reason text,required_model text default null)
returns text language sql security definer set search_path='' as $$
  update cs_private.turns set verification_retry_reason=reason
    where id=job and status='working' and lease=token and lease_until>clock_timestamp()
      and answer_deadline>clock_timestamp() and verification_retry_reason is null
      and retry_model<>'none' and retry_model<>answer_model
      and (required_model is null or retry_model=required_model)
      and reason in ('missing_workbook_evidence','invalid_workbook_evidence','missing_research_items',
                     'unresolved_research_items','output_token_limit')
    returning retry_model;
$$;
