import type { AnswerInput, Source } from '../workers/answer/answer.ts';
import { readWorkbookOriginal, type OriginalReader } from '../workers/answer/workbooks.ts';
import { InvalidOriginal } from '../supabase/functions/_shared/sections.ts';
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
