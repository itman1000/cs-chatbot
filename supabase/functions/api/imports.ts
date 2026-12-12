import { HttpError, type Rpc } from '../_shared/db.ts';
import { originalFormat } from '../_shared/file-formats.ts';
import { originalKey, type Originals } from '../_shared/originals.ts';

interface ImportInfo {
  filename: string;
  size: number;
  status: string;
}
interface Params {
  actor: string;
  bot: string;
  job?: string;
  action?: string;
  data: Record<string, unknown>;
  rpc: Rpc;
  read: Rpc;
  storage: Originals;
  dispatch: (jobId: string) => Promise<void>;
}
export async function changeImport({
  actor,
  bot,
  job,
  action,
  data,
  rpc,
  read,
  storage,
  dispatch,
}: Params) {
  if (!job) {
    const { filename, title, size, expectedVersion, wasPublished, documentId, requestId } = data;
    const format = typeof filename === 'string' ? originalFormat(filename) : null;
    if (
      typeof filename !== 'string' ||
      filename.length > 180 ||
      // oxlint-disable-next-line no-control-regex -- Filenames must be free of path separators and ASCII controls.
      /[/\\\x00-\x1f\x7f]/u.test(filename) ||
      !format ||
      typeof title !== 'string' ||
      !title.trim() ||
      title.trim().length > 120 ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > format.maxBytes ||
      !Number.isSafeInteger(expectedVersion) ||
      Number(expectedVersion) < 0 ||
      typeof wasPublished !== 'boolean'
    )
      throw new HttpError(400, 'invalid_file');
    await rpc('cs_reserve_import', {
      actor,
      bot,
      job: requestId,
      document: documentId ?? null,
      expected_version: expectedVersion,
      was_published: wasPublished,
      filename,
      title: title.trim(),
      bytes: size,
    });
    job = requestId as string;
    action = 'upload';
  }
  if (action === 'withdraw') {
    if (data.confirmed !== true) throw new HttpError(400, 'confirmation_required');
    await rpc('cs_withdraw_import', { actor, bot, job });
    return { withdrawn: true };
  }
  const info = await read<ImportInfo>('cs_admin_imports', { bot, job });
  const key = originalKey(bot, job);
  if (action === 'original') return { url: await storage.downloadUrl(key, info.filename) };
  if (action === 'upload') {
    return {
      id: job,
      status: info.status,
      uploadUrl: info.status === 'uploading' ? await storage.uploadUrl(key) : null,
    };
  }
  if (action === 'ingest') {
    if (info.status === 'uploading' || info.status === 'failed') {
      if ((await storage.size(key)) !== info.size) throw new HttpError(400, 'size_mismatch');
      if (await rpc('cs_queue_import', { actor, bot, job })) {
        try {
          await dispatch(job);
          await rpc('cs_imports_sent', { jobs: [job] });
        } catch {
          /* The scheduled Worker recovers committed jobs. */
        }
      }
    }
    return { id: job };
  }
  if (action === 'publish' && data.confirmed === true) {
    return rpc('cs_publish_import', { actor, bot, job });
  }
  throw new HttpError(400, 'confirmation_required');
}
