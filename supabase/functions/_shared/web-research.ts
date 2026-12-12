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
export interface SearchTurn {
  question: string;
  searchable: boolean;
}
export type SearchTermFilter = (proposed: unknown, limit?: number) => string[];

function clean(value: string) { return value.normalize('NFKC').toLowerCase(); }

const firstPersonRequest = /^(?:i|we)\s+(?:need|want|use|cannot|can['’]t|would like|(?:get|see|receive|keep getting)\s+(?:(?:an?|the|this|another)\s+)?(?:error|warning))\b/iu;
const firstPersonStatus = /^(?:i|we)(?:['’](?:m|re)|\s+(?:am|are|was|were))\s+(?:using|running|trying|having|experiencing|encountering|facing|dealing with|taking over|responsible for|in charge of|struggling (?:with|to)|unable|not able|looking for|wondering|(?:getting|seeing|receiving)\s+(?:(?:an?|the|this)\s+)?(?:error|warning))\b/iu;
const productDescription = /^this is\s+(?:(?:the|an?)\s+|(?:[\p{L}-]+[ \t]+)?(?:[a-z]+\d+[a-z0-9]*|[a-z][a-z0-9]*\.[a-z][a-z0-9]*)\b)/iu;

// Treat a field as private until a separate request can be identified. A
// capitalized word after "Can" alone could be a name rather than a question.
function startsRequest(part: string) {
  const start = part.trimStart().replace(/^(?:and|but)\s+/iu, '');
  if (/^(?:how|what|when|where|why|which|who|please)\b/iu.test(start)) return true;
  if (/^(?:can|could|would|should|do|does|is|are)\s+/iu.test(start))
    return start.includes('?') || /^\w+\s+(?:i|we|you|it|my|our|the|there|this|that)\b/iu.test(start);
  if (firstPersonRequest.test(start) || firstPersonStatus.test(start) || productDescription.test(start) ||
      /^(?:(?:the\s+)?(?:product|feature|service|app)\s+name|(?:my\s+)?question(?=\s*:|\s+is\b))\b/iu.test(start) ||
      /^(?:質問|製品名|アプリ名|機種名|機能名|エラーコード)\s*(?::|は)/u.test(start))
    return true;
  return /\b(?:isn['’]t|is not|does not|doesn['’]t|stopped)\s+(?:work|working)\b/iu.test(start) ||
    /[ぁ-ゖ].*(?:[?]|ください|ますか|ですか|したい|点滅します|でき(?:ません|ない)|使え(?:ません|ない)|(?:に|で)失敗しました)/u.test(start);
}

// Locate introductions before splitting on sentence punctuation. Periods
// inside an honorific or initial must not expose the rest of the name.
function maskIntroductions(text: string) {
  const greetedName = /(^|[.!?。]\s+|[\r\n])(?:hi|hello|hey)[,!]?\s+([\p{L}\p{M}.'’-]+(?:[ \t]+[\p{L}\p{M}.'’-]+){0,4})[ \t]+here\b/giu;
  const nameHere = /(^|[.!?。]\s+|[\r\n])(\p{Lu}[\p{L}\p{M}.'’-]*(?:[ \t]+\p{Lu}[\p{L}\p{M}.'’-]*){1,4})[ \t]+here\b/gu;
  const introduction = /\b(?:i['’]m|i am|this is)\s+(?=[\p{L}\p{M}])/giu;
  return text.replace(greetedName, '$1Name: $2').replace(nameHere, '$1Name: $2')
    .replace(introduction, (prefix: string, index: number, input: string) => {
      const phrase = input.slice(index);
      return firstPersonStatus.test(phrase) || productDescription.test(phrase) ? prefix : 'Name: ';
    });
}

function* searchPhrases(text: string) {
  for (const clause of text.split(/(?<=[,.!?;])(?=\s)|(?<=[。、\r\n])/u)) {
    let start = 0;
    for (const match of clause.matchAll(/[ \t]+(?=(?:and|but)\s+)/giu)) {
      if (!startsRequest(clause.slice(match.index))) continue;
      yield clause.slice(start, match.index);
      start = match.index;
    }
    yield clause.slice(start);
  }
}

const englishIdentifierLabel = String.raw`\b(?:order|invoice|member(?:ship)?|customer|contract|shipment|tracking|reference|booking|reservation|employee|account|case|ticket)(?:\s+(?:numbers?|ids?|codes?)\b|\s*(?=#))`;
const japaneseIdentifierLabel = String.raw`(?:注文|会員|顧客|契約|伝票|受付|追跡|予約|社員|アカウント)(?:番号|id|コード)`;
const identifierLetter = String.raw`[\p{Script=Latin}\p{M}\p{N}]`;
const identifierSegment = String.raw`${identifierLetter}+(?:[._/·\p{Pd}](?:[ \t]*\r?\n[ \t]*)?${identifierLetter}+)*`;
// A digit in a separate segment helps distinguish an ID from following prose.
const identifierWithNumber = String.raw`(?=[\p{Script=Latin}\p{M}\p{N}._/·\p{Pd}]*\p{N})`;
const identifierValue = String.raw`${identifierSegment}(?:[ \t]+${identifierWithNumber}${identifierSegment})*`;
const identifierStart = String.raw`[ \t]*(?:(?:[-*•]|\d{1,3}[.)])[ \t]+)?[\p{Ps}\p{Pi}#'"\x60]*[ \t]*`;
const identifierEntry = String.raw`${identifierStart}${identifierValue}[\p{Pe}\p{Pf}'"\x60]*`;
const listSeparator = new RegExp(String.raw`[ \t]+(?:and|or|/|&)[ \t]+|[ \t]*(?:[,、・]|と|および|及び|または)[ \t]*|[ \t]*\r?\n(?=${identifierStart}${identifierWithNumber})`, 'iu');
const identifierList = String.raw`${identifierEntry}(?:(?:${listSeparator.source})${identifierEntry})*`;
const leadingIdentifierList = new RegExp('^' + identifierList, 'iu');
const identifierSegments = new RegExp(identifierSegment, 'gu');
const identifierValues = new RegExp(identifierValue, 'gu');
const identifierAfterLabel = new RegExp([
  String.raw`(?:${englishIdentifierLabel}\s*(?:(?:is|are)\b|[:=#])\s*`,
  String.raw`|${japaneseIdentifierLabel}\s*(?:は|が|[:=#])\s*`,
  String.raw`|(?:${englishIdentifierLabel}|${japaneseIdentifierLabel})\s+)(${identifierList}|[^\s、。,;]+)`,
].join(''), 'giu');
const prefixedIdentifier = new RegExp(String.raw`\b((?:ord(?:er)?|inv|cust|acct|ticket|ref)[-_ #]*${identifierWithNumber}${identifierValue})`, 'giu');
const emailAddress = /([\p{L}\p{M}\p{N}!#$%&'*+\/=?^_`{|}~.-]+)@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*/gu;

const privateLabel = new RegExp([
  String.raw`(?<address>\b(?:(?:billing|shipping|street|home|mailing|postal)\s+)?address\s*(?:is\b|['’]s\b|[:=]|$)|\bi\s+(?:live|reside)\s+at\b|(?:配送先|発送先|請求先)?ご?住所\s*(?:は|が|[:=]|$))`,
  String.raw`\b(?:(?<!\b(?:product|feature|service|app|application|software|device|model)[ \t]+)(?:(?:full|customer|contact|first|last|given|family)\s+)?name|(?:e-?mail|phone)(?:\s+(?:address|number))?|secret key|api key|verification code|security code|password|access token)\s*(?:is\b|['’]s\b|[:=]|$)`,
  String.raw`(?<identifier>${englishIdentifierLabel}\s*(?:(?:is|are)\b|[:=#]|$)|${japaneseIdentifierLabel}\s*(?:は|が|[:=#]|$))`,
  String.raw`(?:氏名|お?名前|担当者名|連絡先|電話番号|メールアドレス|パスワード|暗証番号|認証コード|apiキー)\s*(?:は|が|[:=#]|$)`,
  String.raw`(?<![\p{L}\p{N}])[姓名]\s*[:=]`,
].join('|'), 'iu');

function tokens(value: string) {
  // A Japanese particle can follow a Latin identifier without a space.
  return clean(value).match(/[\p{Script=Latin}\p{M}\p{N}]+|(?:(?!\p{Script=Latin})\p{L})+/gu) ?? [];
}

type PrivateField = 'address' | 'identifier' | 'value';

function containsIdentifier(parts: readonly string[], identifiers: ReadonlySet<string>) {
  if (!identifiers.size) return false;
  // Only compare whole token spans, including IDs written with separators.
  for (let start = 0; start < parts.length; start++) {
    let joined = '';
    for (const token of parts.slice(start)) {
      joined += token;
      if (identifiers.has(joined)) return true;
    }
  }
  return false;
}

function* redactPrivateDetails(turns: readonly SearchTurn[], remember: (value: string, field?: PrivateField) => void) {
  let privateField: PrivateField | undefined;
  let hasValue = false;
  for (const { question, searchable } of turns) {
    // A short reply can still be part of an address, even after a bot prompt.
    // Only a request or a new field in the user's text changes that scope.
    const normalized = question.normalize('NFKC');
    const sanitized = normalized.replace(/(?:https?:\/\/|www\.)\S+/gi, value => /[.!?。]$/u.test(value) ? '. ' : ' ');
    let visible = '';
    let identifierText = '';
    function rememberPart(part: string) {
      if (privateField === 'identifier') identifierText += part;
      else remember(part, privateField);
    }
    function endIdentifier() {
      if (identifierText) remember(identifierText, 'identifier');
      identifierText = '';
    }
    for (const phrase of searchPhrases(maskIntroductions(sanitized))) {
      let emailEnd = -1;
      const part = phrase.replace(emailAddress, (address, localPart: string, start: number) => {
        remember(localPart);
        emailEnd = start + address.length;
        return ' '.repeat(address.length);
      });
      const field = privateLabel.exec(part);
      const visiblePrefix = !privateField || startsRequest(part);
      if (field) {
        const prefix = part.slice(0, field.index);
        if (visiblePrefix) visible += prefix + '\n';
        else rememberPart(prefix);
        endIdentifier();
        privateField = field.groups?.address ? 'address' : field.groups?.identifier ? 'identifier' : 'value';
        const valueStart = field.index + field[0].length;
        const value = part.slice(valueStart);
        rememberPart(value);
        // An email was already masked, but it still completes the field.
        hasValue = emailEnd >= valueStart || /[\p{L}\p{N}]/u.test(value);
      } else if (visiblePrefix) {
        endIdentifier();
        privateField = undefined;
        visible += part;
      } else {
        rememberPart(part);
        hasValue ||= emailEnd !== -1 || /[\p{L}\p{N}]/u.test(part);
      }
    }
    endIdentifier();
    // An address can continue on the next message even after its first value.
    if (privateField !== 'address' && hasValue && !/[,、]\s*$/u.test(normalized)) privateField = undefined;
    yield { text: visible.toLowerCase(), searchable };
  }
}

// Redact in conversation order before choosing the recent turns that can
// ground a search term. Even a failed turn can start a private field.
export function searchTermFilter(turns: readonly SearchTurn[]): SearchTermFilter {
  const recent: string[] = [];
  const privateTokens = new Set<string>();
  const identifiers = new Set<string>();
  function remember(value: string, field?: PrivateField) {
    const parts = tokens(value.replace(/(?:です|でした|と申します|といいます)[。！!、,\s]*$/u, ''));
    const list = field === 'identifier' ? leadingIdentifierList.exec(value.trim())?.[0] : undefined;
    const codes = list?.split(listSeparator).map(code => tokens(code.replace(new RegExp('^' + identifierStart, 'u'), ''))) ?? [];
    for (const token of [...parts, ...codes.flat()]) {
      if (token.length >= 2) privateTokens.add(token);
    }
    if (field === 'identifier' && parts.length) {
      identifiers.add(parts.join(''));
      for (const code of codes) identifiers.add(code.join(''));
      // A note or correction can interrupt a list without ending the private field.
      for (const segment of value.matchAll(identifierSegments)) identifiers.add(tokens(segment[0]).join(''));
      for (const entry of value.matchAll(identifierValues)) identifiers.add(tokens(entry[0]).join(''));
    }
  }
  function omitIdentifier(_match: string, value: string) {
    remember(value, 'identifier');
    return ' ';
  }
  function omit(_match: string, value: string) {
    remember(value);
    return ' ';
  }
  for (const { text, searchable } of redactPrivateDetails(turns, remember)) {
    const visible = text
      .replace(identifierAfterLabel, omitIdentifier)
      .replace(prefixedIdentifier, omitIdentifier)
      .replace(/\b([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/gi, omitIdentifier)
      .replace(/(?:氏名|名前|住所|担当者名|連絡先|パスワード|暗証番号|認証コード|apiキー|password|access token)(?:\s*(?:は|が|[:=])\s*|\s+)([^、。\n,;]+)/gi, omit)
      .replace(/([^。、「」\n,;]{1,40})(?:と申します|といいます)/g, omit)
      .replace(/(\+?\d[\d\s()-]{5,}\d)/g, omit);
    if (!searchable) continue;
    if (recent.length === 9) recent.shift();
    recent.push(visible);
  }
  const privateJapanese = [...privateTokens].filter(token => /[ぁ-ゖァ-ヺ一-龯々]/u.test(token));
  return (proposed, limit = 4) => {
    if (!Array.isArray(proposed)) return [];
    const terms: string[] = [];
    for (const value of proposed.slice(0, limit + 2)) {
      if (typeof value !== 'string') continue;
      const word = value.normalize('NFKC').trim();
      if (word.length < 2 || word.length > 32 || !/^[\p{L}\p{N}ー][\p{L}\p{N}ー .-]*$/u.test(word) ||
          /\d{4,}|^[\d .-]+$|[a-z]+[-_]\d{3,}|連絡先|注文番号|住所|氏名|パスワード|ください|ですか|ますか|でしょうか|教えて|です[。？?]?$|ます[。？?]?$/i.test(word)) continue;
      const key = clean(word);
      const parts = tokens(key);
      if (parts.some(token => privateTokens.has(token)) || containsIdentifier(parts, identifiers) ||
          privateJapanese.some(token => key.includes(token))) continue;
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp((/^[a-z0-9]/.test(key) ? '(?<![a-z0-9_-])' : '') + escaped +
        (/[a-z0-9]$/.test(key) ? '(?![a-z0-9_-])' : ''), 'u');
      if (recent.some(q => match.test(q)) && !terms.some(t => clean(t) === key)) terms.push(word);
      if (terms.length === limit) break;
    }
    return terms;
  };
}

export function publicSearchTerms(proposed: unknown, questions: readonly string[], limit = 4): string[] {
  return searchTermFilter(questions.map(question => ({ question, searchable: true })))(proposed, limit);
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
