begin;

update storage.buckets set file_size_limit=2097152,
  allowed_mime_types=array['text/plain','application/vnd.openxmlformats-officedocument.wordprocessingml.document']
  where id='cs-text-originals';

alter table cs_private.file_imports drop constraint file_imports_bytes_check,
  add constraint file_imports_bytes_check check (
    bytes between 1 and case when lower(right(filename,5))='.docx' then 2097152 else 262144 end
  );

commit;
