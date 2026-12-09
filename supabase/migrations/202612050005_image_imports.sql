begin;

update storage.buckets set allowed_mime_types =
  allowed_mime_types || array['image/png','image/jpeg','image/webp']
where id='cs-text-originals';

alter table cs_private.file_imports drop constraint file_imports_bytes_check,
  add constraint file_imports_bytes_check check (bytes between 1 and
    case when filename ~* '\.(docx|xlsx|pdf|png|jpe?g|webp)$' then 2097152 else 262144 end);

create or replace function public.cs_queue_import(actor uuid,bot uuid,job uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.file_imports set state='queued',attempts=0,sent_at=null,error=null where id=job and bot_id=bot
    and (state='uploading' or (state='failed' and error in (
      'storage_unavailable','retry_limit','pdf_ocr_unavailable','pdf_ocr_incomplete','invalid_pdf_ocr','pdf_page_unreadable',
      'image_ocr_disabled','image_ocr_unavailable','image_ocr_incomplete','invalid_image_ocr')));
  return found;
end $$;

commit;
