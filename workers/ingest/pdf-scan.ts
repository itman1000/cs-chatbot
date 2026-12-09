import { AnnotationMode, OPS, Util, type PDFPageProxy } from 'unpdf/pdfjs';

// Count the union of on-page image footprints on a small grid. A tiled scan counts
// as one body, while painting a logo repeatedly in one corner does not add area.
const grid = 16;
const minimumCells = grid * grid / 4;

export async function hasScannedBody(page: PDFPageProxy) {
  let operations;
  try {
    operations = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  } catch (error) {
    // PDF.js refuses to decode large rasters at our pixel limit. On a sparse
    // page, let the OCR service read the original instead of losing the scan.
    if (error instanceof Error && error.message.includes('Image exceeded maximum allowed size')) return true;
    throw error;
  }
  // Some PDF.js builds terminate the operator stream at the pixel limit and
  // return an empty list. This page has extracted text, so an empty drawing
  // list cannot establish that its text is all there is to read.
  if (operations.fnArray.length === 0) return true;
  const [left, bottom, right, top] = page.view;
  const sx = grid / (right - left), sy = grid / (top - bottom);
  let matrix = [sx, 0, 0, sy, -left * sx, -bottom * sy];
  const stack: number[][] = [];
  const cells = new Uint8Array(grid * grid);
  let covered = 0;
  for (const [i, op] of operations.fnArray.entries()) {
    const args = operations.argsArray[i];
    switch (op) {
      case OPS.save:
      case OPS.paintFormXObjectBegin:
        stack.push(matrix);
        if (op === OPS.paintFormXObjectBegin && args[0]) matrix = Util.transform(matrix, args[0]);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        matrix = stack.pop() ?? matrix;
        break;
      case OPS.transform:
        matrix = Util.transform(matrix, args);
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject: {
        const bounds = [Infinity, Infinity, -Infinity, -Infinity];
        Util.axialAlignedBoundingBox([0, 0, 1, 1], matrix, bounds);
        const clipped = bounds.map(v => Math.max(0, Math.min(grid, v)));
        // A few scanned lines or a footnote can form a wide strip on an otherwise sparse page.
        if (clipped[2] - clipped[0] >= grid / 2 && clipped[3] - clipped[1] >= grid / 20) return true;
        const [x0, y0, x1, y1] = clipped.map(v => Math.ceil(v - 0.5));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const cell = y * grid + x;
            if (cells[cell]) continue;
            cells[cell] = 1;
            if (++covered >= minimumCells) return true;
          }
        }
        break;
      }
    }
  }
  return false;
}
