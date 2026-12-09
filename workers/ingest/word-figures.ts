import type { Element } from '@xmldom/xmldom';
import { InvalidOriginal, type Section } from '../../supabase/functions/_shared/sections.ts';
import { child, elements, relatedPart, relationshipId, type OfficeMedia } from './office.ts';
import { readImageSections, validateImage, type ImageOcr } from './image.ts';

export type WordPart = { path: string; rels?: Element };
export type WordImageProgress = {
  images: Record<string, Section[]>;
  save: (path: string, sections: Section[]) => Promise<void>;
};
const drawingNamespace = (el: Element, family: string) =>
  el.namespaceURI === 'http://schemas.openxmlformats.org/drawingml/2006/' + family ||
  el.namespaceURI === 'http://purl.oclc.org/ooxml/drawingml/' + family;
function invalid(): never { throw new InvalidOriginal('invalid_docx'); }
function hiddenDrawing(el: Element) {
  const metadata = drawingNamespace(el, 'wordprocessingDrawing') ? child(el, 'docPr')
    : drawingNamespace(el, 'picture') && el.localName === 'pic' ? child(child(el, 'nvPicPr'), 'cNvPr') : undefined;
  return [el, metadata].some(node => ['true', '1', 'on'].includes(node?.getAttribute('hidden') ?? ''));
}
export function hiddenWordFigure(el: Element) {
  const objects = Array.from(elements(el));
  return objects.length > 0 && objects.every(hiddenDrawing);
}
const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
export function alternateBranch(el: Element) {
  if (el.namespaceURI !== mc || el.localName !== 'AlternateContent') return;
  for (const option of elements(el)) {
    if (option.namespaceURI !== mc) continue;
    if (option.localName === 'Fallback') return option;
    const prefixes = option.getAttribute('Requires')?.trim().split(/\s+/);
    if (option.localName === 'Choice' && prefixes?.every(prefix =>
      ['http://schemas.microsoft.com/office/word/2010/wordprocessingShape',
       'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
       'http://schemas.openxmlformats.org/drawingml/2006/picture',
       'http://schemas.openxmlformats.org/drawingml/2006/diagram',
      ].includes(option.lookupNamespaceURI(prefix) ?? ''))) return option;
  }
  throw new InvalidOriginal('docx_unsupported_content');
}
function drawingText(el: Element, depth = 0): string {
  if (depth > 96) throw new InvalidOriginal('docx_too_complex');
  if (drawingNamespace(el, 'main')) {
    if (el.localName === 't') return el.textContent ?? '';
    if (el.localName === 'br') return '\n';
  }
  const text = Array.from(elements(el), node => drawingText(node, depth + 1)).join('');
  return el.localName === 'p' ? text + '\n' : text;
}
function smartArt(root: Element) {
  if (!drawingNamespace(root, 'diagram') || root.localName !== 'dataModel') return invalid();
  const points = child(root, 'ptLst');
  if (!points) return invalid();
  const labels = new Map<string, string>();
  const lines: string[] = [];
  for (const pt of elements(points)) {
    const body = child(pt, 't'), id = pt.getAttribute('modelId');
    if (!body || !id || !['node', 'asst'].includes(pt.getAttribute('type') || 'node')) continue;
    const label = drawingText(body).trim();
    if (label) {
      const key = '項目' + (labels.size + 1);
      labels.set(id, key);
      lines.push(key + '：' + label);
    }
  }
  const links = child(root, 'cxnLst');
  if (links) for (const link of elements(links)) {
    if ((link.getAttribute('type') || 'parOf') !== 'parOf') continue;
    const parent = labels.get(link.getAttribute('srcId') ?? ''), node = labels.get(link.getAttribute('destId') ?? '');
    if (parent && node) lines.push(parent + ' → ' + node);
  }
  return lines.join('\n');
}

