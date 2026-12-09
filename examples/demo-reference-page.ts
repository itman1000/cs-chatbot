import { readFile } from 'node:fs/promises';
import { pageText, type ReadOptions } from '../supabase/functions/_shared/public-page.ts';
import type { SearchWeb } from '../workers/answer/research-client.ts';
import { solWebSearch } from '../workers/answer/sol-search.ts';
import type { PageReader } from '../supabase/functions/_shared/web-research.ts';

export const officeUrl = 'https://aonami.example.test/office';
export const helpIndexUrl = 'https://help.namihi.example.test/';
export const pairingHelpUrl = helpIndexUrl + 'pairing';
export const indicatorUrl = 'https://docs.nagiiro.example.test/indicator';
const fixtures = [
  { url: officeUrl, path: '/demo-help/aonami/office', file: 'office.html' },
  { url: helpIndexUrl, path: '/demo-help/namihi/', file: 'help-index.html' },
  { url: pairingHelpUrl, path: '/demo-help/namihi/pairing', file: 'pairing.html' },
  { url: indicatorUrl, path: '/demo-help/nagiiro/indicator', file: 'indicator.html' },
];

export function demoReferenceUrl(url: string, origin: string) {
  const page = fixtures.find(page => page.url === url);
  return page ? origin + page.path : url;
}

function readFixture(file: string) {
  return readFile(new URL('../tests/fixtures/web/' + file, import.meta.url), 'utf8');
}

export function demoHelpHtml(path: string) {
  const page = fixtures.find(page => page.path === path);
  if (page) return readFixture(page.file);
}

export async function readDemoReferencePage(url: string, readOnline?: PageReader, options?: ReadOptions, origin?: string) {
  const page = fixtures.find(page => page.url === url || (origin && origin + page.path === url));
  if (page) {
    const html = await readFixture(page.file);
    return pageText(origin ? origin + page.path : page.url, html, true, options?.navigation);
  }
  if (readOnline) return readOnline(url, options);
  throw new Error('no_fixture_page');
}

export function demoSearch(live: boolean, openaiKey?: string): SearchWeb | undefined {
  if (live) {
    const key = openaiKey?.trim();
    return key ? solWebSearch(key) : undefined;
  }
  return async (terms) => {
    if (terms.some(t => t.includes('凪色'))) return [indicatorUrl];
    if (terms.some(t => t.includes('波灯'))) return [pairingHelpUrl];
    return [];
  };
}
