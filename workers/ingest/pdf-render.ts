import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import { pdfiumOptions } from '#pdfium-options';
import { InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';
import type { OcrPage } from './pdf-ocr.ts';
import { OcrError } from './vision.ts';

function unreadable() {
  return new InvalidOriginal('pdf_page_unreadable');
}

function encodePage(engine: WrappedPdfiumModule, page: number): Uint8Array {
  const pageWidth = engine.FPDF_GetPageWidthF(page);
  const pageHeight = engine.FPDF_GetPageHeightF(page);
  if (!(pageWidth > 0 && pageHeight > 0 && Number.isFinite(pageWidth * pageHeight))) throw unreadable();
  // Up to 180 dpi for small print, with bounded bitmap memory for oversized pages.
  const scale = Math.min(2.5, 3000 / Math.max(pageWidth, pageHeight),
    Math.sqrt(4_000_000 / (pageWidth * pageHeight)));
  const width = Math.max(1, Math.floor(pageWidth * scale));
  const height = Math.max(1, Math.floor(pageHeight * scale));
  const bitmap = engine.FPDFBitmap_Create(width, height, 1);
  if (!bitmap) throw unreadable();
  const { wasmExports } = engine.pdfium;
  let outputPointer = 0, encoded = 0;
  try {
    if (!engine.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff)) throw unreadable();
    // Render visible annotations and use RGBA byte order for the PNG encoder.
    engine.FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, 0x01 | 0x10);
    outputPointer = wasmExports.malloc(4);
    if (!outputPointer) throw unreadable();
    const size = engine.EPDF_PNG_EncodeRGBA(engine.FPDFBitmap_GetBuffer(bitmap), width, height,
      engine.FPDFBitmap_GetStride(bitmap), 3, outputPointer);
    if (!size) throw unreadable();
    encoded = engine.pdfium.getValue(outputPointer, '*');
    if (!encoded) throw unreadable();
    return engine.pdfium.HEAPU8.slice(encoded, encoded + size);
  } finally {
    wasmExports.free(encoded);
    wasmExports.free(outputPointer);
    engine.FPDFBitmap_Destroy(bitmap);
  }
}

export async function* renderOcrBatches(bytes: Uint8Array, numbers: number[]): AsyncGenerator<OcrPage[]> {
  const engine = await init({ ...pdfiumOptions }).catch(() => {
    throw new OcrError('pdf_ocr_unavailable');
  });
  engine.PDFiumExt_Init();
  const { wasmExports } = engine.pdfium;
  let data = 0, doc = 0;
  try {
    data = wasmExports.malloc(bytes.length);
    if (!data) throw unreadable();
    engine.pdfium.HEAPU8.set(bytes, data);
    doc = engine.FPDF_LoadMemDocument(data, bytes.length, '');
    if (!doc) throw unreadable();
    let batch: OcrPage[] = [], byteCount = 0;
    for (const number of numbers) {
      const page = engine.FPDF_LoadPage(doc, number - 1);
      if (!page) throw unreadable();
      let png: Uint8Array;
      try {
        png = encodePage(engine, page);
      } finally {
        engine.FPDF_ClosePage(page);
      }
      if (batch.length && byteCount + png.length > 4 * 1024 * 1024) {
        yield batch;
        batch = [];
        byteCount = 0;
      }
      batch.push({ number, png });
      byteCount += png.length;
      if (batch.length === 8) {
        yield batch;
        batch = [];
        byteCount = 0;
      }
    }
    if (batch.length) yield batch;
  } finally {
    if (doc) engine.FPDF_CloseDocument(doc);
    wasmExports.free(data);
    engine.FPDF_DestroyLibrary();
  }
}