export function wordFigures(word: string, xml: (path: string) => Promise<Element>, { binary, contentType }: OfficeMedia,
  ocr?: ImageOcr, progress?: WordImageProgress) {
  const images = new Map<string, Section[]>();
  return async (figure: Element, story: WordPart, textBox: (body: Element) => Promise<string>) => {
    const descriptions = new Set<string>();
    const body: string[] = [];
    let outputLength = 0;
    function addText(text: string) {
      if (!text) return;
      outputLength += text.length;
      if (outputLength > 512 * 4000 * 2) throw new InvalidOriginal('docx_too_complex');
      body.push(text);
    }
    const pictures = new Set<string>();
    let needsDescription = false;
    function related(el: Element, role: string, name: string) {
      const id = relationshipId(el, name);
      if (!id || !story.rels) return invalid();
      return relatedPart(story.rels, story.path, role, id) ?? invalid();
    }
    async function visit(el: Element, depth: number, inPicture = false): Promise<void> {
      if (depth > 96) throw new InvalidOriginal('docx_too_complex');
      if (hiddenDrawing(el)) return;
      const branch = alternateBranch(el);
      if (branch) return visit(branch, depth + 1, inPicture);
      const name = el.localName;
      const vml = el.namespaceURI === 'urn:schemas-microsoft-com:vml';
      if ((drawingNamespace(el, 'wordprocessingDrawing') && name === 'docPr') ||
          (drawingNamespace(el, 'picture') && name === 'cNvPr') || vml) {
        for (const key of ['descr', 'title', 'alt']) {
          const value = el.getAttribute(key)?.trim();
          if (value) descriptions.add(value);
        }
      }
      if ((drawingNamespace(el, 'main') && name === 'blip') || (vml && name === 'imagedata')) {
        // The original bitmap can include content cropped out of the published figure.
        const fill = el.parentNode as Element;
        const crop = vml ? el : Array.from(elements(fill)).find(node =>
          drawingNamespace(node, 'main') && node.localName === 'srcRect');
        const edges = vml ? ['cropleft', 'cropright', 'croptop', 'cropbottom'] : ['l', 'r', 't', 'b'];
        if (crop && edges.some(key => Number((crop.getAttribute(key) ?? '').replace(/[f%]$/, '')) !== 0)) {
          needsDescription = true;
          return;
        }
        const key = vml ? 'id' : 'embed';
        if (relationshipId(el, key)) pictures.add(related(el, 'image', key));
        else if (relationshipId(el, 'link') || el.hasAttribute('src')) needsDescription = true;
        else return invalid();
        return;
      }
      if (el.namespaceURI === word && name === 'txbxContent') {
        addText(await textBox(el));
        return;
      }
      if (drawingNamespace(el, 'main') && name === 'p') {
        addText(drawingText(el).trim());
        return;
      }
      if (!inPicture && drawingNamespace(el, 'main') && name === 'prstGeom') {
        const shape = el.getAttribute('prst');
        if (shape) addText('図形：' + shape);
      }
      if (drawingNamespace(el, 'diagram') && name === 'relIds') {
        addText(smartArt(await xml(related(el, 'diagramData', 'dm'))));
        return;
      }
      const picture = inPicture || (drawingNamespace(el, 'picture') && name === 'pic');
      for (const node of elements(el)) await visit(node, depth + 1, picture);
    }
    await visit(figure, 0);
    if (needsDescription && !descriptions.size) throw new InvalidOriginal('docx_unreadable_figure');
    for (const path of pictures) {
      const mime = contentType(path);
      if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') {
        if (descriptions.size) continue;
        throw new InvalidOriginal('docx_unreadable_figure');
      }
      let parts = images.get(path) ?? (progress && Object.hasOwn(progress.images, path) ? progress.images[path] : undefined);
      if (!parts) {
        const bytes = await binary(path);
        if (!ocr && descriptions.size) {
          validateImage(bytes, mime);
          continue;
        }
        parts = await readImageSections(bytes, mime, ocr);
        if (progress) await progress.save(path, parts);
        images.set(path, parts);
      }
      for (const part of parts) addText(part.location + '：' + part.text);
    }
    const text = [...descriptions, ...body].filter(Boolean).join('\n');
    if (!text) throw new InvalidOriginal('docx_unreadable_figure');
    return text;
  };
}
