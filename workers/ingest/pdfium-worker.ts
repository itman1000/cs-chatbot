import type { PdfiumModule } from '@embedpdf/pdfium';
import wasm from '@embedpdf/pdfium/pdfium.wasm';

export const pdfiumOptions: Partial<PdfiumModule> = {
  instantiateWasm(imports, receive) {
    const instance = new WebAssembly.Instance(wasm, imports);
    receive(instance);
    return instance.exports;
  },
};
