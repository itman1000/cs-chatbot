import type { AnswerInput, Source } from '../workers/answer/answer.ts';
import { readWorkbookOriginal, type OriginalReader } from '../workers/answer/workbooks.ts';
import { InvalidOriginal } from '../supabase/functions/_shared/sections.ts';
import { answerStatements } from '../supabase/functions/_shared/handoff-reason.ts';
import { readFixtureRateRows, type Column } from './fixture-rate-rows.ts';

// The offline demo reads rectangular rate tables from the same published originals as the live worker.
type Rows = Awaited<ReturnType<typeof readFixtureRateRows>>;
interface Table {
  source: Source;
  sheet: string;
  columns: Column[];
  rows: Rows;
}
function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase();
}

const questionWords = new Set([
  'a', 'an', 'the', 'i', 'my', 'you', 'your', 'our', 'it', 'this', 'that', 'is', 'are', 'be', 'do', 'does',
  'can', 'could', 'will', 'would', 'when', 'what', 'where', 'which', 'how', 'to', 'for', 'with', 'about', 'of', 'please', 'and',
]);
const timingWords = new Set(['deadline', 'due', 'day', 'date', 'time']);
const defaultDeadlineSubjects = new Set(['current']);
const deadlineHeadingWords = new Set([...timingWords, 'guide', 'policy', 'section', 'schedule', 'information', 'billing']);
const generalAudience = new Set(['account', 'customer', 'client', 'user', 'plan']);
const audienceWords = new Set([...generalAudience, 'subscriber', 'member']);
const dateValue = String.raw`(?:(?:the|within|by|on|before|after|at|every)\s+)*(?:\d+(?:st|nd|rd|th)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end of|last day|noon|midnight|(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d+)\b`;
const dueStatement = new RegExp(String.raw`^([^,:;.?!]+?)\s+(?:is|are)\s+due\s+(?:on|by|within|before|after|at|in|every)\s+${dateValue}`, 'iu');
const namedDeadline = new RegExp(String.raw`^(?:(?:the\s+)?(?:deadline|due date)\s+for\s+([^,:;.?!]+?)|([^,:;.?!]+?)\s+(?:deadline|due date))(?:\s*:\s*|\s+(?:is|falls(?: on)?)\s+)${dateValue}`, 'iu');
const clauseWithinSubject = /\b(?:if|unless|when|whenever|while|although|once|whether|because|before|after|but|then|can|could|should|may|might|must|will|would|is|are|was|were|be|been)\b/iu;

function englishWords(text: string) {
  const plain = normalize(text).replace(/\baccount holders?\b/gu, 'account');
  return (plain.match(/[a-z0-9]+/g) ?? []).map(word => questionWords.has(word) ? word : word.replace(/([a-z]{3,})s$/u, '$1'));
}

