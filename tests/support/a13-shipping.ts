import assert from 'node:assert/strict';
import { child, readOfficePackage, relatedPart, relationshipId } from '../../workers/ingest/office.ts';

function coordinates(address: string) {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(address);
  assert.ok(match, 'セル番地を読めません: ' + address);
  const column = [...match[1]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
  return { column, row: Number(match[2]) };
}

// This fixture uses inline strings and numeric values.
export async function citedShippingCells(original: Uint8Array, location: string) {
  const ranges = location.split('、').map(part => {
    const space = part.lastIndexOf(' ');
    const [first, last = first] = part.slice(space + 1).split(':');
    return { sheet: part.slice(0, space), first: coordinates(first), last: coordinates(last) };
  });
  return readOfficePackage(original, 'xlsx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', async (book, owner, rels, xml) => {
      assert.ok(rels);
      const values = new Map<string, string>();
      for (const sheet of Array.from(book.getElementsByTagName('sheet'))) {
        const name = sheet.getAttribute('name');
        const selected = ranges.filter(range => range.sheet === name);
        if (!selected.length) continue;
        const part = relatedPart(rels, owner, 'worksheet', relationshipId(sheet));
        assert.ok(part);
        for (const cell of Array.from((await xml(part)).getElementsByTagName('c'))) {
          const address = cell.getAttribute('r')!;
          const { column, row } = coordinates(address);
          if (selected.some(r => column >= r.first.column && column <= r.last.column && row >= r.first.row && row <= r.last.row)) {
            const value = child(cell, 'v') ?? child(cell, 'is');
            if (value) values.set(name + '!' + address, value.textContent ?? '');
          }
        }
      }
      return values;
    });
}
