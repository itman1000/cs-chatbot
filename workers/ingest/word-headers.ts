import type { Element } from '@xmldom/xmldom';
import { InvalidOriginal, type Section } from '../../supabase/functions/_shared/sections.ts';
import { child, elements, relatedPart, relationshipId } from './office.ts';
import type { WordPart } from './word-figures.ts';

export interface WordSection {
  body: Section[];
  properties?: Element;
  heading: string;
}

function enabled(setting?: Element) {
  return !!setting && !['false', 'off', '0'].includes(setting.getAttributeNS(setting.namespaceURI, 'val') ?? '');
}

function pageLabel(type: string, firstPage: boolean, evenPages: boolean) {
  if (type === 'first') return ['（先頭ページ）', ' (first page)'];
  if (!evenPages) return firstPage ? ['（先頭ページ以外）', ' (except first page)'] : ['', ''];
  const parity = type === 'even' ? '偶数ページ' : '奇数ページ';
  const parityEn = type === 'even' ? 'even pages' : 'odd pages';
  return ['（' + parity + (firstPage ? '・先頭を除く）' : '）'),
    ' (' + parityEn + (firstPage ? ', excluding first page)' : ')')];
}

export async function withHeadersAndFooters(
  groups: WordSection[], word: string, main: WordPart, xml: (path: string) => Promise<Element>,
  read: (root: Element, path: string) => Promise<Section[]>,
) {
  const references = groups.map(({ properties }) => properties ? Array.from(elements(properties)).filter(el =>
    el.namespaceURI === word && (el.localName === 'headerReference' || el.localName === 'footerReference')) : []);
  if (!references.some(refs => refs.length)) return groups.flatMap(group => group.body);
  const settingsPath = main.rels && relatedPart(main.rels, main.path, 'settings');
  const settings = settingsPath ? await xml(settingsPath) : undefined;
  if (settings && (settings.namespaceURI !== word || settings.localName !== 'settings')) throw new InvalidOriginal('invalid_docx');
  const evenPages = enabled(child(settings, 'evenAndOddHeaders'));
  const inherited = new Map<string, Element>();
  const cache = new Map<string, Section[]>();
  const result: Section[] = [];
  for (const [i, group] of groups.entries()) {
    const scope = groups.length > 1 ? 'セクション' + (i + 1) + ' › ' : '';
    const scopeEn = groups.length > 1 ? 'Section ' + (i + 1) + ' › ' : '';
    const firstPage = enabled(child(group.properties, 'titlePg'));
    for (const part of group.body) result.push(scope ? {
      location: scope + part.location, locationEn: scopeEn + (part.locationEn ?? part.location), text: part.text,
    } : part);
    for (const ref of references[i]) {
      const type = ref.getAttributeNS(word, 'type');
      if (!['first', 'default', 'even'].includes(type ?? '')) throw new InvalidOriginal('invalid_docx');
      inherited.set(ref.localName + ':' + type, ref);
    }
    // References omitted in this section inherit the previous section's variant.
    for (const [key, ref] of inherited) {
      const [element, type] = key.split(':');
      if (type === 'first' && !firstPage) continue;
      if (type === 'even' && !evenPages) continue;
      const header = element === 'headerReference';
      const id = relationshipId(ref);
      const path = id && main.rels && relatedPart(main.rels, main.path, header ? 'header' : 'footer', id);
      if (!path) throw new InvalidOriginal('invalid_docx');
      const cacheKey = element + ':' + path;
      let parts = cache.get(cacheKey);
      if (!parts) {
        const root = await xml(path);
        if (root.namespaceURI !== word || root.localName !== (header ? 'hdr' : 'ftr'))
          throw new InvalidOriginal('invalid_docx');
        parts = await read(root, path);
        cache.set(cacheKey, parts);
      }
      const [variant, variantEn] = pageLabel(type, firstPage, evenPages);
      const heading = group.heading ? group.heading + ' › ' : '';
      const location = scope + heading + (header ? 'ヘッダー' : 'フッター') + variant;
      const locationEn = scopeEn + heading + (header ? 'Header' : 'Footer') + variantEn;
      for (const part of parts) result.push({
        location: location + (part.location ? ' › ' + part.location : ''),
        locationEn: locationEn + (part.location ? ' › ' + (part.locationEn ?? part.location) : ''),
        text: part.text,
      });
      if (result.length > 512) throw new InvalidOriginal('too_many_sections');
    }
  }
  return result;
}
