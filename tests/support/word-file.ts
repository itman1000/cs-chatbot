import { ZipWriter, Uint8ArrayWriter, Uint8ArrayReader, TextReader } from '@zip.js/zip.js/index-native.js';
import { readFile } from 'node:fs/promises';

export const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
export const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/';
export const namespaces = ' xmlns:q="' + word + '" xmlns:r="' + rel + '" xmlns:a="' + drawing + 'main" xmlns:wp="' +
  drawing + 'wordprocessingDrawing" xmlns:pic="' + drawing + 'picture"';

export const relation = (id: string, kind: string, target: string) =>
  '<Relationship Id="' + id + '" Type="' + rel + '/' + kind + '" Target="' + target + '"/>';
export const relationships = (links: string) => '<Relationships xmlns="' + pkg + '">' + links + '</Relationships>';
export const paragraph = (s: string) => '<q:p><q:r><q:t>' + s + '</q:t></q:r></q:p>';
export const picture = (id: string, description = '') =>
  '<q:drawing><wp:inline><wp:docPr id="1" name="Picture" descr="' + description + '"/>' +
  '<a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="' + id + '"/></pic:blipFill>' +
  '</pic:pic></a:graphicData></a:graphic></wp:inline></q:drawing>';

export async function wordFile(body: string, styles = '', links = '', parts: Record<string, string | Uint8Array> = {}) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/>' +
      '<Override PartName="/docs/main.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': relationships(relation('main', 'officeDocument', 'docs/main.xml')),
    'docs/main.xml': '<q:document' + namespaces + '><q:body>' + body + '</q:body></q:document>',
    'docs/_rels/main.xml.rels': relationships(relation('s', 'styles', '../parts/format.xml') + links),
    'parts/format.xml': '<q:styles xmlns:q="' + word + '">' + styles + '</q:styles>',
    ...parts,
  };
  for (const [path, data] of Object.entries(files))
    await writer.add(path, typeof data === 'string' ? new TextReader(data) : new Uint8ArrayReader(data));
  return writer.close();
}

export async function illustratedWord() {
  const first = await readFile(new URL('../fixtures/通知設定.png', import.meta.url));
  const second = await readFile(new URL('../fixtures/通知設定.jpg', import.meta.url));
  const heading = '<q:p><q:pPr><q:outlineLvl q:val="0"/></q:pPr><q:r><q:t>配送案内</q:t></q:r></q:p>';
  const table = '<q:tbl><q:tr><q:tc><q:tcPr><q:gridSpan q:val="2"/></q:tcPr>' +
    paragraph('適用地域') + '</q:tc></q:tr><q:tr><q:tc>' + paragraph('離島') +
    '</q:tc><q:tc><q:tbl><q:tr><q:tc>' + paragraph('追加300円') + '</q:tc></q:tr></q:tbl><q:p/></q:tc></q:tr></q:tbl>';
  const p = '<q:p><q:r><q:t>通知を設定</q:t>' + picture('photo') + '<q:footnoteReference q:id="42"/></q:r></q:p>';
  const notes = '<q:footnotes' + namespaces + '><q:footnote q:type="separator" q:id="-1"><q:p/></q:footnote>' +
    '<q:footnote q:id="42"><q:p><q:r><q:footnoteRef/><q:t>法人のみ。</q:t>' + picture('photo') +
    '</q:r></q:p></q:footnote><q:footnote q:id="99">' + paragraph('未参照') + '</q:footnote></q:footnotes>';
  return wordFile(heading + table + p, '', relation('photo', 'image', '../media/a.png') +
    relation('notes', 'footnotes', '../notes/terms.xml'), {
    'media/a.png': first, 'media/b.jpg': second, 'notes/terms.xml': notes,
    'notes/_rels/terms.xml.rels': relationships(relation('photo', 'image', '../media/b.jpg')),
  });
}

export function warehouseGuide(evenPages = false) {
  const heading = (title: string) => '<q:p><q:pPr><q:outlineLvl q:val="0"/></q:pPr><q:r><q:t>' + title + '</q:t></q:r></q:p>';
  const ref = (kind: string, type: string, id: string) => '<q:' + kind + 'Reference q:type="' + type + '" r:id="' + id + '"/>';
  const refs = ref('header', 'default', 'shared') + ref('footer', 'default', 'east') +
    ref('footer', 'first', 'first') + ref('footer', 'even', 'even') + '<q:titlePg/>';
  const body = heading('東倉庫') + paragraph('通常の集荷は17時まで。') +
    '<q:p><q:pPr><q:sectPr>' + refs + '</q:sectPr></q:pPr></q:p>' +
    heading('西倉庫') + paragraph('通常の集荷は18時まで。') +
    '<q:sectPr>' + ref('footer', 'default', 'west') + '</q:sectPr>';
  const part = (tag: string, content: string) => '<q:' + tag + ' xmlns:q="' + word + '">' + content + '</q:' + tag + '>';
  const footers = { east: '土曜は12時まで。', west: '土曜は14時まで。', first: '東倉庫の表紙用注記',
    even: '偶数ページ用注記', unused: '未使用の旧案内' };
  const links = relation('shared', 'header', 'shared.xml') + relation('config', 'settings', 'settings.xml') +
    Object.keys(footers).map(id => relation(id, 'footer', id + '.xml')).join('');
  return wordFile(body, '', links, {
    'docs/shared.xml': part('hdr', paragraph('受付時間は日本時間です。')),
    'docs/settings.xml': part('settings', '<q:evenAndOddHeaders q:val="' + Number(evenPages) + '"/>'),
    ...Object.fromEntries(Object.entries(footers).map(([id, content]) => ['docs/' + id + '.xml', part('ftr', paragraph(content))])),
  });
}
