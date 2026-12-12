import type { Language } from '../../supabase/functions/_shared/language.ts';
import type { SearchTermFilter } from '../../supabase/functions/_shared/web-research.ts';
import type { Source } from './answer.ts';
import { comparisonOperands, contradictsQuotedDuration, hasPriceConflict, hasValueConflict, normalizeGrouping, numbers } from './comparison-values.ts';
import { hasDisjointRanges } from './workbook-ranges.ts';
import { answerStatements, handoffReason, withoutHandoffClaims } from '../../supabase/functions/_shared/handoff-reason.ts';

export type FollowUp = { kind: 'clarify' | 'handoff'; text: string } | { kind: 'insufficient'; text?: string };
export function followUp(value: unknown, language: Language = 'ja'): FollowUp | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  const text = 'text' in value && typeof value.text === 'string' ? value.text.trim() : '';
  if (text.length > 6000 || /\[\[[WS]\d+\]\]/u.test(text)) return;
  if (value.kind === 'insufficient') return text ? { kind: value.kind, text: handoffReason(text, language) } : { kind: value.kind };
  if (text && value.kind === 'clarify') {
    const question = withoutHandoffClaims(text);
    if (question) return { kind: 'clarify', text: question };
    return { kind: 'handoff', text: handoffReason('', language) };
  }
  if (text && value.kind === 'handoff') return { kind: value.kind, text: handoffReason(text, language) };
}

export interface CheckItem { item: number; label: string; compareSources?: true; compareDocuments?: true }
export interface ResearchItem extends CheckItem {
  terms: string[];
  ifUnresolved?: FollowUp;
  askUser?: boolean;
  distinctDocumentRequest?: (claim: string, cited: Source[], quotedFact: boolean) => string | undefined;
}
export const genericComparisonSpan = /^(?:(?:the\s+)?(?:difference|comparison)|差(?:分|額)?(?:が何日か)?)$/iu;
interface EvidenceSource { id: string; text: string; foundUrl?: string }
interface SourceExcerpt { source: string; quote: string; comparison: boolean }
interface CitedText {
  text: string;
  cited: string[];
  excerpts: SourceExcerpt[];
  links: { source: string; offset: number }[];
  workbookLocations: Record<string, string[]>;
}
export interface Finding extends CitedText {
  hasComparisonConclusion: boolean;
  hasPublicComparisonEvidence: boolean;
  independentFacts: CitedText[];
}
export type PartialFindings = Map<number, CitedText[]>;

export function researchItems(value: unknown, filterTerms: SearchTermFilter, language: Language = 'ja'): ResearchItem[] {
  if (!Array.isArray(value)) return [];
  const items: ResearchItem[] = [];
  for (const [index, entry] of value.entries()) {
    const label = typeof entry?.label === 'string' ? entry.label.trim().replace(/\[\[([WS]\d+)\]\]/g, '[$1]') : '';
    if (label) {
      const question = followUp({ kind: 'clarify', text: entry.askUser }, language);
      const askUser = question?.kind === 'clarify';
      items.push({ item: index + 1, label, terms: askUser ? [] : filterTerms(entry.terms),
        ...(askUser ? { askUser, ifUnresolved: question } : { ifUnresolved: followUp(entry.ifUnresolved, language) }),
        ...(entry.compareSources === true && { compareSources: true }),
        ...(entry.compareDocuments === true && { compareDocuments: true }) });
    }
  }
  return items;
}

function normalized(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

// PDF line and glyph breaks can insert spaces inside Japanese text. Keep
// word and number boundaries in Latin text, amounts, dates and identifiers.
function japaneseText(text: string) {
  return text.replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー、。]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー、。])/gu, '');
}

// corpusText prints the section path immediately above the body. A quote can
// start at the last label, but must include text from that same section.
function matchesExcerpt(quote: string, body: string, internal?: Source) {
  if (!quote) return false;
  const text = normalized(body);
  if (text.includes(quote)) return true;
  if (!internal || !text) return false;
  if (japaneseText(text).includes(japaneseText(quote))) return true;
  if (!internal.location) return false;
  const path = normalized(internal.location);
  const label = path.split(' › ').at(-1)!;
  return [path, label].some(prefix => prefix && quote.startsWith(prefix + ' ') &&
    text.startsWith(quote.slice(prefix.length + 1)));
}

