import type { Element } from '@xmldom/xmldom';
import { InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';
import { child, elements } from './office.ts';

function invalid(): never {
  throw new InvalidOriginal('docx_invalid_table');
}
function attr(el: Element) {
  return el.getAttributeNS(el.namespaceURI, 'val');
}
function gridSize(properties: Element | undefined, name: string, fallback: number) {
  const element = child(properties, name);
  if (!element) return fallback;
  const raw = attr(element) ?? '';
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < fallback) return invalid();
  return count;
}
function merge(properties: Element | undefined, name: string) {
  const element = child(properties, name);
  if (!element) return;
  const mode = attr(element) ?? 'continue';
  if (mode !== 'continue' && mode !== 'restart') return invalid();
  return mode;
}
function tableChildren(el: Element, item: string, properties: string[]) {
  const result: Element[] = [];
  for (const node of elements(el)) {
    if (node.namespaceURI !== el.namespaceURI) return invalid();
    if (node.localName === item) result.push(node);
    else if (!properties.includes(node.localName ?? '')) return invalid();
  }
  if (!result.length) return invalid();
  return result;
}
type Cell = { column: number; lastColumn: number; row: number; lastRow: number; texts: string[] };
type RowCell = { cell: Cell; vertical?: 'restart' | 'continue' };
const range = (a: number, b: number) => a === b ? String(a) : a + '〜' + b;

export async function wordTable(table: Element, readCell: (el: Element) => Promise<string>) {
  const rows = tableChildren(table, 'tr', ['tblPr', 'tblGrid']);
  const output: Cell[][] = [];
  const headers: boolean[] = [];
  let preceding = new Map<number, Cell>();
  let simple = true;
  let width: number | undefined;
  for (const [index, row] of rows.entries()) {
    const properties = child(row, 'trPr');
    if (child(properties, 'del') || child(properties, 'trPrChange')) return invalid();
    const header = child(properties, 'tblHeader');
    headers.push(!!header && !['false', '0', 'off'].includes(attr(header) ?? ''));
    const before = gridSize(properties, 'gridBefore', 0);
    const after = gridSize(properties, 'gridAfter', 0);
    if (before || after) simple = false;
    let column = before + 1;
    const logical: RowCell[] = [];
    let horizontal: RowCell | undefined;
    for (const tc of tableChildren(row, 'tc', ['trPr', 'tblPrEx'])) {
      const format = child(tc, 'tcPr');
      if (['cellMerge', 'cellDel', 'tcPrChange'].some(key => child(format, key))) return invalid();
      const span = gridSize(format, 'gridSpan', 1);
      if (!Number.isSafeInteger(column + span)) return invalid();
      const h = merge(format, 'hMerge'), v = merge(format, 'vMerge');
      const text = await readCell(tc);
      if (span > 1 || h || v) simple = false;
      if (h === 'continue') {
        if (!horizontal || (v && horizontal.vertical !== v)) return invalid();
        horizontal.cell.lastColumn = column + span - 1;
        if (text) horizontal.cell.texts.push(text);
      } else {
        const cell = { column, lastColumn: column + span - 1, row: index + 1, lastRow: index + 1,
          texts: text ? [text] : [] };
        const entry: RowCell = { cell, vertical: v };
        logical.push(entry);
        horizontal = h === 'restart' ? entry : undefined;
      }
      column += span;
    }
    const count = column - 1 + after;
    if (width !== undefined && width !== count) simple = false;
    width = count;
    const next = new Map<number, Cell>();
    const origins: Cell[] = [];
    for (const { cell, vertical } of logical) {
      if (vertical === 'continue') {
        const origin = preceding.get(cell.column);
        if (!origin || origin.lastColumn !== cell.lastColumn) return invalid();
        origin.lastRow = cell.row;
        origin.texts.push(...cell.texts);
        next.set(cell.column, origin);
      } else {
        origins.push(cell);
        if (vertical === 'restart') next.set(cell.column, cell);
      }
    }
    preceding = next;
    output.push(origins);
  }
  if (!output.some(row => row.some(cell => cell.texts.length))) return '';
  if (!simple) {
    return output.flatMap(row => row.map(cell => {
      const position = range(cell.row, cell.lastRow) + '行・' + range(cell.column, cell.lastColumn) + '列';
      return position + (headers[cell.row - 1] ? '（見出し）' : '') + '：' + (cell.texts.join('\n') || '（空欄）');
    })).join('\n');
  }
  const lines = output.map(row => '| ' + row.map(cell =>
    cell.texts.join('\n').replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('\n', '<br>')
  ).join(' | ') + ' |');
  if (headers[0]) lines.splice(1, 0, '| ' + output[0].map(() => '---').join(' | ') + ' |');
  return lines.join('\n');
}
