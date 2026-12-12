import type { Language } from '../../supabase/functions/_shared/language.ts';
import { answerStatements, handoffReason, withoutHandoffClaims } from '../../supabase/functions/_shared/handoff-reason.ts';
import { ModelCallStartError, requestModel, trackModelCalls, type StartModelCall, type GenerationPurpose } from './model-calls.ts';
import { timeLeft, requestSignal, isTimeout, type RequestBudget } from '../../supabase/functions/_shared/deadline.ts';
import { maintainAnswerLease } from './lease.ts';
import { activeAttemptedSteps, reportedActions, type ActionReport } from '../../supabase/functions/_shared/attempted-steps.ts';
import { defaultAnswerModel, isStoredAnswerModel } from '../../supabase/functions/_shared/answer-models.ts';
export { defaultAnswerModel };
import { attachWorkbooks, evictMissingWorkbooks, workbookInstructions, resolveWorkbookAnswer, ModelRequestError, type OriginalReader, type Workbook } from './workbooks.ts';
import { answerInstructions, corpusText, ModelOutputError, parseAnswerJson, type AnswerDraft } from './corpus.ts';
import type { Rpc } from '../../supabase/functions/_shared/db.ts';
import { searchTermFilter, searchGoals, type SearchPage, type SearchTermFilter } from '../../supabase/functions/_shared/web-research.ts';
import type { PublicPage } from '../../supabase/functions/_shared/public-page.ts';
import { collectFindings, containsComparison, findingsAnswer, followUp, genericComparisonSpan, researchItems, retainIndependentFacts, sentenceKey,
  type CheckItem, type Finding, type FollowUp, type PartialFindings, type ResearchItem } from './research-findings.ts';

export interface Source {
  documentId?: string;
  workbook?: Workbook;
  location?: string;
  id: string;
  title: string;
  text: string;
  version: number;
}
export interface Claim {
  answerLanguage?: Language;
  answerModel: string;
  answerProvider?: string;
  answerDeadline?: string;
  token: string;
  bot: string;
  history: { question: string; answer?: string }[];
  reportTurns?: (ActionReport & { searchable?: boolean })[];
  question: string;
  sources: Source[];
  referenceSites?: { id: string; url: string }[];
}
type ResearchPage = (PublicPage & { site: string; foundUrl?: never; evidenceKind?: never })
  | (SearchPage & { site?: never });

export interface AnswerInput extends Omit<Claim, 'token' | 'answerModel' | 'answerProvider' | 'answerDeadline' | 'reportTurns'> {
  priorAttemptedSteps?: string[];
  pages?: (ResearchPage & { id: string })[];
  canSearch?: boolean;
  requestItemPlan?: boolean;
  answerDraft?: AnswerDraft;
  checkItems?: CheckItem[];
  reviewLocation?: { answered: string[]; awaiting: string[] };
  reviewComparison?: (CheckItem & { text: string; cited: string[];
    workbookRanges?: { source: string; ranges: string[] }[] })[];
  verificationRetry?: 'workbook' | 'research_plan' | 'unresolved_items' | 'output_token_limit';
}
export type ReadPage = (job: string, lease: string, site: { id: string; url: string }, terms: string[], deadline?: number, ownership?: AbortSignal) => Promise<PublicPage | PublicPage[]>;
export type SearchPages = (job: string, lease: string, terms: string[], startCall: StartModelCall, deadline?: number, goal?: string, targets?: string[][], ownership?: AbortSignal, readCitedBodies?: boolean) => Promise<SearchPage[]>;
export type Generate = (
  model: string,
  input: AnswerInput,
  startCall: StartModelCall,
  deadline?: number,
  ownership?: AbortSignal,
) => Promise<unknown>;

type Result =
  | { kind: 'answer'; text: string; cited: string[]; workbookLocations?: Record<string, string>; nextStep?: FollowUp }
  | FollowUp;
const answerMessages = {
  ja: {
    insufficient: '公開中の資料を確認しましたが、この質問に答えるための情報は見つかりませんでした。',
    repeatedQuestion: 'お聞きした内容をもとに公開資料を確認しましたが、該当する情報は見つかりませんでした。',
    referenceUnavailable: '参照先のページを読み込めませんでした。公開中の資料には、回答に必要な情報が見つかりませんでした。',
    searchFailed: 'Web検索を完了できませんでした。参照できた資料には、回答に必要な情報が見つかりませんでした。',
    researchInsufficient: '参照できた資料やヘルプには、この質問に答えるための情報が見つかりませんでした。',
    comparison: '質問で求められた資料と公開情報の照合結果',
    documentComparison: '質問で求められた資料同士の照合結果',
    comparisonUnavailable: '公開情報との照合結果は確認できませんでした。',
    remainingHandoff: '残りの項目は、個別に確認する必要があります。',
    contextTooLarge: '公開中の資料と会話の情報量が上限を超えたため、すべての資料を確認できませんでした。資料の管理者にお問い合わせください。',
  },
  en: {
    insufficient: 'I checked the published documents and could not find enough information to answer this question.',
    repeatedQuestion: 'I checked the published documents with the details you provided and could not find a match.',
    referenceUnavailable: 'I could not open the reference pages or find enough information in the published documents.',
    searchFailed: 'The web search could not be completed. The available sources did not have enough information to answer.',
    researchInsufficient: 'I could not find enough information in the available documents or help pages to answer this question.',
    comparison: 'the comparison between the documents and public information',
    documentComparison: 'the comparison between the documents',
    comparisonUnavailable: 'I could not verify the comparison with public information.',
    remainingHandoff: 'The remaining items need individual review.',
    contextTooLarge: 'The documents and conversation exceed the amount of information I can review at once. Please contact the document administrator.',
  },
};

function answerFromEvidence(original: string, text: string, cited: string[], model: Record<string, unknown>,
  { sources, question, pages = [], answerLanguage = 'ja' }: AnswerInput,
  localFactsOnly = false,
): Extract<Result, { kind: 'answer' }> | undefined {
  const { workbookLocations, excelCells } = model;
  // Older adapters supply only cited and verified cells. Reconstruct references
  // for a single surviving claim, then apply the same attribution checks as for
  // explicit evidence. A removed sentence can never donate unlabelled cells.
  let evidence = model.evidence;
  if (!('evidence' in model) && Array.isArray(excelCells) && answerStatements(text).length === 1 &&
      sources.some(entry => entry.workbook && cited.includes(entry.id))) {
    const refs: { source: string; claim: string; quote?: string }[] = [];
    for (const [index, entry] of sources.entries()) {
      if (!cited.includes(entry.id)) continue;
      const source = 'S' + (index + 1);
      if (entry.workbook) {
        const labelled = excelCells.filter(cell => cell?.source === source && typeof cell.claim === 'string');
        if (labelled.length ? labelled.some(cell => sentenceKey(cell.claim) === sentenceKey(text)) : text === original)
          refs.push({ source, claim: text });
      } else if (entry.text.includes(text)) {
        refs.push({ source, claim: text, quote: text });
      }
    }
    evidence = refs;
  }
  if (!text || !Array.isArray(evidence)) return;
  const matching = evidence.filter(ref => {
    const match = typeof ref?.source === 'string' && /^([SW])([1-9]\d*)$/u.exec(ref.source);
    if (!match) return false;
    const source = (match[1] === 'S' ? sources : pages)[Number(match[2]) - 1];
    return source && cited.includes(source.id);
  });
  const item: ResearchItem = { item: 1, label: '', terms: [] };
  if (!localFactsOnly && hasInternalRequest(question) && !asksForPublicComparison(question)) {
    item.compareDocuments = true;
    item.label = answerMessages[answerLanguage].documentComparison;
    item.distinctDocumentRequest = documentRequirement(requestScopes(question));
  }
  const known = new Map<number, Finding>();
  const partialFindings: PartialFindings = new Map();
  collectFindings({ findings: [{ item: 1, text: original, evidence: matching }], workbookLocations, excelCells },
    [item], sources, pages, known, { direct: true, independentOnly: localFactsOnly, partialFindings });
  if (localFactsOnly) {
    const facts = partialFindings.get(item.item) ?? [];
    const independent = findingsAnswer(facts.map((_, index) => ({ ...item, item: index + 1 })),
      new Map(facts.map((fact, index) => [index + 1, fact])), pages, answerLanguage);
    return independent.kind === 'answer' ? independent : undefined;
  }
  const answer = findingsAnswer([item], known, pages, answerLanguage, { partialFindings });
  if (answer.kind !== 'answer') return;
  if (item.compareDocuments && !known.size && partialFindings.size) return answer;
  if (answer.text.replace(/\[\[W\d+\]\]/gu, '').trim() === text.replace(/\[\[W\d+\]\]/gu, '').trim()) return answer;
}

