begin;
update storage.buckets set allowed_mime_types=array_append(allowed_mime_types,'application/pdf')
  where id='cs-text-originals' and not ('application/pdf'=any(allowed_mime_types));
alter table cs_private.file_imports drop constraint file_imports_bytes_check,
  add constraint file_imports_bytes_check check (bytes between 1 and
    case when filename ~* '\.(docx|xlsx|pdf)$' then 2097152 else 262144 end);

-- Apply the reviewed footnotes and perform the existing revision check in one transaction.
create function public.cs_publish_pdf(actor uuid,bot uuid,job uuid,chunks jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  update cs_private.file_imports set sections=chunks
    where id=job and bot_id=bot and state='review' and lower(right(filename,4))='.pdf';
  return public.cs_publish_import(actor,bot,job);
end $$;
revoke all on function public.cs_publish_pdf(uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.cs_publish_pdf(uuid,uuid,uuid,jsonb) to service_role;
commit;
