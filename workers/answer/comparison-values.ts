import type { Source } from './answer.ts';

export function normalizeGrouping(text: string) {
  return text.replace(/\d+(?:[.,]\d+)*/gu, value =>
    /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(value) ? value.replaceAll(',', '') : value);
}

export function numbers(text: string): string[] {
  return normalizeGrouping(text).match(/\d+(?:[.,]\d+)*/gu) ?? [];
}

interface Excerpt { source: string; quote: string }

// Compare a single transcribed duration with the same phrase in its excerpts.
// A number in an identifier or a different unit cannot establish that duration.
function quotedDurations(text: string) {
  const normalized = normalizeGrouping(text.normalize('NFKC')).toLowerCase();
  const pattern = /(\d+(?:\.\d+)?)\s*(days?\b|weeks?\b|hours?\b|minutes?\b|seconds?\b|months?\b|years?\b|日間|週間|時間|年間|か月|ヶ月|秒間|分間)/gu;
  return [...normalized.matchAll(pattern)].map(match => ({
    value: Number(match[1]), unit: match[2].replace(/s$/u, ''), before: normalized.slice(0, match.index),
  }));
}

export function contradictsQuotedDuration(claim: string, excerpts: Excerpt[]) {
  const stated = quotedDurations(claim);
  // A contrast, range or calculation can legitimately mention other values.
  if (stated.length !== 1) return false;
  const [duration] = stated;
  const sameUnit = excerpts.flatMap(ref => quotedDurations(ref.quote)).filter(other => other.unit === duration.unit);
  if (!sameUnit.length || sameUnit.some(other => other.value === duration.value)) return false;
  // A shared unit alone does not identify the fact. Compare the qualifier
  // immediately before it, leaving conversions and different wording to review.
  const prefix = /(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{3}|\b[a-z]+\s+[a-z]+\s+)$/u.exec(duration.before)?.[0];
  return !!prefix && sameUnit.some(other => other.before.endsWith(prefix));
}

// Only compare literal measures. A different or missing unit can mean a
// translation or conversion, so it is not evidence of a contradiction.
function literal(text: string, match: RegExpExecArray) {
  const currency = /[$€£¥]\s*$/u.exec(text.slice(0, match.index))?.[0].trim();
  const suffix = text.slice(match.index + match[0].length);
  const unit = currency ?? (/^(?:st|nd|rd|th)\b/iu.test(suffix) ? 'ordinal' :
    /^\s*(?:[KMGT]B\b|devices?\b|件|台|円|%)/iu.exec(suffix)?.[0].trim().toLowerCase().replace(/s$/u, ''));
  return { amount: Number(match[0]), unit };
}

function literals(text: string) {
  const normalized = normalizeGrouping(text);
  return [...normalized.matchAll(/\d+(?:[.,]\d+)*/gu)].map(match => literal(normalized, match));
}

// Separate lists ("Tier 1 and Tier 2 allow 3 and 8") from clauses
// ("Tier 1 costs $10 for 3 devices while Tier 2 costs $20 for 8").
export function comparisonOperands(claim: string) {
  const text = normalizeGrouping(claim);
  const matches = [...text.matchAll(/\d+(?:[.,]\d+)*/gu)];
  if (matches.length < 2) return;
  let start = matches.length - 1;
  while (start > 0) {
    const previous = matches[start - 1];
    const between = text.slice(previous.index + previous[0].length, matches[start].index);
    if (!/^(?:st|nd|rd|th|\s*[\p{L}%]+)?(?:\s+(?:per|an?)\s+(?:day|week|month|year))?\s*(?:,\s*(?:and\b)?|\band\b|と|および|及び|、)\s*(?:the\s+)?[$€£¥]?\s*$/iu.test(between)) break;
    start--;
  }
  if (start < matches.length - 1) {
    const names = text.slice(0, matches[start].index).replace(/、?それぞれ\s*$/u, '')
      .split(/,\s*(?:and\b)?|\band\b|および|及び|と|、/iu);
    if (names.length === matches.length - start && names.every(name => /\p{L}/u.test(name))) {
      const values = matches.slice(start).map(match => literal(text, match));
      // "3 and 8 devices" and "$19 and $59 per month" share a trailing unit.
      const last = values.at(-1)!;
      return names.map((subject, i) => {
        const value = values[i];
        value.unit ||= last.unit;
        return { subject, values: [value] };
      });
    }
  }
  const clauses = text.split(/,\s+(?:(?:and|whereas|while|but)\b)?|\b(?:and|whereas|while|but)\b|、/iu);
  if (clauses.length < 2) return;
  const operands = [];
  for (const clause of clauses) {
    const predicate = clause.search(/\b(?:is|are|was|were|has|have|allows?|includes?|supports?|costs?|offers?|provides?|permits?|limits?)\b/iu);
    const boundary = predicate >= 0 ? predicate : clause.search(/[$€£¥]?\d/u);
    const subject = clause.slice(0, boundary).trim();
    const values = literals(clause.slice(boundary));
    if (!values.length || !/\p{L}/u.test(subject.replace(/^(?:the|a|an)\b/iu, ''))) return;
    operands.push({ subject, values });
  }
  return operands;
}

