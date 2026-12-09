import type { Element } from '@xmldom/xmldom';
import { child, elements, readOfficePackage, relatedPart, relationshipId } from './office.ts';
import { InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';

function named(el: Element | undefined, name: string) {
  return el
    ? Array.from(elements(el)).filter((n) => n.namespaceURI === el.namespaceURI && n.localName === name)
    : [];
}
export async function workbookSheets(bytes: Uint8Array) {
  return readOfficePackage(bytes, 'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    (book, owner, rels, _xml, hasPart) => {
      if (book.localName !== 'workbook' || !rels ||
        !['http://schemas.openxmlformats.org/spreadsheetml/2006/main',
          'http://purl.oclc.org/ooxml/spreadsheetml/main'].includes(book.namespaceURI ?? '')) throw new InvalidOriginal('invalid_xlsx');
      const sheets = named(child(book, 'sheets'), 'sheet').map(sheet => {
        const id = relationshipId(sheet), name = sheet.getAttribute('name');
        if (!name || name.length > 31 || !id) throw new InvalidOriginal('invalid_xlsx');
        const part = ['worksheet', 'chartsheet', 'dialogsheet'].map(role => relatedPart(rels, owner, role, id)).find(Boolean);
        if (!part || !hasPart(part)) throw new InvalidOriginal('invalid_xlsx');
        return name;
      });
      if (!sheets.length || new Set(sheets).size !== sheets.length) throw new InvalidOriginal('invalid_xlsx');
      return sheets;
    });
}