function statedDeadlineWords(text: string, location: string | undefined, audiences: string[], requested: string[]) {
  const line = normalize(text).replace(/^(?:\d{1,3}[.)]|[-*+•])\s+/u, '');
  const match = dueStatement.exec(line) ?? namedDeadline.exec(line);
  const subject = match?.[1] ?? match?.[2];
  if (!match || !subject || clauseWithinSubject.test(subject)) return;
  const rest = line.slice(match[0].length);
  // Offer a date only when the demo can match its conditions to the question.
  if (/\b(?:if|unless|except|provided that)\b/u.test(rest)) return;
  const terms = new Set(englishWords(subject));
  const words = new Set(terms);
  const conditions = new Set<string>();
  function chooseAlternative(tokens: string[]) {
    if (!tokens.includes('or')) return tokens;
    const choices = tokens.join(' ').split(' or ').map(group => group.split(' '));
    // A noun after the last alternative applies to the entire list,
    // unless each alternative is already a complete noun phrase.
    const noun = tokens.findIndex(word => audienceWords.has(word) || word === 'payment' || word === 'invoice');
    const suffix = noun > tokens.lastIndexOf('or') + 1 ? tokens.slice(noun) : [];
    if (suffix.length) choices.at(-1)!.splice(-suffix.length);
    const choice = choices.find(group => group.every(word => questionWords.has(word) ||
      generalAudience.has(word) || word === 'only' || requested.includes(word)));
    return choice ? [...choice, ...suffix] : tokens;
  }
  function addConditions(tokens: string[], explicit = true) {
    // Account types and payment methods are independent requirements.
    // Resolve "A or B accounts with X or Y payments" as two lists.
    const qualifier = tokens.indexOf('with');
    if (qualifier > 0 && tokens.slice(0, qualifier).some(word => audienceWords.has(word)) &&
        qualifier === tokens.lastIndexOf('with') && !tokens.slice(qualifier + 1).some(word => audienceWords.has(word))) {
      tokens = [...chooseAlternative(tokens.slice(0, qualifier)), ...chooseAlternative(tokens.slice(qualifier + 1))];
    } else {
      tokens = chooseAlternative(tokens);
    }
    // "All subscribers" still describes a subset of accounts.
    for (const word of tokens) {
      if (questionWords.has(word) || word === 'only' || word === 'all' || word === 'every') continue;
      words.add(word);
      if (explicit && defaultDeadlineSubjects.has(word)) conditions.add(word);
    }
  }
  const headings = (location ?? '').split(' › ').map(heading =>
    englishWords(heading).filter(word => !questionWords.has(word) && !deadlineHeadingWords.has(word)));
  for (const heading of headings) {
    if (heading.some(word => terms.has(word) || audienceWords.has(word))) addConditions(heading, heading.some(word => audienceWords.has(word)));
  }
  for (const [, note] of rest.matchAll(/\(([^()]+)\)/gu)) {
    const tokens = englishWords(note);
    if (tokens.some(word => audienceWords.has(word) || word === 'only')) addConditions(tokens);
  }
  const restriction = /\bfor\s+([^.!?]+)$/u.exec(rest.replace(/[.!?]+$/u, ''))?.[1];
  const audienceTerms = (value: string) => englishWords(value.replace(/\b(?:that|who|which)\s+use\b/giu, 'with'));
  if (restriction) addConditions(audienceTerms(restriction));
  for (const audience of audiences) {
    const appliesTo = audience.replace(/\b(invoices?) (?:(?:that )?we issue|issued by us)$/iu, '$1');
    addConditions(audienceTerms(appliesTo));
  }
  // A default description like "current invoices" can be omitted in a
  // general question. A named audience like "Standard accounts" cannot.
  if ([...conditions].some(word => !requested.includes(word))) return;
  return words;
}

const deadlineAudience = /^(?:it|(?:this|that|the above)\s+(?:deadline|due date|date))\s+(?:applies\s+(?:only\s+)?to|is\s+(?:only\s+)?for)\s+([^.!?]+)[.!]?$/iu;
const audienceOnly = /^((?:[\w-]+\s+){0,3}(?:accounts?|customers?|users?|plans?|members?|subscribers?|account holders?))\s+only[.!]?$/iu;

