import { ZipReader, Uint8ArrayReader, type FileEntry } from '@zip.js/zip.js/index-native.js';
import { DOMParser, type Element } from '@xmldom/xmldom';
import { InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';
import { OcrError } from './vision.ts';

const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const maxPartBytes = 2 * 1024 * 1024;

function invalid(): never {
  throw new InvalidOriginal('invalid_office');
}
function tooComplex(): never {
  throw new InvalidOriginal('office_too_complex');
}
export function* elements(parent: Element): Generator<Element> {
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1) yield n as Element;
  }
}
export function child(parent: Element | undefined, name: string) {
  if (!parent) return;
  for (const el of elements(parent)) {
    if (el.namespaceURI === parent.namespaceURI && el.localName === name) return el;
  }
}
// Read only the package parts needed for extraction. Bound the bytes actually emitted by the inflater.
async function readPart(entries: Map<string, FileEntry>, path: string) {
  const entry = entries.get(path);
  if (!entry) return invalid();
  if (entry.uncompressedSize > maxPartBytes) return tooComplex();
  const bytes = new Uint8Array(entry.uncompressedSize);
  let length = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        if (chunk.byteLength > bytes.length - length) return invalid();
        bytes.set(chunk, length);
        length += chunk.byteLength;
      },
    }),
    { checkSignature: true },
  );
  if (length !== bytes.length) return invalid();
  return bytes;
}
async function xmlPart(entries: Map<string, FileEntry>, path: string) {
  const bytes = await readPart(entries, path);
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!DOCTYPE/i.test(xml)) return invalid();
  // Cap DOM allocation independently of compression and file size.
  if ((xml.match(/</g)?.length ?? 0) > 48000) return tooComplex();
  const doc = new DOMParser({ onError: invalid }).parseFromString(xml, 'application/xml');
  return doc.documentElement ?? invalid();
}

const relationshipNamespaces = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
];
export function relationshipId(el: Element, name = 'id') {
  for (const ns of relationshipNamespaces) {
    const id = el.getAttributeNS(ns, name);
    if (id) return id;
  }
}

export function relatedPart(root: Element, owner: string, role: string, id?: string) {
  if (root.namespaceURI !== relationships || root.localName !== 'Relationships') return invalid();
  for (const el of elements(root)) {
    if (el.namespaceURI !== relationships || el.localName !== 'Relationship') continue;
    if (id && el.getAttribute('Id') !== id) continue;
    const type = el.getAttribute('Type');
    if (
      type !== 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + role &&
      type !== 'http://purl.oclc.org/ooxml/officeDocument/relationships/' + role
    )
      continue;
    const target = el.getAttribute('Target');
    if (!target || el.getAttribute('TargetMode') === 'External' || /^[a-z]+:|^\/\/|[?#\\]/i.test(target))
      return invalid();
    const resolved = new URL(target, 'https://package.invalid/' + owner);
    if (resolved.host !== 'package.invalid') return invalid();
    return decodeURI(resolved.pathname.slice(1));
  }
}

export function relationshipPath(owner: string) {
  return owner.replace(/(^|\/)([^/]+)$/, '$1_rels/$2.rels');
}
export interface OfficeMedia {
  binary(path: string): Promise<Uint8Array>;
  contentType(path: string): string | null | undefined;
}
export async function readOfficePackage<T>(
  bytes: Uint8Array,
  format: 'docx' | 'xlsx',
  mainType: string,
  parse: (
    main: Element,
    owner: string,
    rels: Element | undefined,
    xml: (path: string) => Promise<Element>,
    hasPart: (path: string) => boolean,
    media: OfficeMedia,
  ) => T | Promise<T>,
) {
  const zip = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false, strictness: 'strict' });
  try {
    const entries = new Map<string, FileEntry>();
    let expanded = 0,
      count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      if (++count > 512 || (expanded += entry.uncompressedSize) > 16 * 1024 * 1024) return tooComplex();
      if (entry.encrypted) return invalid();
      if (!entry.directory) entries.set(entry.filename, entry);
    }
    const main = relatedPart(await xmlPart(entries, '_rels/.rels'), '', 'officeDocument');
    if (!main) return invalid();
    const types = await xmlPart(entries, '[Content_Types].xml');
    if (types.namespaceURI !== contentTypes || types.localName !== 'Types') return invalid();
    const declarations = Array.from(elements(types)).filter((el) => el.namespaceURI === contentTypes);
    const contentType = (path: string) => (
      declarations.find(
        (el) => el.localName === 'Override' && el.getAttribute('PartName') === '/' + path,
      ) ??
      declarations.find(
        (el) =>
          el.localName === 'Default' &&
          el.getAttribute('Extension')?.toLowerCase() === path.split('.').pop()?.toLowerCase(),
      ))?.getAttribute('ContentType');
    if (contentType(main) !== mainType) return invalid();
    const rels = relationshipPath(main);
    const xml = (path: string) => xmlPart(entries, path);
    const hasPart = (path: string) => entries.has(path);
    return await parse(await xml(main), main, hasPart(rels) ? await xml(rels) : undefined,
      xml, hasPart, { binary: path => readPart(entries, path), contentType });
  } catch (error) {
    if (error instanceof OcrError) throw error;
    if (error instanceof InvalidOriginal) {
      if (error.message === 'office_too_complex') throw new InvalidOriginal(format + '_too_complex');
      if (error.message !== 'invalid_office') throw error;
    }
    throw new InvalidOriginal('invalid_' + format);
  } finally {
    await zip.close();
  }
}
