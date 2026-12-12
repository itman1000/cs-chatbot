import { readFile, readdir } from 'node:fs/promises';

const root = new URL('../fixtures/', import.meta.url);
const regression = new URL('regression/', root);
const regressionFiles = new Set(await readdir(regression));

export function readFixture(filename: string) {
  return readFile(new URL(filename, regressionFiles.has(filename) ? regression : root));
}