const stepMarker = /^(?:[-*+•] |\d{1,3}[.)](?: |(?=[ぁ-ゖァ-ヺ一-龯々])))/u;

export function sentenceKey(text: string) {
  return normalized(text).replace(stepMarker, '').replace(/[.!?。！？]+$/u, '');
}

// An unquoted caption can name the topic of a verified step, but cannot add conditions to it.
function introducesSteps(text: string, following: { text: string; key: string; sources: ReadonlySet<string> }[]) {
  const line = normalized(text).toLowerCase();
  const plainCaption = /^(?:steps|procedure|手順|操作手順):$/u.test(line);
  const purpose = /^to ([\p{L}][\p{L}\p{M}\p{N} -]*):$/u.exec(line)?.[1];
  const object = purpose && /^[a-z]+ (?:a|an|the|your|our) (.+)$/u.exec(purpose)?.[1];
  const topic = object ?? purpose;
  const englishTopic = topic && new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}])${topic}(?![\p{L}\p{M}\p{N}])`, 'u');
  const japaneseObject = /^([\p{L}\p{N} ]+)を[\p{L}]+には:$/u.exec(line)?.[1];
  for (const step of following) {
    if (!stepMarker.test(normalized(step.text))) break;
    if (!step.sources.size) continue;
    const subject = step.key.toLowerCase();
    if (plainCaption || (japaneseObject && subject.includes(japaneseObject))) return true;
    if (englishTopic && englishTopic.test(subject)) return true;
  }
  return false;
}

function isComparisonConclusion(claim: string) {
  // An absolute limit such as "no later than the 20th" can be documented by one source.
  const statement = claim.replace(/\b(?:no (?:later|earlier)|(?:no )?(?:less|more|fewer|greater)) than (?=(?:the )?[$€£¥]?\d)/giu, '');
  return /\b(?:than|versus|vs|compar(?:e|es|ed|ing|ison|able)|differ(?:s|ent|ence|ences)?|earlier|later|ahead of|behind|lower|higher|stricter|looser|cheaper|costlier|sooner|greater|fewer|same|equivalent|identical|equal(?:ly)?|apart|gap|more expensive)\b|と比べ|より(?:早|遅|短|長|多|少|高|安|厳|緩)|照合|比較|差(?:分|額|は|が|も)|同額|同じ|同等|上回|下回|一致/iu.test(statement) ||
    /\b(?:before|after)\s+(?:the\s+)?(?:public|published|official|internal|external|our|their)\b/iu.test(statement) ||
    /\b(?:meets?|satisf(?:y|ies)|complies with|falls? short of|increase|decrease|raise|reduce)\b|に対して|不足し|条件を満た|引き(?:上げ|下げ)|(?:以上|以下)に変更/iu.test(statement) ||
    /^(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:days?|hours?|minutes?|seconds?|weeks?|か月|日|時間|秒|週間|円)(?:です)?$/iu.test(statement);
}

function listsBothValues(claim: string) {
  if (/\brespectively\b|それぞれ/iu.test(claim)) return true;
  if (comparisonOperands(claim)) return true;
  const clauses = claim.split(/\b(?:and|whereas|while)\b/iu);
  const statedValues = clauses.filter(clause => /\b(?:is|are|was|were)\b.*\d/iu.test(clause));
  // "A is 5 and B is 10" or "A and B are 5 and 10".
  return statedValues.length >= 2 || (clauses.length >= 3 &&
    /\b(?:are|were)\b.*\d/iu.test(clauses.at(-2)!) && /\d/u.test(clauses.at(-1)!));
}

function quotedInFull(claim: string, excerpts: SourceExcerpt[]) {
  const key = normalizeGrouping(claim);
  return excerpts.some(ref => answerStatements(ref.quote).some(sentence =>
    !sentence.handoff && normalizeGrouping(sentenceKey(sentence.text)) === key));
}

export function containsComparison(text: string) {
  return answerStatements(text).some(statement => {
    const claim = sentenceKey(statement.text);
    return isComparisonConclusion(claim) || listsBothValues(claim);
  });
}

function citedText(statements: { text: string; sources: ReadonlySet<string>; excerpts: SourceExcerpt[];
  workbookLocations: Record<string, string[]> }[], pages: EvidenceSource[]): CitedText {
  let text = '';
  const cited = new Set<string>();
  const excerpts: SourceExcerpt[] = [];
  const links: CitedText['links'] = [];
  const workbookLocations: CitedText['workbookLocations'] = {};
  for (const statement of statements) {
    text += text ? statement.text : statement.text.trimStart();
    for (const id of statement.sources) {
      cited.add(id);
      const ranges = statement.workbookLocations[id];
      if (ranges) (workbookLocations[id] ??= []).push(...ranges);
    }
    for (const excerpt of statement.excerpts) {
      if (statement.sources.has(excerpt.source)) excerpts.push(excerpt);
    }
    const offset = text.trimEnd().length;
    for (const page of pages) {
      if (page.foundUrl && statement.sources.has(page.id)) links.push({ source: page.id, offset });
    }
  }
  return { text: text.trimEnd(), cited: [...cited], excerpts, links, workbookLocations };
}

export function retainIndependentFacts(partial: PartialFindings, item: number, facts: CitedText[]) {
  if (!facts.length) return;
  const saved = partial.get(item) ?? [];
  for (const fact of facts) {
    if (!saved.some(other => other.text === fact.text && fact.excerpts.every(excerpt =>
      other.excerpts.some(evidence => evidence.source === excerpt.source && evidence.quote === excerpt.quote)))) saved.push(fact);
  }
  partial.set(item, saved);
}

// In "Basic, Plus, and Pro guides" the final noun applies to each
// name. Count documents, not sections, and use the named editions when
// their titles are available. Three products in *two* guides still need two.
function coversDocuments(request: string, ids: Set<string>, sources: Source[]) {
  for (const match of request.toLowerCase().matchAll(/\b(guide|document|manual|workbook|file|report)s\b/gu)) {
    const prefix = request.slice(0, match.index).toLowerCase().split(/\b(?:in|across|from|between|compare|our|the|using|of|under|both|their)\s+/u).at(-1)!;
    const names = prefix.trim().split(/,\s*(?:and\s+)?|\s+and\s+/u);
    if (names.length < 2 || names.some(name => !/^[\p{L}\p{N}.-]+(?: [\p{L}\p{N}.-]+){0,2}$/u.test(name))) continue;
    for (const name of names) {
      const title = name + ' ' + match[1];
      const named = sources.filter(source => source.title.toLowerCase() === title);
      if (named.length && !named.some(source => source.documentId && ids.has(source.documentId))) return false;
    }
  }
  return true;
}

// A comparison needs support for both operands on the conclusion itself.
// Two values may also come from separate passages of the same section.
function internalPair(statement: { key: string; paired: boolean; conclusion: boolean; sources: Set<string>;
  excerpts: SourceExcerpt[]; workbookPair: boolean }, sources: Source[], requiresDistinct?: ResearchItem['distinctDocumentRequest']) {
  const internal = sources.filter(source => statement.sources.has(source.id));
  if (internal.length !== statement.sources.size || !internal.length) return false;
  const quotedFact = statement.paired && !statement.conclusion && quotedInFull(statement.key, statement.excerpts);
  const request = requiresDistinct?.(statement.key, internal, quotedFact);
  if (request) return new Set(internal.map(source => source.documentId).filter(Boolean)).size >= 2 && request;
  if (internal.length >= 2) return true;
  if (internal[0].workbook) return statement.workbookPair;
  const quotes = new Set(statement.excerpts.map(ref => ref.quote));
  if (quotedFact) return true;
  if (quotes.size < 2) return false;
  const body = japaneseText(normalized(internal[0].text));
  let earliestEnd = Infinity, latestStart = -1;
  for (const quote of quotes) {
    const excerpt = japaneseText(quote);
    const start = body.indexOf(excerpt);
    if (start < 0) continue;
    earliestEnd = Math.min(earliestEnd, start + excerpt.length);
    latestStart = Math.max(latestStart, start);
  }
  return earliestEnd <= latestStart;
}

const bareReply = /^(?:yes|no|はい|いいえ)[.!。！]?$/iu;

// A brief yes/no can precede a single explanation. Drop the unattributed
// reply, keeping only the explanation for the usual evidence checks.
function findingStatements(text: string, refs: unknown[], sources: Source[]) {
  const parts = answerStatements(text);
  if (parts.length !== 2 || !bareReply.test(parts[0].text.trim()) || parts[1].handoff ||
      bareReply.test(parts[1].text.trim())) return parts;
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object' || !('quote' in ref) || typeof ref.quote !== 'string' ||
        bareReply.test(ref.quote.trim()) || !('source' in ref) || typeof ref.source !== 'string') return parts;
    if (ref.source.startsWith('S') && sources[Number(ref.source.slice(1)) - 1]?.workbook) return parts;
    if ('claim' in ref && (typeof ref.claim !== 'string' || sentenceKey(ref.claim) !== sentenceKey(parts[1].text))) return parts;
  }
  return parts.slice(1);
}

// Only a documented excerpt (or a verified workbook location) can close an item.
// User-facing claims and search links are built from these accepted findings.
export function collectFindings(raw: unknown, items: ResearchItem[], sources: Source[], pages: EvidenceSource[],
  known: Map<number, Finding>, { direct = false, comparisonRepair = false, independentOnly = false, partialFindings }:
    { direct?: boolean; comparisonRepair?: boolean; independentOnly?: boolean; partialFindings?: PartialFindings } = {}) {
  const needsAttribution = new Set<number>();
  if (!raw || typeof raw !== 'object' || !('findings' in raw) || !Array.isArray(raw.findings)) return needsAttribution;
  const locations = 'workbookLocations' in raw ? raw.workbookLocations as Record<string, string> | undefined : undefined;
  const cells = 'excelCells' in raw && Array.isArray(raw.excelCells) ? raw.excelCells : [];
  const findings = raw.findings;
  const sharedRanges = new Map<string, string>();
  const accepted = new Map<object, Finding>();
  for (const row of raw.findings) {
    const item = items.find(item => item.item === row?.item);
    if (!item || item.askUser || typeof row?.text !== 'string' || !Array.isArray(row.evidence) || !row.evidence.length) continue;
    const text: string = row.text;
    const original = direct ? text.trim() : text.trim().replace(/(?:\s*\[\[W[1-9]\d*\]\])+$/u, '').trim();
    if (!original || (direct ? /\[\[S\d+\]\]/u : /\[\[[WS]\d+\]\]/u).test(original)) continue;
    const parts = direct ? answerStatements(original) : findingStatements(original, row.evidence, sources);
    const statements = parts.map(statement => {
      const content = direct ? statement.text.replace(/\[\[W\d+\]\]/gu, '') : statement.text;
      const key = sentenceKey(content);
      const conclusion = isComparisonConclusion(key);
      const paired = listsBothValues(key);
      return { ...statement, text: content, key, amounts: numbers(key), conclusion, paired, independent: !conclusion && !paired,
        sources: new Set<string>(), independentSources: new Set<string>(), excerpts: [] as SourceExcerpt[],
        workbookLocations: {} as CitedText['workbookLocations'], workbookPair: false };
    }).filter(statement => statement.text.trim());
    const remaining = statements.filter(statement => !statement.handoff);
    if (!remaining.length) continue;
    const verified = new Set<string>();
    const attribute = (ref: {source?: unknown; quote?: unknown; claim?: unknown} | null) => {
      if (typeof ref?.source !== 'string') return false;
      const match = /^([SW])([1-9]\d*)$/.exec(ref.source);
      if (!match) return false;
      const index = Number(match[2]) - 1;
      const source = match[1] === 'S' ? sources[index] : pages[index];
      if (!source) return false;
      const claim = typeof ref.claim === 'string' ? sentenceKey(ref.claim) : '';
      const quote = typeof ref.quote === 'string' ? normalized(ref.quote) : '';
      const workbook = match[1] === 'S' && sources[index].workbook;
      const location = workbook && locations?.[source.id];
      const verifiedQuote = matchesExcerpt(quote, source.text, match[1] === 'S' ? sources[index] : undefined);
      const verifiedSource = workbook ? typeof location === 'string' && !!location : verifiedQuote;
      if (verifiedSource) verified.add(source.id);
      // A claim names one whole statement. Without a claim, a multi-statement
      // excerpt supports only sentences it contains verbatim.
      const matches = claim ? statements.filter(statement => statement.key === claim)
        : statements.length === 1 ? statements
        : statements.filter(statement => statement.key &&
          (sentenceKey(quote) === statement.key || quote.includes(normalized(statement.text))));
      if (claim && !matches.length) {
        // A cell labelled for an absent statement supplies no evidence.
        // Every sentence still needs its own surviving source below.
        if (workbook) return true;
        needsAttribution.add(item.item);
        return false;
      }
      const supported = matches.filter(statement => !statement.handoff);
      if (!supported.length) return true;
      if (!verifiedSource) return false;
      const quotedAmounts = numbers(quote);
      for (const statement of supported) {
        if (workbook && typeof location === 'string') {
          // The adapter already checked these ranges against the cited workbook.
          // Unlabelled cells cannot be borrowed from a different finding or claim.
          const shared = findings.some(other => other !== row && Array.isArray(other?.evidence) &&
            other.evidence.some((use: { source?: unknown } | null) => use?.source === ref.source)) ||
            row.evidence.some((use: { source?: unknown; claim?: unknown } | null) => use?.source === ref.source &&
              typeof use?.claim === 'string' && sentenceKey(use.claim) !== statement.key);
          const book = cells.filter(cell => cell?.source === ref.source &&
            typeof cell.sheet === 'string' && typeof cell.range === 'string');
          const labelled = book.some(cell => typeof cell.claim === 'string' || cell.item !== undefined);
          const attributed = labelled ? book.filter(cell => {
            // A number can stand in for a repeated claim only when it
            // identifies one finding containing exactly one statement.
            if (cell.item !== undefined && (direct || cell.item !== item.item ||
                findings.some(other => other !== row && other?.item === cell.item))) return false;
            if (typeof cell.claim === 'string') return sentenceKey(cell.claim) === statement.key;
            return cell.item === item.item && statements.length === 1;
          }) : shared ? [] : book;
          // Older adapters supplied only a workbook-wide location. As soon
          // as cells are labelled, keep only ranges backing this statement.
          if (labelled && !attributed.length) {
            needsAttribution.add(item.item);
            return false;
          }
          if (!labelled && book.length > 1 && (shared || remaining.length !== statements.length))
            sharedRanges.set(ref.source, source.id);
          statement.workbookLocations[source.id] = attributed.length
            ? attributed.map(cell => cell.sheet + ' ' + cell.range) : [location];
          statement.workbookPair = hasDisjointRanges(attributed);
        }
        statement.sources.add(source.id);
        if (verifiedQuote) statement.excerpts.push({ source: source.id, quote, comparison: !statement.independent });
        // A workbook location identifies cells but does not verify the text of a rejected finding.
        if (statement.independent && verifiedQuote && statement.amounts.every(amount => quotedAmounts.includes(amount)))
          statement.independentSources.add(source.id);
      }
      return true;
    };
    if (independentOnly) row.evidence.forEach(attribute);
    else if (!row.evidence.every(attribute)) continue;
    const citesBoth = (ids: ReadonlySet<string>) => sources.some(s => ids.has(s.id)) && pages.some(p => ids.has(p.id));
    const conflicts = new Set(remaining.filter(statement => statement.independent && statement.amounts.length &&
      !Object.keys(statement.workbookLocations).length && contradictsQuotedDuration(statement.text, statement.excerpts)));
    const independentFacts = remaining.filter(statement => !conflicts.has(statement) && statement.independentSources.size && !citesBoth(statement.sources))
      .map(statement => citedText([{ ...statement, sources: statement.independentSources }], pages));
    if (independentOnly) {
      if (partialFindings) retainIndependentFacts(partialFindings, item.item, independentFacts);
      continue;
    }
    if (conflicts.size) {
      needsAttribution.add(item.item);
      if (partialFindings) retainIndependentFacts(partialFindings, item.item, independentFacts);
      continue;
    }
    if (remaining.some((statement, index) => !statement.sources.size &&
        !introducesSteps(statement.text, remaining.slice(index + 1)))) {
      needsAttribution.add(item.item);
      continue;
    }
    // Rebuild redundant trailing markers from surviving evidence. A marker
    // for a removed sentence must not invalidate the rest of the finding.
    const markers = [...text.matchAll(/\[\[W(\d+)\]\]/gu)];
    if (!direct && markers.some(m => {
      const page = pages[Number(m[1]) - 1];
      return !page || !verified.has(page.id);
    })) continue;
    const verifiedText = citedText(remaining, pages);
    const comparisons = remaining.filter(statement => !statement.independent);
    const conclusions = comparisons.filter(statement => statement.conclusion);
    const hasPublicComparisonEvidence = conclusions.some(statement => citesBoth(statement.sources));
    const hasComparisonConclusion = conclusions.length > 0 || remaining.some(statement => citesBoth(statement.sources) ||
      (item.compareDocuments && statement.sources.size > 1));
    const unsupported = new Set<typeof comparisons[number]>();
    const groups = new Map<string, typeof comparisons>();
    for (const statement of comparisons) {
      const pair = !item.compareDocuments || internalPair(statement, sources, item.distinctDocumentRequest);
      const checkValues = (item.compareDocuments || item.compareSources) &&
        !sources.some(s => s.workbook && statement.sources.has(s.id)) && !quotedInFull(statement.key, statement.excerpts);
      const conflict = statement.paired ? hasValueConflict : hasPriceConflict;
      if (!pair || (item.compareSources && !citesBoth(statement.sources)) ||
          (checkValues && conflict(statement.key, statement.excerpts, sources))) {
        unsupported.add(statement);
      } else if (typeof pair === 'string') {
        const group = groups.get(pair) ?? [];
        group.push(statement);
        groups.set(pair, group);
      }
    }
    // Each conclusion needs its own pair. Together the comparisons for a
    // request must cover its named documents, even if made two at a time.
    for (const [request, group] of groups) {
      const ids = new Set(sources.flatMap(source => source.documentId && group.some(s => s.sources.has(source.id))
        ? [source.documentId] : []));
      if (!coversDocuments(request, ids, sources)) group.forEach(statement => unsupported.add(statement));
    }
    if (unsupported.size || (item.compareSources && !citesBoth(new Set(verifiedText.cited))) ||
        (comparisonRepair && (item.compareSources ? !hasPublicComparisonEvidence : !conclusions.length))) {
      if (partialFindings) {
        retainIndependentFacts(partialFindings, item.item, independentFacts);
        // A direct reply groups all requests into one row. Other verified
        // comparisons in that row can still be shown with their own sources.
        if (direct && item.compareDocuments) retainIndependentFacts(partialFindings, item.item,
          comparisons.filter(statement => !unsupported.has(statement)).map(statement => citedText([statement], pages)));
      }
      continue;
    }
    const finding = { ...verifiedText, hasComparisonConclusion, hasPublicComparisonEvidence, independentFacts };
    known.set(item.item, finding);
    if (remaining.length === statements.length) accepted.set(row, finding);
    needsAttribution.delete(item.item);
  }
  // A legacy workbook-wide list of ranges is usable only if all the claims
  // sharing it survived. Request fresh attribution instead of guessing by order.
  for (const [ref, bookId] of sharedRanges) {
    const rows = findings.filter(row => Array.isArray(row?.evidence) &&
      row.evidence.some((use: { source?: unknown } | null) => use?.source === ref));
    if (rows.every(row => accepted.has(row) && known.get(row.item) === accepted.get(row))) continue;
    for (const row of rows) {
      const finding = known.get(row.item);
      // A discarded sentence may be the only one that used this workbook.
      if (!finding?.workbookLocations[bookId] || !items.some(item => item.item === row.item)) continue;
      if (partialFindings) retainIndependentFacts(partialFindings, row.item,
        finding.independentFacts.filter(fact => !fact.cited.includes(bookId)));
      known.delete(row.item);
      needsAttribution.add(row.item);
    }
  }
  return needsAttribution;
}

// A correction replaces the item's draft. Older reviews can ask for just
// the difference. In that case preserve the separately stated values only
// when the entire set of operands matches a single calculation one-to-one.
function supplementsFacts(item: ResearchItem, finding: CitedText, facts: CitedText[]) {
  if (facts.length < 2 || finding.excerpts.length !== facts.length || finding.cited.length !== facts.length ||
      !genericComparisonSpan.test(item.label) || answerStatements(finding.text).length !== 1) return false;
  const operands = new Map(finding.excerpts.map(use => [use.source, use]));
  if (operands.size !== facts.length) return false;
  return facts.every(fact => {
    if (fact.excerpts.length !== 1) return false;
    const { source, quote } = fact.excerpts[0];
    const use = operands.get(source);
    if (!use?.comparison || use.quote !== quote || answerStatements(quote).length !== 1) return false;
    operands.delete(source);
    // Reusing an excerpt does not confirm a draft's interpretation of it.
    // A translated value must keep the subject explicitly named by the correction.
    const claim = sentenceKey(fact.text);
    if (claim === sentenceKey(quote)) return true;
    const subject = /^(.+?\s+(?:is|are|was|were))\s+(?:the\s+)?\d+(?:st|nd|rd|th)?$/iu.exec(claim)?.[1];
    return !!subject && sentenceKey(finding.text).toLowerCase().startsWith(subject.toLowerCase() + ' ');
  });
}

export function findingsAnswer(items: ResearchItem[], known: ReadonlyMap<number, CitedText>, pages: EvidenceSource[], language: Language,
  { handoff, failure, partialFindings }: { handoff?: FollowUp; failure?: string; partialFindings?: PartialFindings } = {}) {
  const missing = items.filter(item => !known.has(item.item));
  const candidates = missing.map(item => item.ifUnresolved);
  let nextStep = handoff ?? candidates.find(step => step?.kind === 'handoff') ?? candidates.find(step => step?.kind === 'clarify');
  if (!nextStep && missing.length)
    nextStep = { kind: 'insufficient', text: failure ?? candidates.find(step => step?.text)?.text };
  const noFacts = !known.size && !partialFindings?.size;
  const itemHandoffs = noFacts && !handoff && nextStep?.kind === 'handoff' && missing.length > 1;
  if (noFacts && !itemHandoffs && (nextStep?.kind !== 'insufficient' || nextStep.text || !missing.some(item => item.label)))
    return nextStep ?? { kind: 'insufficient' };
  const cited = new Set<string>(), locations = new Map<string, Set<string>>();
  const markers = new Map(pages.map((page, i) => [page.id, '[[W' + (i + 1) + ']]']));
  const lines: string[] = [];
  function append(finding: CitedText) {
    let line = '', start = 0;
    for (const { source, offset } of finding.links) {
      line += finding.text.slice(start, offset) + markers.get(source)!;
      start = offset;
    }
    for (const id of finding.cited) cited.add(id);
    for (const [id, ranges] of Object.entries(finding.workbookLocations)) {
      const used = locations.get(id) ?? new Set<string>();
      for (const range of ranges) used.add(range);
      locations.set(id, used);
    }
    lines.push(line + finding.text.slice(start));
  }
  const displayed: CitedText[] = [...known.values()];
  for (const item of items) {
    const finding = known.get(item.item);
    const facts = partialFindings?.get(item.item) ?? [];
    const useFacts = !finding || supplementsFacts(item, finding, facts);
    for (const fact of useFacts ? facts : []) {
      if (displayed.some(other => other.text.includes(fact.text) && fact.cited.every(id => other.cited.includes(id)))) continue;
      append(fact);
      displayed.push(fact);
    }
    if (finding) append(finding);
  }
  for (const item of missing) {
    if (itemHandoffs && item.ifUnresolved?.kind === 'handoff') {
      if (!lines.includes(item.ifUnresolved.text)) lines.push(item.ifUnresolved.text);
      continue;
    }
    if (item.askUser && nextStep === item.ifUnresolved) continue;
    const describe = (subject: string) => language === 'en'
      ? 'I could not verify ' + subject + ' from the available sources.'
      : subject + 'については、参照した情報で裏付けを確認できませんでした。';
    const ordinal = language === 'en' ? 'item ' + item.item : '項目' + item.item;
    // Coverage checks can return verbatim questions. Check the label as it will appear in the answer.
    const label = language === 'ja' ? '「' + item.label + '」' : /[ぁ-ゖァ-ヺ一-龯々]/u.test(item.label) ? ordinal : '“' + item.label + '”';
    const line = describe(label);
    lines.push(withoutHandoffClaims(line) === line ? line : describe(ordinal));
  }
  if (noFacts) {
    const text = lines.join('\n');
    if (itemHandoffs && nextStep?.kind === 'handoff')
      return text.length <= 6000 ? { kind: 'handoff' as const, text } : nextStep;
    return { kind: 'insufficient' as const, ...(text.length <= 6000 && { text }) };
  }
  const workbookLocations = Object.fromEntries([...locations].map(([id, used]) => [id, [...used].join('、')]));
  return { kind: 'answer' as const, text: lines.join('\n'), cited: [...cited], workbookLocations, nextStep };
}