export function fixtureEnglishAnswer(input: Pick<AnswerInput, 'question' | 'sources'>) {
  const question = normalize(input.question).trim();
  if (/^(?:where|which|who|why|how)\b/u.test(question)) return { kind: 'insufficient' };
  const asksForDate = /^(?:when|what (?:day|date|time))\b/u.test(question) || /\b(?:deadline|due date)\b/u.test(question);
  const terms = [...new Set(englishWords(question).filter(word => !questionWords.has(word) && (!asksForDate || !timingWords.has(word))))];
  if (terms.length < (asksForDate ? 1 : 2)) return { kind: 'insufficient' };
  for (const source of input.sources) {
    if (source.workbook) continue;
    const body = source.text.split('\n').filter(line => !/^\s*#/u.test(line)).join('\n');
    const statements = answerStatements(body);
    candidate: for (const [index, statement] of statements.entries()) {
      const text = statement.text.trim();
      if (statement.handoff || /[ぁ-ゖァ-ヺ一-龯]/u.test(text)) continue;
      const audiences: string[] = [], lines = [text];
      for (let i = index + 1; asksForDate && i < statements.length; i++) {
        const next = statements[i];
        const audience = (deadlineAudience.exec(next.text.trim()) ?? audienceOnly.exec(next.text.trim()))?.[1];
        if (!audience) break;
        if (next.handoff || /[ぁ-ゖァ-ヺ一-龯]/u.test(next.text)) continue candidate;
        audiences.push(audience);
        lines.push(next.text.trim());
      }
      const vocabulary = asksForDate ? statedDeadlineWords(text, source.location, audiences, terms) : new Set(englishWords(text));
      if (!vocabulary) continue;
      // "Standard invoice" and "Standard account invoice" name the same
      // category. The qualifier must still be present on both sides.
      if (asksForDate && terms.some(word => !generalAudience.has(word) && word !== 'invoice' &&
          word !== 'payment' && vocabulary.has(word))) vocabulary.add('account');
      if (!terms.every(term => vocabulary.has(term) || (asksForDate && term === 'payment' && vocabulary.has('invoice')))) continue;
      // "Business account" and "business" specify the same audience. Keep
      // the generic noun available when explicitly asked for, but optional.
      if (asksForDate && [...vocabulary].some(word => !questionWords.has(word) && !defaultDeadlineSubjects.has(word) && !generalAudience.has(word) &&
          !terms.includes(word) && !(word === 'invoice' && terms.includes('payment')) &&
          !(word === 'payment' && terms.includes('invoice')))) continue;
      return { kind: 'answer', text: lines.join(' '), cited: [source.id] };
    }
  }
  return { kind: 'insufficient' };
}

function escapeRE(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function numbersInQuestion(question: string, col: Column) {
  const text = normalize(question)
    .replace(/\d{4}年\d{1,2}月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d{1,2}/g, ' ')
    .replace(/(?<=\d),(?=\d{3}(?:[^\d]|$))/g, '');
  // A unitless number is meaningful only when the column is named, e.g. 温度 15.
  const prefix = col.unit ? '' : escapeRE(normalize(col.name)) + '\\s*[=:：]?\\s*';
  const pattern = new RegExp(
    prefix + '(?<![\\d.])(-?\\d+(?:\\.\\d+)?)\\s*' + escapeRE(normalize(col.unit)) + '(?![\\d.])',
    'gu',
  );
  return [...new Set(Array.from(text.matchAll(pattern), (m) => Number(m[1])))];
}
function normalizeDates(question: string) {
  return normalize(question).replace(
    /(\d{4})年(\d{1,2})月(\d{1,2})日/g,
    (_, y, m, d) => y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0'),
  );
}

function mentioned(q: string, col: Column, rows: Rows) {
  if (col.type === 'number') return numbersInQuestion(q, col);
  if (col.type === 'date') return [...new Set(normalizeDates(q).match(/\d{4}-\d{2}-\d{2}/g) ?? [])];
  const values = new Set(rows.map(r => String(r.sheetRow.values[col.key])));
  return [...values].filter(value => {
    const term = normalize(value);
    if (term === '離島' && /非離島|離島外|離島(?:で(?:は|も)?|じゃ)(?:な[いく]|ありません)|離島を除/.test(q)) return false;
    return q.includes(term) && !['以外', 'を除く', 'ではない', 'ではなく'].some(suffix => q.includes(term + suffix));
  });
}
interface Selection {
  table: Table;
  filters: Record<string, string | number>;
  tier: string | null;
}
function select(question: string, tables: Table[], previous?: Selection): Selection | 'ambiguous' | undefined {
  const q = normalize(question);
  const candidates = tables.map(table => {
    const filters: Selection['filters'] = {};
    const changes = new Set<string>();
    let tier: string | null = null, rest = q;
    for (const col of table.columns) {
      if (col.role === 'price') continue;
      const values = mentioned(q, col, table.rows);
      if (values.length) changes.add(col.key);
      if (values.length !== 1) continue;
      filters[col.key] = values[0];
      rest = rest.replaceAll(normalize(String(values[0])), '');
      if (col.unit) rest = rest.replaceAll(normalize(col.unit), '');
      if (col.role === 'upper' && !q.includes('上限')) tier = col.key;
    }
    const followUp = previous?.table === table && !/別件|別の質問|条件をリセット|前の条件を使わず/.test(q) &&
      (/同じ条件|同条件|その条件|先ほどの条件|さっきの条件/.test(q) ||
       (changes.size > 0 && /^(?:荷物|契約|にした場合|にしたら|にすると|場合|なら|だと|ですか|です|どうなる|いくら|では|で|の|と|は|に|を|[\s、。?!・,])*$/u.test(rest)));
    if (followUp) {
      for (const [key, value] of Object.entries(previous.filters)) if (!changes.has(key)) filters[key] = value;
      if (previous.tier && !changes.has(previous.tier)) tier = previous.tier;
    }
    const title = q.includes(normalize(table.source.title)), sheet = q.includes(normalize(table.sheet));
    const price = table.columns.find(c => c.role === 'price')!;
    const score = (title ? 8 : 0) + (sheet ? 4 : 0) + (followUp ? 2 : 0) +
      (q.includes(normalize(price.name)) || (changes.size > 0 && /料金|金額|いくら|何円/.test(q)) ? 1 : 0);
    return { table, filters, tier, score };
  }).filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score);
  if (candidates.length > 1 && candidates[0].score === candidates[1].score) return 'ambiguous';
  return candidates[0];
}

export async function fixtureLookup(input: AnswerInput, storage: OriginalReader) {
  const tables: Table[] = [];
  for (const source of input.sources) {
    if (!source.workbook) continue;
    const bytes = await readWorkbookOriginal(storage, input.bot, source.workbook);
    try {
      const sheets = Map.groupBy(await readFixtureRateRows(bytes), row => row.sheetRow.sheet);
      for (const [sheet, rows] of sheets) tables.push({ source, sheet, rows, columns: rows[0].sheetRow.columns });
    } catch (error) {
      if (!(error instanceof InvalidOriginal)) throw error;
    }
  }
  if (!tables.length) return;
  let prior: Selection | undefined;
  for (const turn of input.history) {
    const selection = select(turn.question, tables, prior);
    prior = selection === 'ambiguous' ? undefined : selection;
  }
  const found = select(input.question, tables, prior);
  if (!found) return;
  if (found === 'ambiguous') return { kind: 'clarify', text: '料金表が複数あります。どの料金表で確認しますか？' };
  const { table, filters, tier } = found;
  const missing = table.columns.find(c => c.role !== 'price' && !(c.key in filters));
  if (missing) return { kind: 'clarify', text: table.sheet + 'を確認するため、' + missing.name + 'を教えてください。' };
  let matches = table.rows.filter(({ sheetRow: { values } }) => Object.entries(filters).every(([key, v]) =>
    key === tier ? Number(values[key]) >= Number(v) : values[key] === v));
  if (tier && matches.length) {
    const closest = Math.min(...matches.map(r => Number(r.sheetRow.values[tier])));
    matches = matches.filter(r => r.sheetRow.values[tier] === closest);
  }
  if (!matches.length) return { kind: 'insufficient', text: '公開中の「' + table.sheet + '」では、ご指定の条件に合う料金は見つかりませんでした。' };
  if (matches.length > 1) return { kind: 'handoff', text: 'ご指定の条件に合う料金が複数あるため、金額を確定できません。' };
  const [row] = matches;
  return { kind: 'answer', text: row.text + '。', cited: [table.source.id], workbookLocations: { [table.source.id]: row.location } };
}