const numberedName = /\p{L}+[ -]?\d+(?:\.\d+)*|\d+(?:\.\d+)*[ -]?\p{L}+/gu;
function tokens(text: string) {
  return text.toLowerCase().replace(/それぞれ|[のはがをにでと、]/gu, ' ').replace(/\b(?:the|an?)\s+(?=\d)/gu, '');
}
function words(text: string) {
  const value = tokens(text);
  return new Set([...(value.match(/\p{L}+/gu) ?? []), ...(value.match(numberedName) ?? [])]);
}

// A shared name must identify one passage unambiguously. In particular,
// translated names don't have to overlap the original wording.
function locate(subjects: string[], excerpts: Excerpt[], sources: Source[]) {
  const names = subjects.map(words);
  const passages = excerpts.map(ref => words(ref.quote));
  const titles = excerpts.map(ref => words(sources.find(source => source.id === ref.source)?.title ?? ''));
  return names.map((name, index) => {
    const keys = [...name].filter(word => !names.some((other, i) => i !== index && other.has(word)) &&
      !/^(?:a|an|the|is|are|was|were|of|on|in|for|to|at|and)$/u.test(word));
    const candidates = passages.flatMap((passage, i) =>
      keys.some(key => passage.has(key) && !passages.every(other => other.has(key))) ? [i] : []);
    if (candidates.length === 1) return candidates[0];
    const named = candidates.filter(i => keys.some(key => titles[i].has(key)));
    return named.length === 1 ? named[0] : undefined;
  });
}

function billingPeriod(text: string) {
  const monthly = /\bmonthly\b|(?:\bper\s+|\ba\s+|\/\s*)month\b/iu.test(text);
  const annual = /\b(?:annual(?:ly)?|yearly)\b|(?:\bper\s+|\ba\s+|\/\s*)year\b/iu.test(text);
  if (monthly !== annual) return monthly ? 'month' : 'year';
}

function conflictingPeriods(claim: string, quote: string) {
  const a = billingPeriod(claim), b = billingPeriod(quote);
  return !!a && !!b && a !== b;
}

// Reject a copied nonzero amount with a changed billing period. The
// model checks conversions, including discounts and other pricing rules.
function amountConflict(stated: number, quoted: number, differentPeriods: boolean, scale = Math.abs(quoted)) {
  if (!Number.isFinite(stated) || !Number.isFinite(quoted)) return false;
  const equal = Math.abs(stated - quoted) <= Number.EPSILON * scale;
  if (differentPeriods) return equal && quoted !== 0;
  return !equal;
}

export function hasValueConflict(claim: string, excerpts: Excerpt[], sources: Source[]) {
  const operands = comparisonOperands(claim);
  if (!operands) return false;
  const indices = locate(operands.map(operand => operand.subject), excerpts, sources);
  return operands.some(({ subject, values }, i) => {
    const index = indices[i];
    if (index === undefined || indices.indexOf(index) !== indices.lastIndexOf(index)) return false;
    const quote = excerpts[index].quote;
    const ids: string[] = tokens(subject).match(numberedName) ?? [];
    const quoted = tokens(quote);
    // Reject a copied edition number attached to the other named plan.
    const editions = ids.flatMap(numbers);
    if (editions.some(id => !numbers(quote).includes(id) && excerpts.some(ref => numbers(ref.quote).includes(id)))) return true;
    const actual = literals(quoted.replace(numberedName, token => ids.includes(token) ? ' ' : token));
    return values.some(({ unit, amount }) => {
      if (!unit) return false;
      const same = actual.filter(value => value.unit === unit);
      if (same.length !== 1) return false;
      return amountConflict(amount, same[0].amount, /^[$€£¥]$/u.test(unit) && conflictingPeriods(claim, quote));
    });
  });
}

// Only a simple difference between two prices in the same currency is
// locally decidable. Calendar intervals and compound calculations need context.
export function hasPriceConflict(claim: string, excerpts: Excerpt[], sources: Source[]) {
  if (excerpts.length !== 2) return false;
  const change = /([$€£¥])\s*([\d.]+)\s+(more|higher|less|lower|cheaper)\b.*?\bthan\b/iu.exec(normalizeGrouping(claim));
  if (!change || claim.match(/[$€£¥]/gu)?.length !== 1) return false;
  const prices = excerpts.map(ref => literals(ref.quote).filter(value => value.unit === change[1]));
  if (prices.some(values => values.length !== 1)) return false;
  const [left, right] = locate(claim.split(/\bthan\b/iu), excerpts, sources);
  if (left === undefined || right === undefined || left === right) return false;
  if (conflictingPeriods(excerpts[left].quote, excerpts[right].quote)) return false;
  const differentPeriods = excerpts.some(ref => conflictingPeriods(claim, ref.quote));
  const a = prices[left][0].amount, b = prices[right][0].amount;
  const difference = /^(?:more|higher)$/iu.test(change[3]) ? a - b : b - a;
  return amountConflict(Number(change[2]), difference, differentPeriods, Math.max(a, b));
}
