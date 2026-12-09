// Rectangular rate tables supported by the offline demo only.
import type { Element } from '@xmldom/xmldom';
import { child, elements, readOfficePackage, relatedPart, relationshipPath } from '../workers/ingest/office.ts';
import { InvalidOriginal, type Section } from '../supabase/functions/_shared/sections.ts';

type Value = string | number;
type Cell = { value: Value; type: 'text' | 'number' | 'date' };
export interface Column {
  key: string;
  name: string;
  unit: string;
  type: Cell['type'];
  role: 'condition' | 'upper' | 'price';
}
interface SheetSection extends Section {
  sheetRow: { sheet: string; row: number; columns: Column[]; values: Record<string, Value> };
}
function reject(code = 'xlsx_layout'): never {
  throw new InvalidOriginal(code);
}
function named(el: Element | undefined, name: string) {
  return el
    ? Array.from(elements(el)).filter((n) => n.namespaceURI === el.namespaceURI && n.localName === name)
    : [];
}
function relationshipId(el: Element) {
  return (
    el.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ??
    el.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id')
  );
}
async function structuredRange(sheet: Element, owner: string, xml: (path: string) => Promise<Element>) {
  const parts = named(child(sheet, 'tableParts'), 'tablePart');
  if (!parts.length) return;
  if (parts.length !== 1) return reject('xlsx_unsupported');
  const id = relationshipId(parts[0]);
  const path = id && relatedPart(await xml(relationshipPath(owner)), owner, 'table', id);
  if (!path) return reject('invalid_xlsx');
  const table = await xml(path);
  if (table.localName !== 'table' || table.namespaceURI !== sheet.namespaceURI)
    return reject('invalid_xlsx');
  if (
    Number(table.getAttribute('totalsRowCount') ?? 0) > 0 ||
    table.getAttribute('headerRowCount') === '0' ||
    named(child(table, 'tableColumns'), 'tableColumn').some(
      (c) => child(c, 'calculatedColumnFormula') || child(c, 'totalsRowFormula'),
    )
  )
    return reject('xlsx_unsupported');
  return table.getAttribute('ref') ?? reject('invalid_xlsx');
}
function richText(el: Element) {
  return Array.from(elements(el))
    .filter((n) => n.namespaceURI === el.namespaceURI)
    .map((n) =>
      n.localName === 't' ? n.textContent : n.localName === 'r' ? child(n, 't')?.textContent : '',
    )
    .join('');
}
function isoDate(raw: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(raw)) return reject('xlsx_unsupported');
  const time = Date.parse(raw + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== raw) return reject();
  return raw;
}
function numberFormats(styles?: Element) {
  const custom = new Map(
    named(child(styles, 'numFmts'), 'numFmt').map((n) => [
      n.getAttribute('numFmtId'),
      n.getAttribute('formatCode') ?? '',
    ]),
  );
  return named(child(styles, 'cellXfs'), 'xf').map((x) => {
    const id = Number(x.getAttribute('numFmtId') ?? 0);
    if ([14, 15, 16, 17].includes(id)) return 'date';
    if ([0, 1, 2, 3, 4].includes(id)) return 'number';
    const f = (custom.get(String(id)) ?? '').toLowerCase();
    if (/^(?:y{2,4}[-/]m{1,2}[-/]d{1,2}|m{1,2}\/d{1,2}\/y{2,4}|y{2,4}"年"m{1,2}"月"d{1,2}"日")$/.test(f))
      return 'date';
    if (/^(?:#,##)?0(?:\.0+)?$/.test(f)) return 'number';
    return 'unsupported';
  });
}
function readCell(
  el: Element,
  strings: string[],
  formats: string[],
  epoch1904: boolean,
): Cell | undefined {
  if (child(el, 'f')) return reject('xlsx_unsupported');
  const type = el.getAttribute('t') ?? 'n',
    v = child(el, 'v')?.textContent,
    inline = child(el, 'is');
  if (!v && !inline) return;
  if (type === 's' || type === 'inlineStr' || type === 'str') {
    const raw =
      type === 's'
        ? /^\d+$/.test(v ?? '')
          ? strings[Number(v)]
          : undefined
        : type === 'inlineStr' && inline
          ? richText(inline)
          : v;
    if (typeof raw !== 'string') return reject('invalid_xlsx');
    if (raw.trim().length > 200) return reject('xlsx_too_complex');
    return raw.trim() ? { value: raw.trim(), type: 'text' } : undefined;
  }
  if (type === 'd')
    return { value: isoDate((v ?? '').replace(/T00:00:00(?:\.0+)?Z?$/, '')), type: 'date' };
  if (type !== 'n' || !v || !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(v))
    return reject('xlsx_unsupported');
  const value = Number(v);
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return reject();
  const style = Number(el.getAttribute('s') ?? 0);
  const format = formats[style] ?? (style === 0 && !formats.length ? 'number' : 'unsupported');
  if (format === 'unsupported') return reject('xlsx_unsupported');
  if (format === 'date') {
    if (!Number.isInteger(value) || value < 0 || value > 2958465 || (!epoch1904 && value === 60))
      return reject('xlsx_unsupported');
    const base = epoch1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, value < 60 ? 31 : 30);
    return {
      value: isoDate(new Date(base + value * 86400000).toISOString().slice(0, 10)),
      type: 'date',
    };
  }
  return { value, type: 'number' };
}
function parseColumn(key: string, header: Cell, value: Cell): Column {
  if (header.type !== 'text') return reject();
  const normalized = String(header.value).normalize('NFKC');
  const m = /^([^()]+?)(?:\s*\(([^()]+)\))?$/.exec(normalized);
  if (!m || normalized.length > 100) return reject();
  const name = m[1].trim(),
    unit = (m[2] ?? '').trim().replaceAll('/', '／');
  if (!name) return reject();
  const role = /^円(?:／[^／\s]+)?$/.test(unit)
    ? 'price'
    : name.includes('上限') && value.type === 'number'
      ? 'upper'
      : 'condition';
  if (role === 'price' && value.type !== 'number') return reject();
  return { key, name, unit, type: value.type, role };
}
function sheetRows(
  sheet: string,
  root: Element,
  strings: string[],
  formats: string[],
  epoch: boolean,
  remaining: number,
  range?: string,
) {
  if (root.localName !== 'worksheet' || !child(root, 'sheetData')) return reject('invalid_xlsx');
  for (const name of ['mergeCells', 'drawing', 'legacyDrawing', 'oleObjects', 'picture', 'extLst']) {
    if (child(root, name)) return reject('xlsx_unsupported');
  }
  if (
    named(child(root, 'cols'), 'col').some((c) => ['true', '1'].includes(c.getAttribute('hidden') ?? ''))
  )
    return reject('xlsx_unsupported');
  let headers: Map<string, Cell> | undefined,
    columns: Column[] | undefined,
    headerRow = 0,
    lastRow = 0;
  const result: SheetSection[] = [];
  for (const row of named(child(root, 'sheetData'), 'row')) {
    const n = Number(row.getAttribute('r'));
    if (!Number.isSafeInteger(n) || n <= lastRow || n > 1048576) return reject('invalid_xlsx');
    lastRow = n;
    const cells = new Map<string, Cell>();
    for (const cell of named(row, 'c')) {
      const ref = /^([A-Z]{1,3})([1-9]\d*)$/.exec(cell.getAttribute('r') ?? '');
      if (!ref || Number(ref[2]) !== n || cells.has(ref[1])) return reject('invalid_xlsx');
      const val = readCell(cell, strings, formats, epoch);
      if (val) cells.set(ref[1], val);
    }
    if (!cells.size) continue;
    if (['1', 'true'].includes(row.getAttribute('hidden') ?? '')) return reject('xlsx_unsupported');
    if (!headers) {
      headerRow = n;
      if (cells.size < 2 || cells.size > 16) return reject();
      headers = new Map([...cells].sort(([a], [b]) => a.length - b.length || a.localeCompare(b)));
      continue;
    }
    if (cells.size !== headers.size || [...headers.keys()].some((k) => !cells.has(k))) return reject();
    if (!columns) {
      columns = [...headers].map(([k, h]) => parseColumn(k, h, cells.get(k)!));
      if (
        columns.filter((c) => c.role === 'price').length !== 1 ||
        new Set(columns.map((c) => c.name)).size !== columns.length
      )
        return reject();
    }
    if (result.length >= remaining) return reject('xlsx_too_complex');
    const values: Record<string, Value> = {},
      lines: string[] = [];
    for (const col of columns) {
      const data = cells.get(col.key)!;
      if (data.type !== col.type || (col.role === 'price' && Number(data.value) < 0)) return reject();
      values[col.key] = data.value;
      lines.push(col.name + '：' + data.value + col.unit);
    }
    const text = lines.join('、');
    if (text.length > 4000) return reject('xlsx_too_complex');
    result.push({
      location: sheet + ' ' + n + '行目（' + columns[0].key + n + ':' + columns.at(-1)!.key + n + '）',
      text,
      sheetRow: { sheet, row: n, columns, values },
    });
  }
  if (headers && !result.length) return reject();
  if (
    range &&
    (!columns ||
      range !== columns[0].key + headerRow + ':' + columns.at(-1)!.key + result.at(-1)!.sheetRow.row)
  )
    return reject('xlsx_unsupported');
  return result;
}
export async function readFixtureRateRows(bytes: Uint8Array) {
  return readOfficePackage(
    bytes,
    'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    async (book, owner, rels, xml) => {
      if (
        !rels ||
        book.localName !== 'workbook' ||
        ![
          'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
          'http://purl.oclc.org/ooxml/spreadsheetml/main',
        ].includes(book.namespaceURI ?? '')
      )
        return reject('invalid_xlsx');
      const stringsPath = relatedPart(rels, owner, 'sharedStrings'),
        stylesPath = relatedPart(rels, owner, 'styles');
      const strings = stringsPath ? named(await xml(stringsPath), 'si').map(richText) : [];
      const formats = numberFormats(stylesPath ? await xml(stylesPath) : undefined);
      const epoch = ['1', 'true'].includes(child(book, 'workbookPr')?.getAttribute('date1904') ?? '');
      const result: SheetSection[] = [],
        names = new Set<string>(),
        paths = new Set<string>();
      for (const sheet of named(child(book, 'sheets'), 'sheet')) {
        if (['hidden', 'veryHidden'].includes(sheet.getAttribute('state') ?? '')) continue;
        const name = sheet.getAttribute('name') ?? '';
        const id = relationshipId(sheet);
        if (!id || !name || name.length > 31 || names.has(name)) return reject('invalid_xlsx');
        const path = relatedPart(rels, owner, 'worksheet', id);
        if (!path || paths.has(path)) return reject('invalid_xlsx');
        names.add(name);
        paths.add(path);
        const root = await xml(path);
        if (root.namespaceURI !== book.namespaceURI) return reject('invalid_xlsx');
        result.push(
          ...sheetRows(
            name,
            root,
            strings,
            formats,
            epoch,
            512 - result.length,
            await structuredRange(root, path, xml),
          ),
        );
      }
      if (!result.length) return reject('xlsx_layout');
      return result;
    },
  );
}
