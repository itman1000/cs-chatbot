begin;

alter table cs_private.file_imports add column word_ocr_progress jsonb;

-- Let administrators retry originals rejected by the previous Word reader.
update cs_private.file_imports set error='docx_reader_updated'
  where state='failed' and error='docx_unsupported_content' and lower(right(filename,5))='.docx';

create or replace function public.cs_queue_import(actor uuid,bot uuid,job uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.file_imports set state='queued',attempts=0,sent_at=null,error=null where id=job and bot_id=bot
    and (state='uploading' or (state='failed' and error in (
      'storage_unavailable','retry_limit','pdf_ocr_unavailable','pdf_ocr_incomplete','invalid_pdf_ocr','pdf_page_unreadable',
      'docx_reader_updated','image_ocr_disabled','image_ocr_unavailable','image_ocr_incomplete','invalid_image_ocr')));
  return found;
end $$;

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
    'size',f.bytes,'pdfProgress',f.pdf_ocr_progress,'wordProgress',f.word_ocr_progress));
end $$;

create function public.cs_save_word_image(job uuid, token uuid, fingerprint text, path text, chunks jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  update cs_private.file_imports f set word_ocr_progress=jsonb_build_object(
    'fingerprint',fingerprint,'images',(case when f.word_ocr_progress->>'fingerprint'=fingerprint
      then f.word_ocr_progress->'images' else '{}'::jsonb end) || jsonb_build_object(path,chunks)),
    lease_until=clock_timestamp()+interval '3 minutes'
    where f.id=job and f.state='processing' and f.lease=token and f.lease_until>clock_timestamp()
      and lower(right(f.filename,5))='.docx';
  return found;
end $$;

create or replace function public.cs_finish_import(job uuid, token uuid, chunks jsonb, fingerprint text, failure text, retryable boolean) returns void
language sql security definer set search_path='' as $$
  update cs_private.file_imports set
    state=case when failure is null then 'review' when retryable and attempts<5 then 'queued' else 'failed' end,
    sections=chunks,sha256=fingerprint,error=failure,lease=null,lease_until=null,
    word_ocr_progress=case when failure is not null then word_ocr_progress end,
    pdf_ocr_progress=case when failure is not null then pdf_ocr_progress end
  where id=job and state='processing' and lease=token and lease_until>now();
$$;

revoke all on function public.cs_save_word_image(uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.cs_save_word_image(uuid,uuid,text,text,jsonb) to service_role;
commit;
