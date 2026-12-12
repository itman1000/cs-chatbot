import { textSections } from '../../supabase/functions/_shared/text-sections.ts';
import { HttpError, type Rpc } from '../../supabase/functions/_shared/db.ts';
import { originalKey, type Originals } from '../../supabase/functions/_shared/originals.ts';
import {
  excelFormat,
  imageFormat,
  pdfFormat,
  originalFormat,
  wordFormat,
} from '../../supabase/functions/_shared/file-formats.ts';
import { chunkSections, InvalidOriginal, type Section } from '../../supabase/functions/_shared/sections.ts';
import type { PdfOcr } from './pdf-ocr.ts';
import { readImageSections, type ImageOcr } from './image.ts';
import { OcrError } from './vision.ts';
import { readPdfSections, type PdfProgress } from './pdf.ts';
import { workbookSheets } from './excel.ts';
import { readWordSections } from './word.ts';
import type { WordImageProgress } from './word-figures.ts';

export interface Readers {
  pdf?: PdfOcr;
  image?: ImageOcr;
}

export async function extractSections(
  bytes: Uint8Array,
  filename: string,
  readers: Readers = {},
  pdfProgress?: PdfProgress,
  wordProgress?: WordImageProgress,
): Promise<Section[]> {
  const format = originalFormat(filename);
  if (!format) throw new InvalidOriginal('invalid_file');
  if (bytes.length > format.maxBytes) throw new InvalidOriginal('file_too_large');
  const image = imageFormat(filename);
  if (image) return readImageSections(bytes, image.mime, readers.image);
  if (format === pdfFormat) return readPdfSections(bytes, readers.pdf, pdfProgress);
  if (format === excelFormat) {
    const sheets = await workbookSheets(bytes);
    return sheets.map(location => ({ location, text: '回答時にExcel原本を参照します。' }));
  }
  if (format === wordFormat) return chunkSections(await readWordSections(bytes, readers.image, wordProgress));
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidOriginal('invalid_utf8');
  }
  // oxlint-disable-next-line no-control-regex -- Treat ASCII controls other than tabs and line endings as binary content.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(source)) throw new InvalidOriginal('binary_file');
  return textSections(source, /\.txt$/i.test(filename));
}

export async function ingest(
  job: string,
  rpc: Rpc,
  storage: Pick<Originals, 'read'>,
  readers?: Readers,
) {
  const claim = await rpc<{
    token: string; bot: string; size: number; filename: string;
    pdfProgress?: { fingerprint: string; pages: Record<string, string> };
    wordProgress?: { fingerprint: string; images: Record<string, Section[]> };
  } | null>('cs_take_import', { job });
  if (!claim) return;
  let sections: Section[], fingerprint: string;
  try {
    const bytes = await storage.read(originalKey(claim.bot, job), claim.size);
    if (bytes.length !== claim.size) throw new InvalidOriginal('size_mismatch');
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    fingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    sections = await extractSections(bytes, claim.filename, readers, {
      pages: claim.pdfProgress?.fingerprint === fingerprint ? claim.pdfProgress.pages : {},
      async save(chunks) {
        const saved = await rpc<boolean>('cs_save_pdf_ocr_batch', { job, token: claim.token, fingerprint, chunks })
          .catch(() => false);
        if (!saved) throw new OcrError('storage_unavailable');
      },
    }, {
      images: claim.wordProgress?.fingerprint === fingerprint ? claim.wordProgress.images : {},
      async save(path, chunks) {
        const saved = await rpc<boolean>('cs_save_word_image', { job, token: claim.token, fingerprint, path, chunks })
          .catch(() => false);
        if (!saved) throw new OcrError('storage_unavailable');
      },
    });
  } catch (e) {
    const permanent =
      e instanceof InvalidOriginal || (e instanceof HttpError && [404, 413].includes(e.status));
    await rpc('cs_finish_import', {
      job,
      token: claim.token,
      chunks: null,
      fingerprint: null,
      failure: permanent || e instanceof OcrError ? (e as Error).message : 'storage_unavailable',
      retryable: !permanent,
    });
    if (!permanent) throw e;
    return;
  }
  await rpc('cs_finish_import', {
    job,
    token: claim.token,
    chunks: sections,
    fingerprint,
    failure: null,
    retryable: false,
  });
}
