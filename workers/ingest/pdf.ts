import { getDocument } from 'unpdf/pdfjs';
import cmaps from './cmaps/japanese.json' with { type: 'json' };
import type { PdfOcr } from './pdf-ocr.ts';
import { renderOcrBatches } from './pdf-render.ts';
import { hasScannedBody } from './pdf-scan.ts';
import { OcrError } from './vision.ts';
import { chunkSections, InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';
import { pdfFormat } from '../../supabase/functions/_shared/file-formats.ts';

// Local, packed maps from pdfjs-dist 6.5.438 (Adobe license in cmaps/LICENSE).
// This also permits offline extraction of Japanese CID fonts without an embedded Unicode map.
class LocalFontData {
  async fetch({ filename }: { filename: string }) {
    if (!Object.hasOwn(cmaps, filename)) throw new Error('unsupported_pdf_font');
    return Uint8Array.from(atob(cmaps[filename as keyof typeof cmaps]), (c) => c.charCodeAt(0));
  }
}
interface Line {
  y: number;
  cells: { x: number; text: string }[];
}
interface Page {
  number: number;
  nativeText: string;
  needsOcr: boolean;
}
const lineText = (line: Line) => line.cells.map((c) => c.text).join(' ');
const compact = (text: string) => text.normalize('NFKC').replace(/\s/gu, '');
const contentKey = (text: string) => compact(text).replace(/[\p{P}\p{S}]/gu, '');
const folio = /^(?:p(?:age)?|ページ|第)?(\d+)(?:of\d+|頁|ページ)?$/iu;

function hasTranscript(text: string | undefined, nativeText: string): text is string {
  if (!text?.trim()) return false;
  let readable = contentKey(text).replaceAll('判読不能', '');
  if (!readable) return false;
  const numberOnly = folio.exec(readable)?.[1];
  for (const line of nativeText.split('\n')) {
    const native = contentKey(line);
    if (numberOnly && folio.exec(native)?.[1] === numberOnly) return false;
    if (native && text.includes('判読不能')) readable = readable.replaceAll(native, '');
  }
  return !!readable;
}

function pageText(page: Page, transcript: string) {
  if (!page.needsOcr) return page.nativeText;
  const recognized = compact(transcript);
  const lines = transcript.split('\n').map(compact);
  const headers: string[] = [], pageNumbers: string[] = [];
  for (const line of page.nativeText.split('\n')) {
    if (!line) continue;
    if (folio.test(contentKey(line))) {
      if (!lines.includes(compact(line))) pageNumbers.push(line);
    } else if (!recognized.includes(compact(line))) headers.push(line);
  }
  return [...headers, transcript, ...pageNumbers].join('\n');
}

export interface PdfProgress {
  pages: Record<string, string>;
  save(batch: Record<string, string>): Promise<void>;
}

export async function readPdfSections(bytes: Uint8Array, ocr?: PdfOcr, progress?: PdfProgress) {
  if (!new TextDecoder().decode(bytes.subarray(0, 5)).startsWith('%PDF-'))
    throw new InvalidOriginal('invalid_pdf');
  const task = getDocument({
    data: Uint8Array.from(bytes),
    useWasm: false,
    useWorkerFetch: false,
    BinaryDataFactory: LocalFontData,
    useSystemFonts: true,
    disableFontFace: true,
    stopAtErrors: true,
    maxImageSize: 4_000_000,
    isOffscreenCanvasSupported: false,
    verbosity: 0,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > pdfFormat.maxPages) throw new InvalidOriginal('pdf_too_many_pages');
    const pages: Page[] = [];
    let itemCount = 0,
      charCount = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const lines: Line[] = [];
      const words: { x: number; y: number; text: string }[] = [];
      const viewport = page.getViewport({ scale: 1 });
      let bodyChars = 0;
      let firstBodyY = 1, lastBodyY = 0;
      const reader = page.streamTextContent().getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const { items } = value as Awaited<ReturnType<typeof page.getTextContent>>;
          itemCount += items.length;
          for (const item of items) {
            if (!('str' in item)) continue;
            charCount += item.str.length;
            if (itemCount > 24000 || charCount > 300000) throw new InvalidOriginal('pdf_too_complex');
            const text = item.str.normalize('NFKC').trim();
            if (text) {
              const [, , , , x, y] = item.transform;
              words.push({ x, y, text });
              // Running headers and footers alone do not describe the body of a scan.
              const heightFraction = viewport.convertToViewportPoint(x, y)[1] / viewport.height;
              if (heightFraction > 0.1 && heightFraction < 0.9) {
                bodyChars += text.replace(/\s/gu, '').length;
                firstBodyY = Math.min(firstBodyY, heightFraction);
                lastBodyY = Math.max(lastBodyY, heightFraction);
              }
            }
          }
        }
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      for (const word of words.sort((a, b) => b.y - a.y || a.x - b.x)) {
        const last = lines.at(-1);
        if (last && Math.abs(last.y - word.y) <= 1.5) last.cells.push(word);
        else lines.push({ y: word.y, cells: [word] });
      }
      for (const line of lines) line.cells.sort((a, b) => a.x - b.x);
      // A dense stamp on a single line can be long without covering the scanned body.
      const sparseText = bodyChars < 96 || lastBodyY - firstBodyY < 0.08;
      const needsOcr = !lines.length || (sparseText && await hasScannedBody(page));
      pages.push({ number: n, nativeText: lines.map(lineText).join('\n'), needsOcr });
      page.cleanup();
    }
    const transcripts = { ...progress?.pages };
    const scans = pages.filter(page => page.needsOcr && !hasTranscript(transcripts[page.number], page.nativeText));
    if (scans.length) {
      if (!ocr) throw new InvalidOriginal('pdf_page_unreadable');
      for await (const images of renderOcrBatches(bytes, scans.map(page => page.number))) {
        const batch = await ocr(images).catch((error) => {
          throw error instanceof OcrError ? error : new OcrError('invalid_pdf_ocr');
        });
        const verified: Record<string, string> = {};
        for (const { number } of images) {
          const text = batch.get(number);
          if (!hasTranscript(text, pages[number - 1].nativeText)) throw new OcrError('pdf_ocr_incomplete');
          verified[number] = text;
        }
        await progress?.save(verified);
        Object.assign(transcripts, verified);
      }
    }
    return chunkSections(
      pages.map((page) => ({
        location: 'p.' + page.number,
        text: pageText(page, transcripts[page.number]),
      })),
    );
  } catch (error) {
    if (error instanceof InvalidOriginal || error instanceof OcrError) throw error;
    throw new InvalidOriginal('invalid_pdf');
  } finally {
    await task.destroy();
  }
}