function answerWithSearchLinks(text: string, cited: string[], pages: NonNullable<AnswerInput['pages']>):
  Extract<Result, { kind: 'answer' }> | undefined {
  // Older direct responses can associate general-search pages with individual
  // statements using link markers. The aggregate source list gives no such proof.
  const kept = new Set<string>();
  for (const statement of answerStatements(text)) {
    const markers = [...statement.text.matchAll(/\[\[W([1-9]\d*)\]\]/gu)];
    if (!markers.length || !statement.text.replace(/\[\[W\d+\]\]/gu, '').trim()) return;
    for (const marker of markers) {
      const page = pages[Number(marker[1]) - 1];
      if (!page?.foundUrl || !cited.includes(page.id)) return;
      kept.add(page.id);
    }
  }
  if (kept.size) return { kind: 'answer', text, cited: [...kept] };
}

function standaloneClarification(line: string) {
  // A relative clause can silently assert a fact even in a yes/no question.
  // Keep questions about identifiers and requests for the missing date itself.
  const premise = /\s(?:that|which|who)\s+(?:\w+\s+){0,2}(?:was|were|is|are|has|have|had)\b|\b(?:given that|since|because|now that)\b/iu;
  const statedDate = /\b(?:(?:overdue|past due|due) (?:on|by|before|after|last|next|as of)|deadline (?:is|was|of))\b/iu;
  const japanesePremise = /(?:期限|締[め切])[^。？?]*(?:過ぎ|超え|切れ|だった|でした|のため)|(?:\d+日|曜日)(?:まで|が期限|が締切|に支払)/u;
  if (premise.test(line) || statedDate.test(line) || japanesePremise.test(line)) return false;
  return /^(?:which|what|when|where|who|how|why|do|does|did|is|are|can|could|would|should|have|has)\b.*[?？]$/iu.test(line) ||
    /[ぁ-ゖァ-ヺ一-龯].*(?:[?？]|(?:ですか|ますか|教えてください)。?)$/u.test(line);
}

