export const textFormat = { mime: 'text/plain', maxBytes: 256 * 1024 };
export const wordFormat = {
  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  maxBytes: 2 * 1024 * 1024,
};

export const excelFormat = {
  mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  maxBytes: 2 * 1024 * 1024,
};

export const pdfFormat = { mime: 'application/pdf', maxBytes: 2 * 1024 * 1024, maxPages: 32 };

export const imageFormats = {
  png: { mime: 'image/png', maxBytes: 2 * 1024 * 1024 },
  jpeg: { mime: 'image/jpeg', maxBytes: 2 * 1024 * 1024 },
  webp: { mime: 'image/webp', maxBytes: 2 * 1024 * 1024 },
} as const;

export function imageFormat(filename: string) {
  if (/\.png$/i.test(filename)) return imageFormats.png;
  if (/\.jpe?g$/i.test(filename)) return imageFormats.jpeg;
  if (/\.webp$/i.test(filename)) return imageFormats.webp;
  return null;
}

export function originalFormat(filename: string) {
  if (/\.pdf$/i.test(filename)) return pdfFormat;
  if (/\.xlsx$/i.test(filename)) return excelFormat;
  if (/\.docx$/i.test(filename)) return wordFormat;
  if (/\.(md|txt)$/i.test(filename)) return textFormat;
  return imageFormat(filename);
}
