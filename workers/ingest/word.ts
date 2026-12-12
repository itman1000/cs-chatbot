import type { Element } from '@xmldom/xmldom';
import { InvalidOriginal, type Section } from '../../supabase/functions/_shared/sections.ts';
import { child, elements, readOfficePackage, relatedPart, relationshipPath } from './office.ts';
import { wordTable } from './word-table.ts';
import { withHeadersAndFooters, type WordSection } from './word-headers.ts';
import { alternateBranch, hiddenWordFigure, wordFigures, type WordPart, type WordImageProgress } from './word-figures.ts';
import type { ImageOcr } from './image.ts';

const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
function invalid(): never {
  throw new InvalidOriginal('invalid_docx');
}
function tooComplex(): never {
  throw new InvalidOriginal('docx_too_complex');
}
function attr(el: Element | undefined, name = 'val') {
  return el?.getAttributeNS(el.namespaceURI, name) ?? '';
}

function outlineLevel(properties: Element | undefined) {
  const raw = attr(child(properties, 'outlineLvl'));
  return /^[0-9]$/.test(raw) ? Number(raw) + 1 : undefined; // 10 means body text.
}
type Style = { level?: number; base: string };
function paragraphStyles(root: Element | undefined, word: string) {
  const styles = new Map<string, Style>();
  if (root) {
    if (root.namespaceURI !== word || root.localName !== 'styles') return invalid();
    for (const el of elements(root)) {
      if (el.namespaceURI !== word || el.localName !== 'style' || attr(el, 'type') !== 'paragraph')
        continue;
      const name = attr(child(el, 'name'));
      const heading = /^(?:heading|見出し)\s*([1-9])$/i.exec(name);
      styles.set(attr(el, 'styleId'), {
        level: outlineLevel(child(el, 'pPr')) ?? (heading ? Number(heading[1]) : undefined),
        base: attr(child(el, 'basedOn')),
      });
    }
  }
  return (pPr: Element | undefined) => {
    const direct = outlineLevel(pPr);
    if (direct !== undefined) return direct;
    let id = attr(child(pPr, 'pStyle'));
    const seen = new Set<string>();
    while (id) {
      if (seen.has(id)) return invalid();
      if (seen.size > 96) return tooComplex();
      seen.add(id);
      const style = styles.get(id);
      if (style?.level !== undefined) return style.level;
      if (!style) return Number(/^(?:heading|見出し)\s*([1-9])$/i.exec(id)?.[1] ?? 10);
      id = style.base;
    }
    return 10;
  };
}

const ignored = new Set(['pPr', 'rPr', 'sdtPr', 'sectPr', 'tcPr', 'del', 'moveFrom', 'instrText', 'delText']);
const unsupported = new Set(['object', 'altChunk', 'sym']);
type Context = { story: WordPart; details: Section[]; prefix: string; prefixEn?: string; insideNote: boolean };
type Emit = (text: string, level?: number, sectionEnd?: Element) => void;

