import type { PublicPage, ReadOptions } from './public-page.ts';

export type PageReader = (url: string, options?: ReadOptions) => Promise<PublicPage>;
export type AddressCheck = (url: string, signal?: AbortSignal) => Promise<void>;
export interface CheckedSearchUrl { foundUrl: string; page?: PublicPage }
export type SearchPage = { foundUrl: string } & (
  | (Pick<PublicPage, 'url' | 'title' | 'text'> & { evidenceKind: 'search_quote'; receivedAt: string })
  | (PublicPage & { evidenceKind: 'page_body' })
);
export type SearchHit = string | { url: string; title: string; text: string };
export const searchGoals = ['意味・概要', '設定値・選択肢', '操作手順', '原因と対処', '条件・例外', '比較', '数値・上限', '最新情報'];

function clean(value: string) { return value.normalize('NFKC').toLowerCase(); }

// Only short product/feature terms grounded in the user's public wording may leave the app.
// Redact before matching so a proposed fragment of an email or order number cannot qualify.
export function publicSearchTerms(proposed: unknown, questions: string[], limit = 4): string[] {
  if (!Array.isArray(proposed)) return [];
  const publicWords = questions.map(q => clean(q)
    .replace(/(?:https?:\/\/|www\.)\S+|[\w.+%-]+@[\w.-]+|\b(?:ord(?:er)?|inv|cust|acct|ticket|ref)[-_ #]*[a-z0-9-]*\d[a-z0-9-]*\b/gi, ' ')
    .replace(/\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/gi, ' ')
    .replace(/(?:注文|会員|顧客|契約|伝票|受付|追跡|予約|社員|アカウント)(?:番号|id|コード)\s*(?:は|が|[:=#])?\s*[^\s、。,;]+/gi, ' ')
    .replace(/(?:氏名|名前|住所|担当者名|連絡先|パスワード|暗証番号|認証コード|apiキー|password|access token)\s*(?:は|が|[:=])?\s*[^、。\n,;]+/gi, ' ')
    .replace(/[^。、「」\n,;]{1,40}(?:と申します|といいます)/g, ' ')
    .replace(/\+?\d[\d\s()-]{5,}\d/g, ' '));
  const terms: string[] = [];
  for (const value of proposed.slice(0, limit + 2)) {
    if (typeof value !== 'string') continue;
    const word = value.normalize('NFKC').trim();
    if (word.length < 2 || word.length > 32 || !/^[\p{L}\p{N}ー][\p{L}\p{N}ー .-]*$/u.test(word) ||
        /\d{4,}|^[\d .-]+$|[a-z]+[-_]\d{3,}|連絡先|注文番号|住所|氏名|パスワード|ください|ですか|ますか|でしょうか|教えて|です[。？?]?$|ます[。？?]?$/i.test(word)) continue;
    const key = clean(word);
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp((/^[a-z0-9]/.test(key) ? '(?<![a-z0-9_-])' : '') + escaped +
      (/[a-z0-9]$/.test(key) ? '(?![a-z0-9_-])' : ''), 'u');
    if (publicWords.some(q => match.test(q)) && !terms.some(t => clean(t) === key)) terms.push(word);
    if (terms.length === limit) break;
  }
  return terms;
}

// Rank passages across the entire page. The overlap keeps a heading or question
// with the text immediately after it when it falls near a passage boundary.
function researchExcerpt(body: string, terms: string[]) {
  const size = 1600, limit = 3;
  if (body.length <= size * limit) return body;
  const words = [...new Set(terms.map(clean))];
  const passages = [];
  const counts = words.map(() => 0);
  for (let start = 0; start < body.length; start += size - 240) {
    const text = clean(body.slice(start, start + size));
    const matches = words.map((word, index) => {
      if (!text.includes(word)) return false;
      counts[index]++;
      return true;
    });
    passages.push({ start, matches });
  }
  // A topic-specific term carries more weight than one repeated across the page.
  const ranked = passages.map(({ start, matches }) => ({
    start, score: matches.reduce((sum, matched, i) => matched ? sum + 1 / counts[i] : sum, 0),
  })).filter(p => p.score > 0).sort((a, b) => b.score - a.score || a.start - b.start);
  if (!ranked.length) return body.slice(0, size);
  const starts = ranked.slice(0, limit).map(p => p.start).sort((a, b) => a - b);
  let excerpt = '', end = 0;
  for (const start of starts) {
    if (excerpt && start > end) excerpt += '\n…\n';
    excerpt += body.slice(Math.max(start, end), start + size);
    end = start + size;
  }
  return excerpt;
}

export async function crawlSite(root: string, terms: string[], read: PageReader, signal?: AbortSignal): Promise<PublicPage[]> {
  signal?.throwIfAborted();
  const first = await read(root, { navigation: true, signal });
  const origin = new URL(first.url).origin;
  const seen = new Set([root, first.url]);
  const queue = new Map<string, { depth: number; score: number }>();
  const pages: PublicPage[] = [];
  function visit(page: PublicPage, depth: number) {
    const { links, ...evidence } = page;
    if (evidence.text) pages.push({ ...evidence, text: researchExcerpt(evidence.text, terms) });
    if (depth >= 2) return;
    for (const link of links ?? []) {
      if (seen.has(link.url) || new URL(link.url).origin !== origin) continue;
      const label = clean(link.label + ' ' + link.url);
      const score = terms.filter(term => label.includes(clean(term))).length;
      const old = queue.get(link.url);
      if (!old || score > old.score) queue.set(link.url, { depth: depth + 1, score });
    }
  }
  visit(first, 0);
  // Bound failed fetches too. Equal scores visit shallower links in document order.
  for (let attempts = 0; attempts < 3 && queue.size; attempts++) {
    signal?.throwIfAborted();
    const [url, { depth }] = [...queue].sort((a, b) => b[1].score - a[1].score || a[1].depth - b[1].depth)[0];
    queue.delete(url);
    seen.add(url);
    try {
      const page = await read(url, { navigation: true, origin, signal });
      if (new URL(page.url).origin !== origin || (page.url !== url && seen.has(page.url))) continue;
      seen.add(page.url);
      queue.delete(page.url);
      visit(page, depth);
    } catch { /* A broken link does not discard readable siblings. */ }
  }
  signal?.throwIfAborted();
  return pages;
}

export function searchUrl(candidate: unknown) {
  if (typeof candidate !== 'string') return;
  try {
    const url = new URL(candidate);
    url.hash = '';
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch { /* Ignore invalid search citations. */ }
}

export async function readSearchPages(candidates: unknown[], read: PageReader, checkAddress: AddressCheck,
  citedUrls: string[] = [], signal?: AbortSignal, readCitedBodies = false): Promise<CheckedSearchUrl[]> {
  signal?.throwIfAborted();
  const urls = new Set<string>();
  for (const candidate of candidates) {
    const url = searchUrl(candidate);
    if (url) urls.add(url);
    if (urls.size === 3) break;
  }
  const results = await Promise.allSettled([...urls].map(async (foundUrl): Promise<CheckedSearchUrl | undefined> => {
    if (citedUrls.includes(foundUrl)) {
      await checkAddress(foundUrl, signal);
      if (readCitedBodies) {
        const page = await read(foundUrl, { signal }).catch(() => undefined);
        if (page?.text.trim()) return { foundUrl, page };
      }
      return { foundUrl };
    }
    const page = await read(foundUrl, { signal });
    if (page.text.trim()) return { foundUrl, page };
  }));
  signal?.throwIfAborted();
  return results.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : []);
}
