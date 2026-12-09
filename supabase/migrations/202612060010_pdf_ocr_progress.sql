begin;

-- Partial transcripts belong to one import and never enter published sections.
alter table cs_private.file_imports add column pdf_ocr_progress jsonb;

create or replace function public.cs_take_import(job uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare f cs_private.file_imports;
begin
  select * into f from cs_private.file_imports where id=job for update;
  if not found or not (f.state='queued' or (f.state='processing' and f.lease_until<=now())) then return null; end if;
  if f.attempts>=5 then
    update cs_private.file_imports set state='failed',error='retry_limit',lease=null,lease_until=null where id=job;
    return null;
  end if;
  update cs_private.file_imports set state='processing',attempts=attempts+1,lease=gen_random_uuid(),
    lease_until=now()+interval '3 minutes' where id=job returning * into f;
  return jsonb_strip_nulls(jsonb_build_object('token',f.lease,'bot',f.bot_id,'filename',f.filename,
    'size',f.bytes,'pdfProgress',f.pdf_ocr_progress));
end $$;

create function public.cs_save_pdf_ocr_batch(job uuid, token uuid, fingerprint text, chunks jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cs_private.file_imports f set pdf_ocr_progress = jsonb_build_object(
      'fingerprint',fingerprint,'pages',(case when f.pdf_ocr_progress->>'fingerprint'=fingerprint
        then f.pdf_ocr_progress->'pages' else '{}'::jsonb end) || chunks),
    lease_until=clock_timestamp()+interval '3 minutes'
    where f.id=job and f.state='processing' and f.lease=token and f.lease_until>clock_timestamp()
      and lower(right(f.filename,4))='.pdf';
  return found;
end $$;

create or replace function public.cs_finish_import(job uuid, token uuid, chunks jsonb, fingerprint text, failure text, retryable boolean) returns void
language sql security definer set search_path='' as $$
  update cs_private.file_imports set
    state=case when failure is null then 'review' when retryable and attempts<5 then 'queued' else 'failed' end,
    sections=chunks,sha256=fingerprint,error=failure,lease=null,lease_until=null,
    pdf_ocr_progress=case when failure is not null then pdf_ocr_progress end
  where id=job and state='processing' and lease=token and lease_until>now();
$$;

revoke all on function public.cs_save_pdf_ocr_batch(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cs_save_pdf_ocr_batch(uuid,uuid,text,jsonb) to service_role;
commit;