// Follow-ups have no evidence of their own. When public sources are unavailable,
// keep a separate question or review request, never a second factual answer.
function comparisonFollowUp(step: FollowUp, language: Language): FollowUp {
  const notice = { kind: 'insufficient' as const, text: answerMessages[language].comparisonUnavailable };
  if (step.kind === 'insufficient') return notice;
  const lines = answerStatements(step.text).map(statement => statement.text.trim())
    .filter(line => !mentionsPublicSource(line) && !asksForComparison(line));
  if (step.kind === 'clarify') {
    const question = lines.find(standaloneClarification);
    return question ? { kind: 'clarify', text: question } : notice;
  }
  // Retain a standalone review request. A preceding clause could be an
  // unverified premise even when it contains no numbers or source names.
  const reason = lines.find(line =>
    /^(?:(?!(?:is|are|was|were|has|have|had|since|because|so|if|when|that|will|would)\b)[a-z'-]+\s+)+(?:needs?|requires?) (?:an? )?(?:individual|manual|personal) review[.!]?$/iu.test(line) ||
    /^[ぁ-ゖァ-ヺ一-龯々ー]*(?:は|には|については)個別(?:の|に)?確認(?:が必要です|する必要があります)。?$/u.test(line));
  return { kind: 'handoff', text: reason ?? handoffReason('', language) };
}

function validate(value: unknown, input: AnswerInput,
  { localOnly = false, pendingComparison = false, fromFindings = false } = {}): Result {
  const { sources, pages = [], history, answerLanguage = 'ja' } = input;
  if (!value || typeof value !== 'object') throw new ModelOutputError('invalid_model_result');
  const result = value as Record<string, unknown>;
  function currentStep(value: unknown) {
    const parsed = followUp(value, answerLanguage);
    const step = parsed && (localOnly || pendingComparison) ? comparisonFollowUp(parsed, answerLanguage) : parsed;
    // A short user reply may leave the model asking its previous question verbatim.
    const previous = history?.at(-1)?.answer?.trimEnd();
    if (step?.kind === 'clarify' && previous?.endsWith(step.text))
      return { kind: 'insufficient' as const, text: answerMessages[answerLanguage].repeatedQuestion };
    return step;
  }
  const decision = currentStep(result);
  if (decision) return decision;
  if (
    result.kind === 'answer' &&
    typeof result.text === 'string' &&
    result.text.trim().length > 0 &&
    result.text.length <= 6000 &&
    Array.isArray(result.cited) &&
    result.cited.length > 0 &&
    result.cited.every((id) => sources.some((s) => s.id === id) || pages.some(p => p.id === id))
  ) {
    const original = result.text.trim();
    const text = withoutHandoffClaims(original);
    const step = currentStep(result.nextStep);
    // A structured partial answer already identifies the missing items.
    const nextStep = (localOnly || pendingComparison) && step?.kind === 'insufficient' ? undefined : step;
    if (localOnly) {
      // A normal answer can use local facts while the public comparison remains unavailable.
      const answer = answerFromEvidence(original, text, result.cited, result, input, true);
      if (answer) return { ...answer, nextStep };
      const notice = answerMessages[answerLanguage].comparisonUnavailable;
      return nextStep && nextStep.kind !== 'insufficient'
        ? { ...nextStep, text: notice + '\n' + nextStep.text }
        : { kind: 'insufficient', text: notice };
    }
    // Only the assembled findings have already been checked statement by statement.
    const labelledWorkbook = Array.isArray(result.excelCells) && result.excelCells.some(cell => typeof cell?.claim === 'string') &&
      result.cited.some(id => sources.some(source => source.id === id && source.workbook));
    if ('evidence' in result || (!fromFindings && (labelledWorkbook || (hasInternalRequest(input.question) && containsComparison(text))))) {
      const answer = answerFromEvidence(original, text, result.cited, result, input);
      if (answer) return { ...answer, nextStep: nextStep ?? answer.nextStep };
      if (text === original) return { kind: 'insufficient', text: answerMessages[answerLanguage].insufficient };
      return { kind: 'handoff', text: handoffReason('', answerLanguage) };
    }
    if (text !== original) {
      const answer = answerWithSearchLinks(text, result.cited, pages);
      return answer ? { ...answer, nextStep } : { kind: 'handoff', text: handoffReason('', answerLanguage) };
    }
    const locations: Record<string, string> = {};
    for (const source of sources) {
      if (!source.workbook || !result.cited.includes(source.id)) continue;
      const location = (result.workbookLocations as Record<string, unknown> | undefined)?.[source.id];
      if (typeof location !== 'string' || !location) throw new ModelOutputError('missing_workbook_evidence');
      locations[source.id] = location;
    }
    return { kind: 'answer', text, cited: [...new Set<string>(result.cited)], nextStep,
      ...(Object.keys(locations).length ? { workbookLocations: locations } : {}) };
  }
  throw new ModelOutputError('invalid_model_result');
}

// Store plain answer text and UTF-16 offsets separately so a restored chat can render
// real links without parsing HTML, model-generated URLs or Markdown.
function placeSearchLinks(text: string, pages: AnswerInput['pages'], cited: string[]) {
  const offsets = new Map<string, number[]>();
  if (!pages?.some(p => p.foundUrl)) return { plain: text, offsets };
  let plain = '', from = 0;
  for (const marker of text.matchAll(/\[\[([WS])(\d+)\]\]/g)) {
    const page = marker[1] === 'W' ? pages?.[Number(marker[2]) - 1] : undefined;
    if (!page?.foundUrl || !cited.includes(page.id)) throw new ModelOutputError('invalid_search_citation');
    plain += text.slice(from, marker.index);
    if (!plain.trim()) throw new ModelOutputError('missing_cited_text');
    const positions = offsets.get(page.id) ?? [];
    if (positions.at(-1) !== plain.length) positions.push(plain.length);
    offsets.set(page.id, positions);
    from = marker.index + marker[0].length;
  }
  plain += text.slice(from);
  const general = pages?.filter(p => p.foundUrl && cited.includes(p.id)) ?? [];
  for (const page of general) {
    if (offsets.has(page.id)) continue;
    // If the entire answer cites one page, each paragraph can be attributed to it.
    if (cited.length !== 1) throw new ModelOutputError('missing_search_citation');
    offsets.set(page.id, [...plain.matchAll(/[^\n]+/g)].filter(m => m[0].trim())
      .map(m => m.index + m[0].trimEnd().length));
  }
  return { plain, offsets };
}

interface ResearchPlan { sites?: unknown; terms?: unknown; goal?: unknown; items?: unknown; requestItemPlan?: boolean; answerDraft?: AnswerDraft }
function research(value: unknown): value is ResearchPlan & { kind: 'research' } {
  return !!value && typeof value === 'object' && 'kind' in value && value.kind === 'research';
}

function asksForComparison(question: string) {
  return /照合|比較|突き合わ|照らし合わ|と比べ|に照らし/u.test(question) ||
    /\b(?:compar(?:e|es|ed|ing|ison)|cross[- ]?check|contrast|versus|vs|differences? between|differ from)\b/iu.test(question) ||
    /\bhow\s+(?:many|much)\b[^.!?。！？\r\n]*\b(?:apart|(?:earlier|later|sooner|higher|lower|more|less|longer|shorter|greater|smaller|fewer)\b[^.!?。！？\r\n]*\bthan)\b/iu.test(question);
}

const publicSource = /(?:公開(?:されている|している|された|済みの|中の|の)?|公式(?:の)?|外部の)(?:返金|支払(?:い)?|解約|利用|配送|料金|製品)?(?:情報源?|規定|規約|仕様|資料|サイト|ガイド|方針|条件|ヘルプ)|\b(?:public|official|published|external|third[- ]party)\s+(?:(?!(?:and|or|to|from|by|of|in|with|against|versus|vs|than)\b)[a-z-]+\s+){0,3}(?:policy|policies|terms|rules|guidelines?|spec(?:ification)?s?|documentation|information|sources?|sites?|websites?|deadlines?|requirements?|help\s+cent(?:er|re))\b/giu;
const ownedSource = /(?:(?:社内|自社|当社|弊社)(?:の|で|が)?|\bour(?:\s+(?:own|internal|current(?:ly)?|recently|company['’]s|newly))*)\s*$/iu;

function mentionsPublicSource(question: string) {
  const text = question.normalize('NFKC');
  for (const match of text.matchAll(publicSource)) {
    const prefix = text.slice(0, match.index);
    const owner = ownedSource.exec(prefix);
    if (!owner) return true;
    // A company's public site can be the other source. A comparison within its published document is local.
    const before = prefix.slice(0, owner.index);
    const after = text.slice(match.index + match[0].length);
    if (/\b(?:with|against|versus|vs\.?|than|from|to)\s*$/iu.test(before) ||
        /^\s*(?:with|against|versus|vs)\b/iu.test(after) || /^\s*と[^。！？]*(?:照合|比較|比べ)/u.test(after)) return true;
  }
  return false;
}

function isInternalComparison(text: string) {
  return /(?:社内|内部)資料(?:同士|間)|(?:二つ|2つ)の(?:社内|内部)資料|\b(?:two|both|between)\b[^.!?。！？]*\binternal (?:guides?|documents?|polic(?:y|ies)|manuals?|sources?)\b|\b(?:internal|in-house)\b[^.!?。！？]*\bcomparison\b/iu.test(text);
}

function comparisonClauses(question: string) {
  // "vs." and a line break before the other operand still belong to the same comparison.
  return question.split(/[。！？!?;；]+|(?<!\bvs)\.(?=\s|$)|\n(?![ \t]*(?:with|against|than|versus|vs)\b)/iu);
}

function asksForPublicComparison(question: string) {
  // A public reference in a separate request does not change the comparison.
  return comparisonClauses(question).some(clause => asksForComparison(clause) && mentionsPublicSource(clause));
}

function internalRequests(question: string) {
  // A planner can identify two named guides even if the request omits "internal".
  return comparisonClauses(question).filter(clause =>
    (isInternalComparison(clause) || asksForComparison(clause)) && !mentionsPublicSource(clause));
}

function hasInternalRequest(question: string) {
  return internalRequests(question).length > 0;
}

// A guide can itself contain two values. Only a request for separate
// documents requires distinct document IDs, irrespective of section count.
function namesSeparateDocuments(clause: string) {
  // Objects being counted are not the sources of the comparison.
  const references = clause.replace(/\b(?:how many|(?:number|count|quantity) of|limits? (?:for|on)|capacity for)\s+(?:[\w-]+\s+){0,2}?(?:guides|documents|manuals|workbooks|files|reports)\b/giu, '');
  return /\b(?:guides|documents|manuals|workbooks|files|reports)\b/iu.test(references) ||
    /\b(guide|document|manual|workbook|file|report)\b.*\b\1\b/iu.test(references) ||
    /\b(?:guide|document|manual|workbook|file|report)['’]s\b.*\b(?:and|or|versus|vs|with|against|to)\b.*\b(?:guide|document|manual|workbook|file|report)['’]s\b/iu.test(references) ||
    // Count unlike document types when coordinated, not modifiers like "file storage" in a guide.
    /\b(?:guide|document|manual|workbook|file|report)\b\s*(?:[,/&]|(?:and|or|versus|vs|with|against|to|from|compared)\b).*\b(?:guide|document|manual|workbook|file|report)\b/iu.test(references) ||
    /(?:資料|ガイド|文書|ファイル|台帳)(?:同士|間)|(?:二|2|両)(?:つ|件|冊)?の?(?:社内|内部)?(?:資料|ガイド|文書|ファイル|台帳)|(?:資料|ガイド|文書|ファイル|台帳)と[^。！？]*(?:資料|ガイド|文書|ファイル|台帳)/u.test(clause);
}

function requestScopes(question: string) {
  const comparisons = new Set(internalRequests(question));
  return comparisonClauses(question).filter(label => label.trim()).map(label => ({
    label, comparison: comparisons.has(label), distinct: comparisons.has(label) && namesSeparateDocuments(label),
  }));
}

function documentRequirement(requests: ReturnType<typeof requestScopes>, label = '') {
  const scopes = requests.filter(scope => scope.comparison);
  if (!scopes.length) return () => namesSeparateDocuments(label) ? label : undefined;
  if (requests.length === 1) return () => scopes[0].distinct ? scopes[0].label : undefined;
  if (requests.every(scope => !scope.distinct)) return () => undefined;
  // Direct answers can contain several comparisons without item numbers.
  // Two questions can name the same plans. The cited guide's title can
  // disambiguate their topics when the answer uses different terminology.
  const labelled = internalRequests(label).length > 1 ? undefined : relatedComparisonItem(label, scopes);
  return (claim: string, cited: Source[], quotedFact: boolean) => {
    // An independent price or limit may quote several values in a single
    // sentence. Only a verbatim fact may belong to a non-comparison request.
    if (quotedFact) {
      const request = relatedComparisonItem(claim, requests);
      if (request && !request.comparison) {
        const topic = comparisonTopics(request.label);
        const quoted = comparisonTopics(claim);
        // A quote naming the other plan still belongs to the comparison,
        // even when most of its vocabulary matches the individual question.
        const alsoCompared = scopes.some(scope =>
          [...comparisonTopics(scope.label)].some(word => !topic.has(word) && quoted.has(word)));
        if (!alsoCompared) return;
      }
    }
    const request = labelled ?? relatedComparisonItem(claim, scopes) ??
      relatedComparisonItem(cited.map(source => source.title).join(' '), scopes);
    if (request) return request.distinct ? request.label : undefined;
    return scopes.find(scope => scope.distinct)?.label;
  };
}

function comparisonRequests(raw: unknown, question: string, items: ResearchItem[]) {
  if (!raw || typeof raw !== 'object' || !('kind' in raw) || raw.kind !== 'coverage' ||
      !('missing' in raw) || !Array.isArray(raw.missing)) return;
  const requests: { label: string; item?: number }[] = [];
  for (const gap of raw.missing) {
    const span = typeof gap === 'string' ? gap : gap?.span;
    const item = typeof gap === 'object' && gap ? gap.item : undefined;
    if (typeof span !== 'string' || !span.trim() || !question.includes(span.trim()) ||
        (item !== undefined && !items.some(candidate => candidate.item === item))) return;
    requests.push({ label: span.trim(), item });
  }
  return requests;
}

const comparisonLabelWords = new Set(['a', 'an', 'and', 'are', 'compare', 'comparison', 'difference', 'earlier',
  'higher', 'how', 'in', 'is', 'it', 'lower', 'many', 'of', 'our', 'the', 'to', 'what', 'which']);

function comparisonTopics(text: string) {
  return new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(word => word.replace(/([a-z]{3,})s$/u, '$1')).filter(word => !comparisonLabelWords.has(word)));
}

function relatedComparisonItem<T extends { label: string }>(label: string, candidates: T[]) {
  const wanted = comparisonTopics(label);
  const ranked = candidates.map(candidate => ({ candidate, score: [...comparisonTopics(candidate.label)].filter(word => wanted.has(word)).length }))
    .filter(match => match.score).sort((left, right) => right.score - left.score);
  if (ranked[0] && ranked[0].score !== ranked[1]?.score) return ranked[0].candidate;
}

async function investigate(job: string, token: string, input: AnswerInput, plan: ResearchPlan, filterTerms: SearchTermFilter,
  generate: (purpose: GenerationPurpose, until?: number, stage?: AnswerInput) => Promise<unknown>, retryItems: (items: CheckItem[]) => Promise<unknown>,
  reviewComparison: (draft: NonNullable<AnswerInput['reviewComparison']>) => Promise<unknown>,
  startSearch: StartModelCall, deadline: number, readPage?: ReadPage, search?: SearchPages, ownership?: AbortSignal) {
  const language = input.answerLanguage ?? 'ja';
  const messages = answerMessages[language];
  const items = researchItems(plan.items, filterTerms, language);
  const asksForPublic = asksForPublicComparison(input.question);
  const requests = requestScopes(input.question);
  const scopes = requests.filter(scope => scope.comparison);
  const publicOnly = asksForPublic && !scopes.length;
  const requiresDocuments = scopes.some(scope => scope.distinct);
  // Resolve contradictory planner flags before accepting any local-only findings.
  for (const item of items) {
    if (item.compareSources && item.compareDocuments) {
      const namesDocuments = isInternalComparison(input.question) || namesSeparateDocuments(input.question);
      const external = mentionsPublicSource(input.question) || mentionsPublicSource(item.label) ||
        /\b(?:web|online|public|external|official)\b|ウェブ|サイト|外部|公式/iu.test(input.question);
      if (namesDocuments && !external) delete item.compareSources;
      else delete item.compareDocuments;
    }
    if (!item.compareSources && requiresDocuments && (items.length === 1 || relatedComparisonItem(item.label, requests)?.comparison))
      item.compareDocuments = true;
    if (item.compareDocuments) item.distinctDocumentRequest = documentRequirement(scopes, item.label);
    if (!item.compareDocuments || !asksForPublic) continue;
    if (!publicOnly && (!mentionsPublicSource(item.label) || hasInternalRequest(item.label))) continue;
    delete item.compareDocuments;
    item.compareSources = true;
  }
  const terms = filterTerms(plan.terms, items.length ? 8 : 4);
  const known = new Map<number, Finding>();
  const partialFindings: PartialFindings = new Map();
  const needsAttribution = collectFindings(plan, items, input.sources, [], known, { partialFindings });
  const attributionCheckedAt = new Map<number, number>();
  const roots = input.referenceSites ?? [];
  // Older planners may omit sites. An explicit empty list means no registered URL is relevant.
  // Some models echo the supplied URL instead of its R number. Always read
  // the registered object and deduplicate after resolving either spelling.
  const sites = Array.isArray(plan.sites) ? [...new Set(plan.sites.flatMap(ref => {
    if (typeof ref !== 'string') return [];
    const site = /^R[1-9]\d*$/.test(ref) ? roots[Number(ref.slice(1)) - 1] : roots.find(root => root.url === ref);
    return site ? [site] : [];
  }))].slice(0, 3) : roots.slice(0, 3);
  delete input.referenceSites;
  const pages: NonNullable<AnswerInput['pages']> = [];
  input.pages = pages;
  // A user's choice or observed state cannot be resolved by another lookup.
  // ifUnresolved alone still allows research before asking a fallback question.
  const awaitingFollowUp = new Set(items.filter(item => item.askUser).map(item => item.item));
  const comparisonGaps = new Set<number>();
  const reviewedComparisons = new WeakSet<Finding>();
  const reassessedWithPages = new Map<number, number>();
  let handoff: FollowUp | undefined;
  let reviewedDraft: { findings: ReadonlyMap<number, Finding>; pageCount: number } | undefined;
  const comparison = input.sources.length > 0 && (items.some(i => i.compareSources || i.compareDocuments) ||
    plan.goal === '比較' || asksForComparison(input.question));
  const internalOnly = !asksForPublic && isInternalComparison(input.question);
  const externalComparison = comparison && !internalOnly && (items.some(item => item.compareSources) || asksForPublic);
  const pendingComparison = () => ((externalComparison || asksForPublic) && !pages.length) ||
    items.some(item => item.compareSources && !known.has(item.item));
  const publicTerms = [...new Set([...terms, ...items.flatMap(i => i.terms)])];
  const optionalDeadline = deadline - 2000;
  const missing = () => items.filter(item => !known.has(item.item) && !awaitingFollowUp.has(item.item));
  // Once a partial answer exists, further research must leave time to save it.
  const reviewingPublicGaps = () => reviewedDraft && missing().every(i => i.compareSources);
  const researchDeadline = () => known.size || partialFindings.size || reviewingPublicGaps() ? optionalDeadline : deadline;
  let researchTimedOut = false;
  const checkItems = (pending: typeof items) => pending.map(({ item, label, compareSources, compareDocuments }) =>
    ({ item, label, ...(compareSources && { compareSources }), ...(compareDocuments && { compareDocuments }) }));
  const usePublicSources = (label = '', item?: ResearchItem) => {
    // A review span can contain multiple requests. In that case retain each
    // item's own scope instead of applying the public clause to its siblings.
    if (mentionsPublicSource(label) && (!asksForComparison(label) || asksForPublicComparison(label))) {
      if (!hasInternalRequest(label)) return true;
      if (item?.compareSources) return true;
    }
    if (item?.compareDocuments) return false;
    if (isInternalComparison(label) || (item && isInternalComparison(item.label))) return false;
    return Boolean(item?.compareSources || externalComparison || (!internalOnly && pages.length > 0));
  };
  const hasComparisonSources = () => (!externalComparison && input.sources.length > 1) ||
    pages.length > 0 || sites.length > 0 || (!!search && publicTerms.length > 0);
  function coversCurrentDraft() {
    const draft = reviewedDraft;
    return draft && draft.pageCount === pages.length && draft.findings.size === known.size &&
      [...known].every(([item, finding]) => draft.findings.get(item) === finding);
  }
  function discardUnreviewedComparisons(findings = known) {
    for (const [item, finding] of findings) {
      if (!(comparisonGaps.has(item) || (comparison && finding.hasComparisonConclusion &&
          usePublicSources('', items.find(entry => entry.item === item)))) ||
          reviewedComparisons.has(finding)) continue;
      retainIndependentFacts(partialFindings, item, finding.independentFacts);
      findings.delete(item);
    }
  }
  async function reassessIfPossible(pending: typeof items) {
    if (!pending.length || Date.now() >= optionalDeadline) return;
    await assess(pending, optionalDeadline).catch(() => undefined);
    ownership?.throwIfAborted();
    timeLeft(deadline);
  }
  async function checkComparison(stage: 'draft' | 'beforeLastSearch' | 'final' | 'finalValidation' = 'draft') {
    const final = stage === 'final' || stage === 'finalValidation';
    if (!comparison || handoff || (!known.size && !(pages.length && partialFindings.size)) || Date.now() >= optionalDeadline ||
        (stage === 'draft' && missing().length) || (reviewedDraft && !final) ||
        coversCurrentDraft() || !hasComparisonSources()) return;
    const refs = new Map([...input.sources.map((s, i) => [s.id, 'S' + (i + 1)] as const),
      ...pages.map((p, i) => [p.id, 'W' + (i + 1)] as const)]);
    const draft = checkItems(items).map(entry => {
      const { item } = entry;
      const finding = known.get(item);
      const facts = partialFindings.get(item) ?? [];
      const cited = finding?.cited ?? [...new Set(facts.flatMap(fact => fact.cited))];
      // Carry only ranges attributed to this finding. A review can check the
      // calculation without rediscovering the book, sheet and applicable rows.
      const workbookRanges = cited.flatMap(id => {
        const ranges = finding ? finding.workbookLocations[id] : facts.flatMap(fact => fact.workbookLocations[id] ?? []);
        return ranges?.length ? [{ source: refs.get(id)!, ranges: [...new Set(ranges)] }] : [];
      });
      return { ...entry, text: finding?.text ?? facts.map(fact => fact.text).join(' '), cited: cited.map(id => refs.get(id)!),
        ...(workbookRanges.length && { workbookRanges }) };
    });
    const raw = await reviewComparison(draft).catch(() => undefined);
    ownership?.throwIfAborted();
    timeLeft(deadline);
    const requests = comparisonRequests(raw, input.question, items);
    const needsPublicSource = externalComparison && !pages.length && !items.some(item => item.compareSources && !known.has(item.item));
    const reviewGaps: { label: string; item?: number }[] = requests && (requests.length || !needsPublicSource) ? requests :
      [{ label: usePublicSources() ? messages.comparison : messages.documentComparison }];
    const last = items.at(-1)!.item;
    const reviewItems = new Set<number>();
    const reviewLabels = new Set(reviewGaps.map(gap => gap.label));
    const seen = new Set<string>();
    const repairsToApply: { gap: ResearchItem; existing?: ResearchItem }[] = [];
    let ambiguousGap = false;
    for (const [index, { label, item: reference }] of reviewGaps.entries()) {
      const key = JSON.stringify([reference, label]);
      if (seen.has(key)) continue;
      seen.add(key);
      const previous = items.filter(i => !reviewItems.has(i.item));
      const exact = previous.find(i => i.label === label);
      const overlapping = previous.filter(i => comparisonGaps.has(i.item) &&
        !reviewLabels.has(i.label) && (i.label.includes(label) || label.includes(i.label)));
      const candidates = previous.filter(i => known.get(i.item)?.hasComparisonConclusion);
      // Reuse a prior gap at most once if a later review splits it into separate requests.
      const soleComparison = candidates.length === 1 && genericComparisonSpan.test(label) ? candidates[0] : undefined;
      const existing = reference !== undefined ? previous.find(i => i.item === reference) :
        exact ?? (overlapping.length === 1 ? overlapping[0] : relatedComparisonItem(label, previous)) ?? soleComparison;
      if (!existing && reference === undefined && candidates.length && genericComparisonSpan.test(label)) ambiguousGap = true;
      const publicGap = usePublicSources(label, existing);
      // Search terms come from the plan, even when a later review changes the scope.
      const focused = publicTerms.filter(term => label.normalize('NFKC').toLowerCase().includes(term.toLowerCase()));
      const terms = publicGap ? filterTerms(focused.length ? focused : publicTerms) : [];
      const sharedSpan = reviewGaps.some(other => other.label === label && other.item !== reference);
      const gap: ResearchItem = { label: sharedSpan && existing ? existing.label : label, item: index + 1, terms,
        ...(publicGap ? { compareSources: true } : { compareDocuments: true,
          distinctDocumentRequest: existing?.distinctDocumentRequest ?? documentRequirement(scopes, label) }) };
      reviewItems.add(existing?.item ?? last + gap.item);
      repairsToApply.push({ gap, existing });
    }
    const repairs = new Map<number, Finding>();
    const repairFacts: PartialFindings = new Map();
    if (requests) collectFindings(raw, repairsToApply.map(({ gap }) => gap), input.sources, pages, repairs,
      { comparisonRepair: true, partialFindings: repairFacts });
    for (const { gap, existing } of repairsToApply) {
      const item = existing?.item ?? last + gap.item;
      comparisonGaps.add(item);
      if (existing) {
        const finding = known.get(item);
        if (finding) retainIndependentFacts(partialFindings, item, finding.independentFacts);
        existing.label = gap.label;
        existing.compareSources = gap.compareSources;
        existing.compareDocuments = gap.compareDocuments;
        existing.distinctDocumentRequest = gap.distinctDocumentRequest;
        if (!gap.compareSources || !existing.terms.length) existing.terms = gap.terms;
        known.delete(item);
      } else items.push({ ...gap, item });
      const repair = repairs.get(gap.item);
      if (repair) {
        known.set(item, repair);
        reviewedComparisons.add(repair);
      }
      const facts = repairFacts.get(gap.item);
      if (facts) retainIndependentFacts(partialFindings, item, facts);
    }
    if (requests && !needsPublicSource && !ambiguousGap) {
      for (const [item, finding] of known) {
        if (!reviewItems.has(item) && (!comparisonGaps.has(item) || finding.hasComparisonConclusion))
          reviewedComparisons.add(finding);
      }
    }
    discardUnreviewedComparisons();
    // Record the reviewed draft before letting a separate model call change it.
    reviewedDraft = { findings: new Map(known), pageCount: pages.length };
    if (stage !== 'finalValidation') {
      const pending = missing().filter(item => reviewItems.has(item.item) && (pages.length || item.compareDocuments) &&
        reassessedWithPages.get(item.item) !== pages.length);
      for (const item of pending) reassessedWithPages.set(item.item, pages.length);
      await reassessIfPossible(pending);
    }
  }
  async function settleComparison() {
    await checkComparison('final');
    // The final check may have asked for a gap to be reassessed. Validate
    // that new conclusion without creating another round of reassessment.
    await checkComparison('finalValidation');
    discardUnreviewedComparisons();
    if (comparison && !handoff && known.size && (externalComparison || hasComparisonSources()) && !coversCurrentDraft() &&
        !items.some(item => (item.compareSources || item.compareDocuments) && !known.has(item.item))) {
      // The deadline can leave verified facts ready to save before coverage was checked.
      const item = items.at(-1)!.item + 1;
      comparisonGaps.add(item);
      items.push(usePublicSources() ? { item, label: messages.comparison, terms: [], compareSources: true } :
        { item, label: messages.documentComparison, terms: [], compareDocuments: true });
    }
  }
  async function finish(failure?: string) {
    // Already collected sources can establish missing associations.
    if (!handoff && !researchTimedOut) await reassessIfPossible(missing().filter(item =>
      needsAttribution.has(item.item) && attributionCheckedAt.get(item.item) !== pages.length));
    // An unrelated missing fact should not prevent checking the comparison.
    await settleComparison();
    const partial = findingsAnswer(items, known, pages, language, { handoff, failure, partialFindings });
    const pending = missing().filter(item => item.ifUnresolved?.kind !== 'clarify');
    if (!pending.length || (!input.sources.length && !pages.length)) return partial;
    try {
      const raw = await retryItems(checkItems(pending));
      if (raw === undefined) return partial;
      const merged = new Map(known);
      const recoveredFacts: PartialFindings = new Map();
      collectFindings(raw, pending, input.sources, pages, merged, { partialFindings: recoveredFacts });
      for (const [item, facts] of recoveredFacts) retainIndependentFacts(partialFindings, item, facts);
      // Keep actionable follow-ups for unresolved items alongside verified facts.
      const step = followUp(raw, language);
      const scope = raw && typeof raw === 'object' && 'item' in raw ? raw.item : undefined;
      const unresolved = pending.filter(item => !merged.has(item.item));
      let verifiedHandoff: FollowUp | undefined;
      if (step?.kind === 'handoff' && unresolved.length) {
        if (scope === undefined) verifiedHandoff = step;
        else {
          const item = unresolved.find(item => item.item === scope);
          if (item) item.ifUnresolved = step;
        }
      } else if (step?.kind === 'clarify') {
        for (const item of unresolved) {
          if (scope !== undefined && scope !== item.item) continue;
          item.ifUnresolved = step;
          item.askUser = true;
        }
      }
      if (merged.size === known.size)
        return findingsAnswer(items, known, pages, language, { handoff: verifiedHandoff ?? handoff, failure, partialFindings });
      if (!handoff) {
        for (const [item, finding] of merged) known.set(item, finding);
        await settleComparison();
        const checked = findingsAnswer(items, known, pages, language, { handoff: verifiedHandoff ?? handoff, failure, partialFindings });
        validate(checked, input, { fromFindings: true });
        return checked;
      }
      // When the primary model requests individual review, the second model
      // can still verify a conclusion by citing both sources for that claim.
      for (const [item, finding] of merged) {
        if (!known.has(item) && finding.hasPublicComparisonEvidence) reviewedComparisons.add(finding);
      }
      discardUnreviewedComparisons(merged);
      // A primary handoff can name facts that the second model has now verified.
      const remainingHandoff = handoff && merged.size < items.length
        ? { kind: 'handoff' as const, text: messages.remainingHandoff } : undefined;
      const answer = findingsAnswer(items, merged, pages, language, { handoff: verifiedHandoff ?? remainingHandoff, failure, partialFindings });
      validate(answer, input, { fromFindings: true });
      return answer;
    } catch {
      ownership?.throwIfAborted();
      timeLeft(deadline);
      console.warn('未確認項目の再検証を完了できず、確認済みの結果を使用します。', job);
      return partial;
    }
  }
  // A transient error on a later pass must not restart a job that already
  // has grounded findings. Unanswered items can use the remaining lookup or
  // configured verification retry. Propagate permanent and ownership errors.
  const canKeepResults = (error: unknown) => error instanceof ModelRequestError && error.retryable &&
    (known.size > 0 || partialFindings.size > 0);
  const assess = async (pending = missing(), until = researchDeadline(), evidence = pages) => {
    // A local check can already be the attribution repair. Repeat it only
    // with new pages, leaving time for the configured verification model.
    for (const { item } of pending) if (needsAttribution.has(item)) attributionCheckedAt.set(item, evidence.length);
    const stage = { ...input, checkItems: checkItems(pending), pages: evidence };
    const raw = await generate('evidence_check', until, stage).catch(error => {
      const rejectedBook = error instanceof ModelOutputError &&
        (error.message === 'missing_workbook_evidence' || error.message === 'invalid_workbook_evidence');
      if (isTimeout(error) && until < deadline) researchTimedOut = true;
      else if (!reviewingPublicGaps() && !(known.size && rejectedBook) && !canKeepResults(error)) throw error;
      ownership?.throwIfAborted();
      timeLeft(deadline);
    });
    const step = followUp(raw, language);
    if (!step && raw && typeof raw === 'object' && 'kind' in raw && (raw.kind === 'clarify' || raw.kind === 'handoff'))
      throw new ModelOutputError('invalid_model_result');
    const unresolved = collectFindings(raw, pending, input.sources, evidence, known, { partialFindings });
    for (const item of unresolved) needsAttribution.add(item);
    if (!step) return;
    const questionItem = raw && typeof raw === 'object' && 'item' in raw ? raw.item : undefined;
    if (step.kind === 'handoff' && questionItem === undefined) handoff = step;
    for (const item of pending) {
      if (known.has(item.item)) continue;
      if ((step.kind === 'clarify' && questionItem === undefined) ||
          ((step.kind === 'clarify' || step.kind === 'handoff') && questionItem === item.item)) {
        item.ifUnresolved = step;
        awaitingFollowUp.add(item.item);
      } else if (step.kind === 'insufficient' && step.text) item.ifUnresolved ??= step;
    }
  };
  let searchFailed = false;
  async function lookup(targets?: string[][], until = researchDeadline()) {
    if (!search) return [];
    ownership?.throwIfAborted();
    timeLeft(deadline);
    const goal = comparison ? '比較' : searchGoals.find(value => value === plan.goal);
    if (Date.now() >= until) return [];
    // A single cited line often omits other entries in a table or list.
    const readBodies = comparison || ((targets?.length ?? 0) > 1 &&
      pages.some(page => page.evidenceKind === 'search_quote'));
    return search(job, token, terms, startSearch, until, goal, targets, ownership, readBodies).catch(error => {
      if (isTimeout(error)) {
        if (until === deadline) throw error;
        researchTimedOut = true;
      }
      searchFailed = true;
      return [];
    });
  }
  // Targets were frozen before any external page was read. A later model
  // response can establish evidence, but cannot supply outgoing search text.
  const searchTargets = () => missing()
    .map(item => item.compareSources && !item.terms.length ? terms : item.terms).filter(words => words.length);
  let result: unknown;
  let searchRounds = 0;
  const internal = missing().filter(item => !item.compareSources && !item.terms.length);
  const parallel = Boolean(search && input.sources.length && internal.length &&
    missing().some(item => item.compareSources && (item.terms.length || terms.length)));
  if (items.length) {
    delete input.canSearch;
    // Search terms can be copied from a procedure already covered by the
    // documents. Check its other steps together before sending a web query.
    // Keep the original targets for steps the documents cannot establish.
    const checkProcedure = search && plan.goal === '操作手順' && (known.size || internal.length) &&
      !comparison && !sites.length && !input.sources.some(source => source.workbook) &&
      !mentionsPublicSource(input.question) && !/(?:最新|公式|ウェブ|ネット検索|\b(?:web|online|latest|official)\b)/iu.test(input.question);
    if (!parallel && input.sources.length) {
      const pending = checkProcedure ? missing().filter(item => !item.terms.length ||
        (!item.compareSources && !mentionsPublicSource(item.label))) : internal;
      if (pending.length) await assess(pending);
    }
    const awaiting = items.flatMap(item => item.askUser && item.ifUnresolved?.kind === 'clarify' ? [item.ifUnresolved.text] : []);
    const asksWhere = /どこ|何処|窓口|受取場所|受け取り場所|\bwhere\b|\bwhich (?:desk|office|counter|screen|channel)\b/iu.test(input.question);
    if (asksWhere && awaiting.length && known.size && !missing().length && !handoff && Date.now() < optionalDeadline) {
      const answered = [...known.values()].map(finding => finding.text);
      const location = { item: Math.max(...items.map(item => item.item)) + 1, terms: [],
        label: language === 'en' ? 'Where the user can go now' : '現時点で案内できる具体的な窓口・場所' };
      const extra = new Map<number, Finding>();
      try {
        const raw = await generate('evidence_check', optionalDeadline, {
          ...input, checkItems: checkItems([location]), reviewLocation: { answered, awaiting },
        });
        collectFindings(raw, [location], input.sources, pages, extra);
      } catch {
        ownership?.throwIfAborted();
        timeLeft(deadline);
      }
      const finding = extra.get(location.item);
      if (finding && !answered.some(text => sentenceKey(text).includes(sentenceKey(finding.text)))) {
        items.push(location);
        known.set(location.item, finding);
      }
    }
    await checkComparison();
    if (handoff || !missing().length)
      return { raw: await finish(), fallback: messages.insufficient, pendingComparison: pendingComparison(), fromFindings: true };
  }
  const siteTerms = [...new Set([...missing().flatMap(item => item.terms), ...terms])].slice(0, 16);
  const reads = readPage ? await Promise.allSettled(sites.map(async site => {
    ownership?.throwIfAborted();
    const result = await readPage(job, token, site, siteTerms, researchDeadline(), ownership);
    return (Array.isArray(result) ? result : [result]).map(p => ({ ...p, site: site.id }));
  })) : [];
  function add(page: ResearchPage) {
    if (!page.text) return false;
    if (pages.some(p => p.url === page.url && p.foundUrl === page.foundUrl && p.evidenceKind === page.evidenceKind &&
        p.text.includes(page.text))) return false;
    // New passages from a later search retain their own source ID and observation time.
    pages.push({ ...page, id: 'web-' + (pages.length + 1) });
    return true;
  }
  for (const read of reads) if (read.status === 'fulfilled') read.value.forEach(add);
  const unavailable = reads.length > 0 && reads.every(read => read.status === 'rejected');
  if (items.length) {
    if (parallel) {
      // The comparison requires public evidence independently of local
      // calculations. Keep both the prompt and validation of local items
      // isolated from pages arriving on the public branch.
      const external = () => missing().filter(item => !internal.includes(item));
      const checkPublic = async () => {
        if (pages.length) await assess(external(), optionalDeadline);
        const targets = searchTargets();
        if (handoff || researchTimedOut || !targets.length) return;
        // A search can return no usable citations (e.g. truncated output).
        // If there is no draft to review yet, the remaining lookup need not
        // wait for the independent calculation to finish.
        do {
          searchRounds++;
          const found = await lookup(targets, optionalDeadline);
          if (handoff || researchTimedOut) return;
          if (found.map(add).includes(true)) return assess(external(), optionalDeadline);
        } while (searchRounds < 2 && !searchFailed && !pages.length && !known.size && !partialFindings.size);
      };
      const results = await Promise.allSettled([assess(internal, optionalDeadline, []), checkPublic()]);
      ownership?.throwIfAborted();
      // A sibling can finish after an early failure. Re-evaluate only
      // after both branches have settled, regardless of completion order.
      for (const result of results)
        if (result.status === 'rejected' && !canKeepResults(result.reason)) throw result.reason;
      if (handoff)
        return { raw: await finish(), fallback: messages.insufficient, pendingComparison: pendingComparison(), fromFindings: true };
    } else if (pages.length && missing().length) await assess();
    await checkComparison();
    for (; search && !handoff && !researchTimedOut && searchRounds < 2; searchRounds++) {
      let targets = searchTargets();
      // Review the partial comparison while there is still a lookup available.
      if (searchRounds === 1 || !targets.length) {
        await checkComparison('beforeLastSearch');
        targets = searchTargets();
      }
      if (handoff || !targets.length) break;
      if ((await lookup(targets)).map(add).includes(true)) await assess();
    }
  } else {
    // Older/offline engines may request a single search without item metadata.
    result = pages.length ? await generate('answer') : { kind: 'insufficient' };
    const needsMore = research(result) ||
      (result !== null && typeof result === 'object' && 'kind' in result && result.kind === 'insufficient');
    if (needsMore && search && terms.length) {
      delete input.canSearch;
      if ((await lookup()).map(add).includes(true)) result = await generate('answer');
    }
  }
  let failure: string | undefined;
  if (unavailable && !pages.length) failure = messages.referenceUnavailable;
  else if (searchFailed) failure = messages.searchFailed;
  if (items.length) result = await finish(failure);
  const fallback = failure ?? messages.researchInsufficient;
  return { raw: research(result) ? { kind: 'insufficient' } : result, fallback, pendingComparison: pendingComparison(),
    fromFindings: items.length > 0 };
}

export type SelectAnswerEngine = (model: string, provider?: string) => { model: string; generate: Generate };
export class ModelConfigurationError extends Error {}

function verificationRetryReason(error: unknown, purpose: GenerationPurpose) {
  if (!(error instanceof ModelOutputError)) return;
  if (error.message === 'output_token_limit') return { reason: error.message, instruction: 'output_token_limit' } as const;
  if (error.message === 'missing_workbook_evidence' || error.message === 'invalid_workbook_evidence')
    return { reason: error.message, instruction: 'workbook' } as const;
  if (purpose === 'research_plan' && ['missing_research_items', 'invalid_answer_json', 'invalid_model_result'].includes(error.message))
    return { reason: 'missing_research_items', instruction: 'research_plan' } as const;
}

async function recordAnswerError(error: unknown, rpc: Rpc, job: string, token: string, model: string, language: Language, budget: RequestBudget) {
  if (error instanceof ModelRequestError && error.message === 'context_length_exceeded') {
    await rpc('cs_complete', {
      job, token,
      body: answerMessages[language].contextTooLarge,
      cited: [],
      route: { models: [model], outcome: 'context_length_exceeded' },
    }, budget);
    return;
  }
  if (error instanceof ModelOutputError || error instanceof ModelConfigurationError || error instanceof ModelCallStartError ||
      (error instanceof ModelRequestError && !error.retryable)) {
    await rpc('cs_fail_answer', { job, token, reason: error.message }, budget);
    if (error instanceof ModelOutputError) console.error('モデルの回答を確定できませんでした。', job, model, error.message);
    else if (error instanceof ModelCallStartError) console.error('モデル利用記録を開始できませんでした。', job, model);
    else console.error('回答リクエストが拒否されました。', job, error.message);
    return;
  }
  await rpc('cs_retry', { job, token }, budget);
  throw error;
}

export async function answerJob(
  job: string,
  rpc: Rpc,
  selectEngine: SelectAnswerEngine,
  readPage?: ReadPage,
  search?: SearchPages,
  intakeDeadline?: number,
) {
  const claim = await rpc<(Claim & { leaseUntil: string; answerDeadline: string }) | null>('cs_claim_answer',
    { job }, { deadline: intakeDeadline });
  if (!claim) return;
  const { token, answerModel, answerProvider, answerDeadline, leaseUntil, reportTurns, ...material } = claim;
  const deadline = Date.parse(answerDeadline);
  const lease = maintainAnswerLease(rpc, job, token, leaseUntil, deadline);
  const budget = { deadline, signal: lease.signal };
  const calls = trackModelCalls(rpc, job, token, budget);
  let model = defaultAnswerModel;
  try {
    timeLeft(deadline);
    const engine = selectEngine(answerModel, answerProvider);
    model = engine.model;
    const input: AnswerInput = material;
    const priorSteps = activeAttemptedSteps(reportTurns ?? input.history ?? []);
    if (priorSteps.length) input.priorAttemptedSteps = priorSteps;
    if (search) input.canSearch = true;
    if (!readPage) delete input.referenceSites;
    let fallback = answerMessages[input.answerLanguage ?? 'ja'].insufficient;
    let attemptedSteps: string[] | undefined;
    let correctedSteps: string[] | undefined;
    const generate = async (selected: ReturnType<SelectAnswerEngine>, purpose: GenerationPurpose, stageInput: AnswerInput, until = deadline) => {
      timeLeft(until);
      lease.signal.throwIfAborted();
      model = selected.model;
      const output = await selected.generate(model, stageInput, calls.start(purpose), until, lease.signal);
      if (purpose === 'research_plan' && research(output) && output.requestItemPlan)
        throw new ModelOutputError('missing_research_items');
      return output;
    };
    const reserveRetry = async (reason: string, until = deadline) => {
      timeLeft(until);
      lease.signal.throwIfAborted();
      const selected = await rpc<string | null>('cs_reserve_verification_retry', { job, token, reason }, { ...budget, deadline: until });
      if (isStoredAnswerModel(selected)) {
        console.info('回答の検証を再試行します。', job, selected, reason);
        return selectEngine(selected);
      }
    };
    const retryItems = async (checkItems: NonNullable<AnswerInput['checkItems']>) => {
      // Leave time to save the primary findings if this optional call times out.
      const until = deadline - 2000;
      if (Date.now() >= until) return;
      const selected = await reserveRetry('unresolved_research_items', until);
      if (selected) return generate(selected, 'evidence_check', { ...input, answerDraft:undefined, checkItems, verificationRetry: 'unresolved_items' }, until);
    };
    const ask = async (purpose: GenerationPurpose, until = deadline, stage = input) => {
      let output: unknown;
      try {
        output = await generate(engine, purpose, stage, until);
      } catch (error) {
        const retry = verificationRetryReason(error, purpose);
        if (!retry) throw error;
        const selected = await reserveRetry(retry.reason, until);
        if (!selected) throw error;
        output = await generate(selected, purpose, { ...stage, verificationRetry: retry.instruction }, until);
      }
      const reports = reportedActions(output, input.question, priorSteps);
      attemptedSteps ??= reports.attemptedSteps;
      correctedSteps ??= reports.correctedSteps;
      return output;
    };
    let raw = await ask('answer');
    let pendingComparison = false;
    let fromFindings = false;
    if (research(raw) && raw.requestItemPlan) {
      input.requestItemPlan = true;
      input.answerDraft = raw.answerDraft;
      raw = await ask('research_plan');
      delete input.requestItemPlan;
    }
    if (research(raw)) {
      const history = reportTurns?.every(turn => typeof turn.searchable === 'boolean')
        ? reportTurns.map(turn => ({ question: turn.question, searchable: turn.searchable === true }))
        : input.history.map(turn => ({ question: turn.question, searchable: true }));
      const filterTerms = searchTermFilter([...history, { question: input.question, searchable: true }]);
      const reviewComparison = (draft: NonNullable<AnswerInput['reviewComparison']>) => generate(engine, 'evidence_check', {
        ...input, reviewComparison:draft, checkItems:undefined, answerDraft:undefined,
      }, deadline - 2000);
      const checked = await investigate(job, token, input, raw, filterTerms, ask, retryItems, reviewComparison, calls.start('web_search'), deadline, readPage, search, lease.signal);
      raw = checked.raw;
      fallback = checked.fallback;
      pendingComparison = checked.pendingComparison;
      fromFindings = checked.fromFindings;
    }
    timeLeft(deadline);
    lease.signal.throwIfAborted();
    // A direct handoff can skip research even when a site or search provider is configured.
    const comparisonUnavailable = !input.pages && asksForPublicComparison(input.question);
    const result = validate(raw, input, { localOnly: comparisonUnavailable, pendingComparison, fromFindings });
    const cited = result.kind === 'answer' ? result.cited : [];
    const nextStep = result.kind === 'answer' ? result.nextStep : undefined;
    const body = result.text ?? fallback;
    const { plain, offsets } = placeSearchLinks(body, input.pages, cited);
    const comparisonMessage = answerMessages[input.answerLanguage ?? 'ja'].comparisonUnavailable;
    const comparisonNotice = comparisonUnavailable && result.kind === 'answer' &&
      !plain.includes(comparisonMessage) && comparisonMessage !== nextStep?.text
      ? comparisonMessage : undefined;
    const webSources = (input.pages ?? []).filter(p => cited.includes(p.id))
      .map(p => ({
        url: p.url, title: p.title,
        ...(p.evidenceKind ? { via: 'search', foundUrl: p.foundUrl, evidenceKind: p.evidenceKind, offsets: offsets.get(p.id) } : { site: p.site }),
        ...(p.evidenceKind === 'search_quote' ? { receivedAt: p.receivedAt } : { retrievedAt: p.retrievedAt }),
      }));
    await rpc('cs_complete', {
      job,
      token: claim.token,
      body: [plain, comparisonNotice, nextStep?.text].filter(Boolean).join('\n'),
      cited: cited.filter(id => input.sources.some(s => s.id === id)),
      route: { models: calls.models.size ? [...calls.models] : [model],
        outcome: nextStep?.kind ?? (comparisonNotice ? 'insufficient' : result.kind), ...(attemptedSteps && { attemptedSteps }),
        ...(correctedSteps?.length && { correctedSteps }),
        ...(webSources.length ? { webSources } : {}),
        ...(result.kind === 'answer' && result.workbookLocations ? { workbookLocations: result.workbookLocations } : {}) },
    }, budget);
  } catch (error) {
    if (lease.signal.aborted) return;
    if (Date.now() < deadline && !isTimeout(error) && !(error instanceof ModelRequestError && error.message === 'answer_timeout')) {
      try {
        await recordAnswerError(error, rpc, job, token, model, claim.answerLanguage ?? 'ja', budget);
        return;
      } catch (recordError) {
        if (lease.signal.aborted) return;
        if (Date.now() < deadline && !isTimeout(recordError)) throw recordError;
      }
    }
    // Only the timeout notice can outlive the question. A read or maintenance can recover it.
    await rpc('cs_fail_answer', { job, token, reason: 'answer_timeout' }, { signal: AbortSignal.timeout(2000) });
    console.warn('回答の制限時間に達したため中断しました。', job);
  } finally {
    lease.stop();
    await calls.flush();
  }
}


export function conversation(input: AnswerInput) {
  return JSON.stringify({ history: input.history ?? [], question: input.question,
    priorAttemptedSteps: input.priorAttemptedSteps,
    canSearch: input.canSearch, requestItemPlan: input.requestItemPlan, answerDraft: input.answerDraft, checkItems: input.checkItems,
    reviewComparison: input.reviewComparison, reviewLocation: input.reviewLocation,
    referenceSites: input.referenceSites?.map((s, i) => ({ id: 'R' + (i+1), url: s.url })),
    pages: input.pages?.map((p, i) => ({ id: 'W' + (i+1), via: p.site ? 'priority' : 'search', url: p.url, title: p.title, text: p.text })),
  });
}

interface OpenAIOutputItem {
  type: string;
  role?: string;
  phase?: string;
  status?: string;
  content?: { type: string; text?: string }[];
}

const openaiOutputTokenLimit = 4000;

export function openai(apiKey: string, ttl: string = '30m', storage?: OriginalReader): Generate {
  return async (model, input, startCall, deadline, ownership) => {
    const books = await attachWorkbooks('openai', apiKey, input.bot, input.sources, storage, deadline, ownership);
    const cache = /^gpt-(?:6(?:[.-]|$)|5\.[6-9](?:-|$))/.test(model);
    const material = {
      type: 'input_text',
      text: corpusText(input.sources, books),
      ...(cache ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
    };
    // Workbook calculations can consume most of a turn. Leave a save margin,
    // but let a single slow analysis use the available question budget.
    const workbookTimeout = deadline === undefined ? 100000 : Math.max(100000, deadline - Date.now() - 2000);
    const signal = requestSignal(books.size ? workbookTimeout : 45000, deadline, ownership);
    return requestModel(startCall, 'openai', model, 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        ...(books.size && model === 'gpt-6.1-terra' ? { reasoning: { effort: 'low' } } : {}),
        ...(books.size ? { tools: [{ type: 'code_interpreter', container: { type: 'auto',
          file_ids: Array.from(books.values(), book => book.fileId) } }] } : {}),
        input: [
          { role: 'developer', content: answerInstructions(input, books.size ? workbookInstructions : undefined) },
          { role: 'user', content: [material] },
          { role: 'user', content: conversation(input) },
        ],
        prompt_cache_key: 'cs-' + input.bot,
        ...(cache
          ? { prompt_cache_options: { mode: 'explicit', ttl: ttl === '12h' ? '12h' : '30m' } }
          : {}),
        truncation: 'disabled',
        text: { format: { type: 'json_object' } },
        store: false,
        max_output_tokens: openaiOutputTokenLimit,
      }),
      signal,
    }, (response, data) => {
      if (!response.ok) {
        if (evictMissingWorkbooks(response.status, data?.error?.message, books)) throw new Error('workbook_file_expired');
        throw new ModelRequestError('openai', response.status, data?.error?.code);
      }
      if (data?.status === 'failed') {
        const code = data.error?.code;
        if (code === 'server_error' || code === 'rate_limit_exceeded') throw new Error('openai_' + code);
        throw new ModelOutputError('openai_failed');
      }
      const output: OpenAIOutputItem[] = Array.isArray(data?.output) ? data.output : [];
      function incomplete(status: unknown) {
        const reason = data?.incomplete_details?.reason;
        const atLimit = reason === 'max_output_tokens' || (reason == null && data?.usage?.output_tokens === openaiOutputTokenLimit);
        const refused = output.some(item => Array.isArray(item?.content) && item.content.some(part => part?.type === 'refusal'));
        return new ModelOutputError(status === 'incomplete' && atLimit && !refused ? 'output_token_limit' : 'openai_incomplete');
      }
      if (data?.status !== 'completed') throw incomplete(data?.status);

      for (const item of output.toReversed()) {
        // A message before a tool call can be a progress update, even without a phase.
        if (item?.type === 'code_interpreter_call') break;
        if (item?.type !== 'message' || item.role !== 'assistant' || item.phase === 'commentary') continue;
        if (item.status !== undefined && item.status !== 'completed') throw incomplete(item.status);
        const parts = item.content;
        if (!Array.isArray(parts)) break;
        if (parts.some(part => part?.type === 'refusal')) return { kind: 'insufficient' };
        const text = parts.filter(part => part?.type === 'output_text').map(part => part.text).join('').trim();
        if (!text) break;
        const parsed = parseAnswerJson(text);
        const ranTool = output.some(o => o?.type === 'code_interpreter_call' && o.status === 'completed');
        return resolveWorkbookAnswer(parsed, input, books, ranTool);
      }
      throw new ModelOutputError('openai_missing_answer');
    });
  };
}

export function anthropic(apiKey: string, storage?: OriginalReader): Generate {
  return async (model, input, startCall, deadline, ownership) => {
    const books = await attachWorkbooks('anthropic', apiKey, input.bot, input.sources, storage, deadline, ownership);
    const signal = requestSignal(books.size ? 100000 : 35000, deadline, ownership);
    return requestModel(startCall, 'anthropic', model, 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        max_tokens: books.size ? 4000 : 1800,
        system: answerInstructions(input, books.size ? workbookInstructions : undefined),
        ...(books.size ? { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] } : {}),
        messages: [
          {
            role: 'user',
            content: [
              ...Array.from(books.values(), book => ({ type: 'container_upload', file_id: book.fileId })),
              { type: 'text', text: corpusText(input.sources, books), cache_control: { type: 'ephemeral' } },
              { type: 'text', text: conversation(input) },
            ],
          },
        ],
      }),
      signal,
    }, (response, data) => {
      if (!response.ok) {
        if (evictMissingWorkbooks(response.status, data?.error?.message, books)) throw new Error('workbook_file_expired');
        const overLimit =
          response.status === 400 &&
          /prompt is too long|context length|context window/i.test(data?.error?.message ?? '');
        throw new ModelRequestError(
          'anthropic',
          response.status,
          overLimit ? 'context_length_exceeded' : undefined,
        );
      }
      if (data.stop_reason === 'max_tokens') throw new ModelOutputError('output_token_limit');
      if (data.stop_reason === 'pause_turn' || data.stop_reason === 'refusal')
        throw new ModelOutputError('anthropic_' + data.stop_reason);
      if (!Array.isArray(data.content)) throw new ModelOutputError('invalid_model_result');
      const blocks = data.content as { type: string; text?: string; content?: { type?: string; return_code?: number } }[];
      const lastTool = blocks.findLastIndex(b => b.type.endsWith('_tool_result'));
      const parsed = parseAnswerJson(blocks.slice(lastTool + 1).filter(b => b.type === 'text').map(b => b.text).join(''));
      const ranTool = blocks.some(b => ['bash_code_execution_tool_result', 'code_execution_tool_result'].includes(b.type)
        && b.content?.return_code === 0);
      return resolveWorkbookAnswer(parsed, input, books, ranTool);
    });
  };
}
