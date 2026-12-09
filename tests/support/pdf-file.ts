import { deflateSync } from 'node:zlib';

export function simplePdf(pages: (string | { text: string; graphics: string; textY?: number; fontSize?: number })[], imageSide = 8, attachment = '') {
  const ids = pages.map((_, i) => 4 + 2 * i);
  const imageId = 4 + 2 * pages.length;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' +
      pages.length +
      ' /Kids [' +
      ids.map((n) => n + ' 0 R').join(' ') +
      '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, page] of pages.entries()) {
    const { text, graphics, textY = 100, fontSize = 12 } = typeof page === 'string' ? { text: page, graphics: '' } : page;
    const content = graphics + '\nBT /F1 ' + fontSize + ' Tf 15 TL 30 ' + textY + ' Td (' + text.replaceAll('\n', ') Tj T* (') + ') Tj ET\n';
    const imageResource = graphics ? ' /XObject << /Scan ' + imageId + ' 0 R >>' : '';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >>' + imageResource + ' >> /Contents ' +
        (ids[i] + 1) +
        ' 0 R >>',
      '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream',
    );
  }
  if (pages.some(page => typeof page !== 'string')) {
    const pixels = Buffer.alloc(Math.ceil(imageSide / 8) * imageSide, Buffer.from([0xe7,0xdb,0xbd,0x81,0xbd,0xbd,0xbd,0xff]));
    const data = deflateSync(pixels).toString('hex') + '>';
    objects.push('<< /Type /XObject /Subtype /Image /Width ' + imageSide + ' /Height ' + imageSide +
      ' /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter [/ASCIIHexDecode /FlateDecode] /Length ' +
      data.length + ' >>\nstream\n' + data + '\nendstream');
  }
  if (attachment) {
    const file = objects.length + 1;
    objects[0] = '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(private.txt) ' + file + ' 0 R] >> >> >>';
    objects.push('<< /Type /Filespec /F (private.txt) /EF << /F ' + (file + 1) + ' 0 R >> >>',
      '<< /Type /EmbeddedFile /Length ' + attachment.length + ' >>\nstream\n' + attachment + '\nendstream');
  }
  let data = '%PDF-1.4\n';
  const offsets = objects.map((v, i) => {
    const offset = data.length;
    data += i + 1 + ' 0 obj\n' + v + '\nendobj\n';
    return offset;
  });
  const xref = data.length;
  data +=
    'xref\n0 ' +
    (objects.length + 1) +
    '\n0000000000 65535 f \n' +
    offsets.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  return new TextEncoder().encode(
    data +
      'trailer\n<< /Size ' +
      (objects.length + 1) +
      ' /Root 1 0 R >>\nstartxref\n' +
      xref +
      '\n%%EOF\n',
  );
}