export async function readWordSections(bytes: Uint8Array, imageOcr?: ImageOcr, progress?: WordImageProgress) {
  return readOfficePackage(bytes, 'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    async (doc, owner, rels, xml, hasPart, media) => {
      const word = doc.namespaceURI ?? '';
      if (!wordNamespaces.has(word) || doc.localName !== 'document') return invalid();
      const body = child(doc, 'body');
      if (!body) return invalid();
      const style = rels && relatedPart(rels, owner, 'styles');
      const getLevel = paragraphStyles(style ? await xml(style) : undefined, word);
      const figureText = wordFigures(word, xml, media, imageOcr, progress);
      const noteParts = new Map<string, { story: WordPart; entries: Map<string, Element> }>();
      const usedNotes = new Map<string, string>();
      const counts = { footnote: 0, endnote: 0, figure: 0, nestedTable: 0 };
      let detailCount = 0, detailLength = 0;

      async function detail(ctx: Context, label: string, labelEn: string, read: (nested: Context) => Promise<string>) {
        if (++detailCount > 512) throw new InvalidOriginal('too_many_sections');
        const location = ctx.prefix ? ctx.prefix + ' › ' + label : label;
        const locationEn = ctx.prefixEn ? ctx.prefixEn + ' › ' + labelEn : labelEn;
        const part = { location, locationEn, text: '' };
        ctx.details.push(part);
        part.text = await read({ ...ctx, prefix: location, prefixEn: locationEn });
        if (!part.text.trim()) return invalid();
        detailLength += part.text.length;
        if (detailLength > 512 * 4000 * 2) return tooComplex();
        return '〔' + label + '〕';
      }
      async function note(el: Element, kind: 'footnote' | 'endnote', ctx: Context, depth: number) {
        if (ctx.insideNote) return invalid();
        const id = attr(el, 'id');
        const key = kind + ':' + id, prior = usedNotes.get(key);
        if (prior) return '〔' + prior + '〕';
        let notes = noteParts.get(kind);
        if (!notes) {
          const path = rels && relatedPart(rels, owner, kind + 's');
          if (!path) return invalid();
          const root = await xml(path);
          if (root.localName !== kind + 's' || root.namespaceURI !== word) return invalid();
          const entries = new Map<string, Element>();
          for (const item of elements(root)) {
            if (item.localName !== kind || item.namespaceURI !== word ||
                !['', 'normal'].includes(attr(item, 'type'))) continue;
            const id = attr(item, 'id');
            if (!id || entries.has(id)) return invalid();
            entries.set(id, item);
          }
          const relPath = relationshipPath(path);
          notes = { story: { path, rels: hasPart(relPath) ? await xml(relPath) : undefined }, entries };
          noteParts.set(kind, notes);
        }
        const entry = notes.entries.get(id);
        if (!entry) return invalid();
        const label = (kind === 'footnote' ? '脚注' : '文末脚注') + ++counts[kind];
        usedNotes.set(key, label);
        const story = notes.story;
        return detail(ctx, label, (kind === 'footnote' ? 'Footnote ' : 'Endnote ') + counts[kind], async sub =>
          await fragment(entry, { ...sub, story, insideNote: true }, depth + 1) || '（本文なし）');
      }
      function skipped(el: Element) {
        if (el.namespaceURI !== word) return false;
        if (ignored.has(el.localName ?? '')) return true;
        const hidden = el.localName === 'r' && child(child(el, 'rPr'), 'vanish');
        return hidden && !['false', '0', 'off'].includes(attr(hidden));
      }
      function check(el: Element, depth: number) {
        if (depth > 96) return tooComplex();
        if ((el.namespaceURI === word && unsupported.has(el.localName ?? '')) || el.namespaceURI?.endsWith('/math'))
          throw new InvalidOriginal('docx_unsupported_content');
      }
      async function inline(el: Element, ctx: Context, depth: number, runs: string[]): Promise<void> {
        check(el, depth);
        if (skipped(el)) return;
        const branch = alternateBranch(el);
        if (branch) return inline(branch, ctx, depth + 1, runs);
        if (el.namespaceURI === word) {
          switch (el.localName) {
            case 'drawing': case 'pict':
              if (hiddenWordFigure(el)) return;
              runs.push(await detail(ctx, '図' + ++counts.figure, 'Figure ' + counts.figure, sub =>
                figureText(el, ctx.story, box => fragment(box, sub, depth + 1))));
              return;
            case 'footnoteReference': case 'endnoteReference':
              runs.push(await note(el, el.localName === 'footnoteReference' ? 'footnote' : 'endnote', ctx, depth));
              return;
            case 't': runs.push(el.textContent ?? ''); return;
            case 'br': case 'cr': runs.push('\n'); return;
            case 'tab': runs.push('\t'); return;
            case 'noBreakHyphen': runs.push('‑'); return;
            case 'softHyphen': runs.push('\u00ad'); return;
          }
        }
        for (const node of elements(el)) await inline(node, ctx, depth + 1, runs);
      }
      async function blocks(el: Element, ctx: Context, depth: number, emit: Emit, inCell: boolean): Promise<void> {
        check(el, depth);
        if (skipped(el)) return;
        const branch = alternateBranch(el);
        if (branch) return blocks(branch, ctx, depth + 1, emit, inCell);
        if (el.namespaceURI === word && el.localName === 'p') {
          const runs: string[] = [];
          await inline(el, ctx, depth, runs);
          const properties = child(el, 'pPr');
          emit(runs.join('').trim(), getLevel(properties), inCell ? undefined : child(properties, 'sectPr'));
          return;
        }
        if (el.namespaceURI === word && el.localName === 'tbl') {
          const render = (sub: Context) => wordTable(el, tc => fragment(tc, sub, depth + 2, true));
          const text = inCell ? await detail(ctx, '入れ子表' + ++counts.nestedTable, 'Nested table ' + counts.nestedTable,
            async sub => await render(sub) || '（空の表）') : await render(ctx);
          emit(text);
          return;
        }
        for (const node of elements(el)) await blocks(node, ctx, depth + 1, emit, inCell);
      }
      async function fragment(el: Element, ctx: Context, depth: number, inCell = false) {
        const lines: string[] = [];
        await blocks(el, ctx, depth, text => { if (text) lines.push(text); }, inCell);
        return lines.join('\n');
      }

      const groups: WordSection[] = [], headings: string[] = [];
      const chapterNames = new Set<string>();
      let sections: Section[] = [], bodySections = 0;
      const context: Context = { story: { path: owner, rels }, details: [], prefix: '', insideNote: false };
      let location = '本文', paragraphs: string[] = [], details: Section[] = [];
      function flush() {
        const locationEn = headings.length ? location : 'Body';
        if (paragraphs.length) sections.push({ location, ...(!headings.length && { locationEn }), text: paragraphs.join('\n\n') });
        for (const part of details) sections.push({
          location: location + ' › ' + part.location,
          locationEn: locationEn + ' › ' + (part.locationEn ?? part.location),
          text: part.text,
        });
        if (bodySections + sections.length > 512) throw new InvalidOriginal('too_many_sections');
        paragraphs = [];
        details = [];
      }
      function endSection(properties?: Element) {
        flush();
        groups.push({ properties, body: sections, heading: chapterNames.size === 1 ? [...chapterNames][0] : '' });
        bodySections += sections.length;
        sections = [];
        chapterNames.clear();
      }
      await blocks(body, context, 0, (text, level = 10, sectionEnd) => {
        if (text && level <= 9) {
          flush();
          headings.length = level - 1;
          headings.push(text);
          location = headings.filter(Boolean).join(' › ');
          if (location.length > 1024) throw new InvalidOriginal('heading_too_long');
        } else if (text) paragraphs.push(text);
        if (text) chapterNames.add(headings.find(Boolean) ?? '');
        details.push(...context.details.splice(0));
        if (sectionEnd) endSection(sectionEnd);
      }, false);
      endSection(child(body, 'sectPr'));
      return withHeadersAndFooters(groups, word, context.story, xml, async (root, path) => {
        const relationships = relationshipPath(path);
        const ctx: Context = { story: { path, rels: hasPart(relationships) ? await xml(relationships) : undefined },
          prefix: '', details: [], insideNote: false };
        const text = await fragment(root, ctx, 0);
        return text ? [{ location: '', text }, ...ctx.details] : ctx.details;
      });
    });
}
