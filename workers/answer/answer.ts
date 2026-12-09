import { ModelCallStartError, requestModel, trackModelCalls, type StartModelCall, type GenerationPurpose } from './model-calls.ts';
import { timeLeft, requestSignal, isTimeout, type RequestBudget } from '../../supabase/functions/_shared/deadline.ts';
import { maintainAnswerLease } from './lease.ts';
import { activeAttemptedSteps, reportedActions, type ActionReport } from '../../supabase/functions/_shared/attempted-steps.ts';
import { defaultAnswerModel, isStoredAnswerModel } from '../../supabase/functions/_shared/answer-models.ts';
export { defaultAnswerModel };
import { attachWorkbooks, evictMissingWorkbooks, workbookInstructions, resolveWorkbookAnswer, ModelRequestError, type OriginalReader, type Workbook } from './workbooks.ts';
import { answerInstructions, corpusText, ModelOutputError, parseAnswerJson, type AnswerDraft } from './corpus.ts';
import type { Rpc } from '../../supabase/functions/_shared/db.ts';
import { publicSearchTerms, searchGoals, type SearchPage } from '../../supabase/functions/_shared/web-research.ts';
import type { PublicPage } from '../../supabase/functions/_shared/public-page.ts';
import { collectFindings, findingsAnswer, followUp, researchItems, type CheckItem, type Finding, type FollowUp } from './research-findings.ts';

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
  answerModel: string;
  answerProvider?: string;
  answerDeadline?: string;
  token: string;
  bot: string;
  history: { question: string; answer?: string }[];
  reportTurns?: ActionReport[];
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
  reviewComparison?: { label: string; text: string; cited: string[] }[];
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
const insufficient = '公開中の資料を確認しましたが、この質問に答えるための情報は見つかりませんでした。';

function validate(value: unknown, { sources, pages, history }: AnswerInput): Result {
  if (!value || typeof value !== 'object') throw new ModelOutputError('invalid_model_result');
  const result = value as Record<string, unknown>;
  function currentStep(value: unknown) {
    const step = followUp(value);
    // A short user reply may leave the model asking its previous question verbatim.
    const previous = history?.at(-1)?.answer?.trimEnd();
    if (step?.kind === 'clarify' && previous?.endsWith(step.text))
      return { kind: 'insufficient' as const, text: 'お聞きした内容をもとに公開資料を確認しましたが、該当する情報は見つかりませんでした。' };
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
    result.cited.every((id) => sources.some((s) => s.id === id) || pages?.some(p => p.id === id))
  ) {
    const locations: Record<string, string> = {};
    for (const source of sources) {
      if (!source.workbook || !result.cited.includes(source.id)) continue;
      const location = (result.workbookLocations as Record<string, unknown> | undefined)?.[source.id];
      if (typeof location !== 'string' || !location) throw new ModelOutputError('missing_workbook_evidence');
      locations[source.id] = location;
    }
    return { kind: 'answer', text: result.text.trim(), cited: [...new Set<string>(result.cited)], nextStep: currentStep(result.nextStep),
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

async function investigate(job: string, token: string, input: AnswerInput, plan: ResearchPlan,
  generate: (purpose: GenerationPurpose, until?: number) => Promise<unknown>, retryItems: (items: CheckItem[]) => Promise<unknown>,
  reviewComparison: (draft: NonNullable<AnswerInput['reviewComparison']>) => Promise<unknown>,
  startSearch: StartModelCall, deadline: number, readPage?: ReadPage, search?: SearchPages, ownership?: AbortSignal) {
  const questions = [input.question, ...input.history.map(t => t.question)];
  const items = researchItems(plan.items, questions);
  const terms = publicSearchTerms(plan.terms, questions, items.length ? 8 : 4);
  const known = new Map<number, Finding>();
  collectFindings(plan, items, input.sources, [], known);
  const roots = input.referenceSites ?? [];
  delete input.referenceSites;
  const pages: NonNullable<AnswerInput['pages']> = [];
  input.pages = pages;
  const awaitingClarification = new Set<number>();
  let handoff: FollowUp | undefined;
  let reviewed = false;
  const comparison = input.sources.length > 0 && (items.some(i => i.compareSources) || plan.goal === '比較' ||
    /照合|比較|突き合わ|照らし合わ|と比べ|に照らし/u.test(input.question));
  const missing = () => items.filter(item => !known.has(item.item) && !awaitingClarification.has(item.item));
  const researchDeadline = () => reviewed && missing().every(i => i.compareSources) ? deadline - 2000 : deadline;
  const checkItems = (pending: typeof items) => pending.map(({ item, label, compareSources }) =>
    compareSources ? { item, label, compareSources } : { item, label });
  async function checkComparison() {
    if (reviewed || handoff || !items.length || known.size !== items.length) return;
    if (!comparison) return;
    const publicTerms = [...new Set([...terms, ...items.flatMap(i => i.terms)])];
    if (!pages.length && !(roots.length && Array.isArray(plan.sites) && plan.sites.length) && !(search && publicTerms.length)) return;
    // Even a cited value does not establish that the requested conclusion is present.
    const localOnly = [...known.values()].some(f => f.cited.every(id => input.sources.some(s => s.id === id)));
    if (!localOnly && !(items.length > 1 && input.sources.length && pages.length)) return;
    reviewed = true;
    const refs = new Map([...input.sources.map((s, i) => [s.id, 'S' + (i + 1)] as const),
      ...pages.map((p, i) => [p.id, 'W' + (i + 1)] as const)]);
    const draft = items.map(({ item, label }) => {
      const finding = known.get(item)!;
      return { label, text: finding.text, cited: finding.cited.map(id => refs.get(id)!) };
    });
    const raw = await reviewComparison(draft).catch(() => undefined);
    ownership?.throwIfAborted();
    timeLeft(deadline);
    const review = raw as { kind?: unknown; missing?: unknown } | undefined;
    const spans = review?.missing;
    const valid = review?.kind === 'coverage' && Array.isArray(spans) && spans.every(span =>
      typeof span === 'string' && span.trim().length > 0 && input.question.includes(span.trim()));
    const labels: string[] = valid ? spans.map(span => span.trim()) : ['質問で求められた資料と公開情報の照合結果'];
    // Search terms were selected before reading web content. Review text never becomes a query.
    const gaps = researchItems(labels.map(label => {
      const focused = publicTerms.filter(term => label.normalize('NFKC').toLowerCase().includes(term.toLowerCase()));
      return { label, terms: focused.length ? focused : publicTerms };
    }), questions).map(item => ({ ...item, compareSources: true as const }));
    const repairs = new Map<number, Finding>();
    if (valid) collectFindings(raw, gaps, input.sources, pages, repairs);
    const last = items.at(-1)!.item;
    for (const gap of gaps) {
      if (gaps.find(g => g.label === gap.label) !== gap) continue;
      const existing = items.find(i => i.label === gap.label);
      const item = existing?.item ?? last + gap.item;
      if (existing) {
        existing.compareSources = true;
        if (!existing.terms.length) existing.terms = gap.terms;
        known.delete(item);
      } else items.push({ ...gap, item });
      const repair = repairs.get(gap.item);
      if (repair) known.set(item, repair);
    }
  }
  async function finish(failure?: string) {
    const partial = findingsAnswer(items, known, pages, handoff, failure);
    const pending = missing().filter(item => item.ifUnresolved?.kind !== 'clarify');
    if (!pending.length || (!input.sources.length && !pages.length)) return partial;
    try {
      const raw = await retryItems(checkItems(pending));
      if (raw === undefined) return partial;
      const merged = new Map(known);
      collectFindings(raw, pending, input.sources, pages, merged);
      if (merged.size === known.size) return partial;
      if (merged.size === items.length && !reviewed && !handoff) {
        for (const [item, finding] of merged) known.set(item, finding);
        await checkComparison();
        const checked = findingsAnswer(items, known, pages, undefined, failure);
        validate(checked, input);
        return checked;
      }
      // A primary handoff can name facts that the second model has now verified.
      const remainingHandoff = handoff && merged.size < items.length
        ? { kind: 'handoff' as const, text: '残りの項目は、個別に確認する必要があります。' } : undefined;
      const answer = findingsAnswer(items, merged, pages, remainingHandoff, failure);
      validate(answer, input);
      return answer;
    } catch {
      ownership?.throwIfAborted();
      timeLeft(deadline);
      console.warn('未確認項目の再検証を完了できず、確認済みの結果を使用します。', job);
      return partial;
    }
  }
  const assess = async (pending = missing()) => {
    input.checkItems = checkItems(pending);
    const until = researchDeadline();
    const raw = await generate('evidence_check', until).catch(error => {
      if (until === deadline) throw error;
      ownership?.throwIfAborted();
      timeLeft(deadline);
    });
    collectFindings(raw, pending, input.sources, pages, known);
    const step = followUp(raw);
    if (!step) {
      if (raw && typeof raw === 'object' && 'kind' in raw && (raw.kind === 'clarify' || raw.kind === 'handoff'))
        throw new ModelOutputError('invalid_model_result');
      return;
    }
    if (step.kind === 'handoff') handoff = step;
    const questionItem = raw && typeof raw === 'object' && 'item' in raw ? raw.item : undefined;
    for (const item of pending) {
      if (known.has(item.item)) continue;
      if (step.kind === 'clarify' && (questionItem === undefined || questionItem === item.item)) {
        item.ifUnresolved = step;
        awaitingClarification.add(item.item);
      } else if (step.kind === 'insufficient' && step.text) item.ifUnresolved ??= step;
    }
  };
  let result: unknown;
  if (items.length) {
    delete input.canSearch;
    const internal = missing().filter(item => !item.compareSources && !item.terms.length);
    if (input.sources.length && internal.length) await assess(internal);
    await checkComparison();
    if (handoff || !missing().length)
      return { raw: await finish(), fallback: insufficient };
  }
  const refs = Array.isArray(plan.sites) ? [...new Set(plan.sites)] : [];
  const selected = refs.flatMap(ref => {
    if (typeof ref !== 'string' || !/^R[1-9]\d*$/.test(ref)) return [];
    const site = roots[Number(ref.slice(1)) - 1];
    return site ? [site] : [];
  }).slice(0, 3);
  // Older planners may omit sites. An explicit empty list means no registered URL is relevant.
  const sites = Array.isArray(plan.sites) ? selected : roots.slice(0, 3);
  const siteTerms = [...new Set([...items.filter(item => !known.has(item.item)).flatMap(item => item.terms), ...terms])].slice(0, 16);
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
  let searchFailed = false;
  async function searchWeb(targets?: string[][]) {
    if (!search) return false;
    ownership?.throwIfAborted();
    timeLeft(deadline);
    const goal = comparison ? '比較' : searchGoals.find(value => value === plan.goal);
    const until = researchDeadline();
    if (Date.now() >= until) return false;
    const results = await search(job, token, terms, startSearch, until, goal, targets, ownership, comparison).catch(error => {
      if (isTimeout(error) && until === deadline) throw error;
      searchFailed = true;
      return [];
    });
    return results.map(add).includes(true);
  }
  if (items.length) {
    if (pages.length && missing().length) await assess();
    await checkComparison();
    // Targets were frozen before any external page was read. A later model
    // response can establish evidence, but cannot supply outgoing search text.
    for (let round = 0; search && !handoff && round < 2; round++) {
      const targets = missing().map(item => item.compareSources && !item.terms.length ? terms : item.terms).filter(words => words.length);
      if (!targets.length) break;
      if (await searchWeb(targets)) {
        await assess();
        await checkComparison();
      }
    }
  } else {
    // Older/offline engines may request a single search without item metadata.
    result = pages.length ? await generate('answer') : { kind: 'insufficient' };
    const needsMore = research(result) ||
      (result !== null && typeof result === 'object' && 'kind' in result && result.kind === 'insufficient');
    if (needsMore && search && terms.length) {
      delete input.canSearch;
      if (await searchWeb()) result = await generate('answer');
    }
  }
  let failure: string | undefined;
  if (unavailable && !pages.length) failure = '参照先のページを読み込めませんでした。公開中の資料には、回答に必要な情報が見つかりませんでした。';
  else if (searchFailed) failure = 'Web検索を完了できませんでした。参照できた資料には、回答に必要な情報が見つかりませんでした。';
  if (items.length) result = await finish(failure);
  const fallback = failure ?? '参照できた資料やヘルプには、この質問に答えるための情報が見つかりませんでした。';
  return { raw: research(result) ? { kind: 'insufficient' } : result, fallback };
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

async function recordAnswerError(error: unknown, rpc: Rpc, job: string, token: string, model: string, budget: RequestBudget) {
  if (error instanceof ModelRequestError && error.message === 'context_length_exceeded') {
    await rpc('cs_complete', {
      job, token,
      body: '公開中の資料と会話の情報量が上限を超えたため、すべての資料を確認できませんでした。資料の管理者にお問い合わせください。',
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
    let fallback = insufficient;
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
    const ask = async (purpose: GenerationPurpose, until = deadline) => {
      let output: unknown;
      try {
        output = await generate(engine, purpose, input, until);
      } catch (error) {
        const retry = verificationRetryReason(error, purpose);
        if (!retry) throw error;
        const selected = await reserveRetry(retry.reason, until);
        if (!selected) throw error;
        output = await generate(selected, purpose, { ...input, verificationRetry: retry.instruction }, until);
      }
      const reports = reportedActions(output, input.question, priorSteps);
      attemptedSteps ??= reports.attemptedSteps;
      correctedSteps ??= reports.correctedSteps;
      return output;
    };
    let raw = await ask('answer');
    if (research(raw) && raw.requestItemPlan) {
      input.requestItemPlan = true;
      input.answerDraft = raw.answerDraft;
      raw = await ask('research_plan');
      delete input.requestItemPlan;
    }
    if (research(raw)) {
      const reviewComparison = (draft: NonNullable<AnswerInput['reviewComparison']>) => generate(engine, 'evidence_check', {
        ...input, reviewComparison:draft, checkItems:undefined, answerDraft:undefined,
      }, deadline - 2000);
      const checked = await investigate(job, token, input, raw, ask, retryItems, reviewComparison, calls.start('web_search'), deadline, readPage, search, lease.signal);
      raw = checked.raw;
      fallback = checked.fallback;
    }
    timeLeft(deadline);
    lease.signal.throwIfAborted();
    const result = validate(raw, input);
    const cited = result.kind === 'answer' ? result.cited : [];
    const nextStep = result.kind === 'answer' ? result.nextStep : undefined;
    const body = result.text ?? fallback;
    const { plain, offsets } = placeSearchLinks(body, input.pages, cited);
    const webSources = (input.pages ?? []).filter(p => cited.includes(p.id))
      .map(p => ({
        url: p.url, title: p.title,
        ...(p.evidenceKind ? { via: 'search', foundUrl: p.foundUrl, evidenceKind: p.evidenceKind, offsets: offsets.get(p.id) } : { site: p.site }),
        ...(p.evidenceKind === 'search_quote' ? { receivedAt: p.receivedAt } : { retrievedAt: p.retrievedAt }),
      }));
    await rpc('cs_complete', {
      job,
      token: claim.token,
      body: nextStep?.text ? plain + '\n' + nextStep.text : plain,
      cited: cited.filter(id => input.sources.some(s => s.id === id)),
      route: { models: calls.models.size ? [...calls.models] : [model],
        outcome: nextStep?.kind ?? result.kind, ...(attemptedSteps && { attemptedSteps }),
        ...(correctedSteps?.length && { correctedSteps }),
        ...(webSources.length ? { webSources } : {}),
        ...(result.kind === 'answer' && result.workbookLocations ? { workbookLocations: result.workbookLocations } : {}) },
    }, budget);
  } catch (error) {
    if (lease.signal.aborted) return;
    if (Date.now() < deadline && !isTimeout(error) && !(error instanceof ModelRequestError && error.message === 'answer_timeout')) {
      try {
        await recordAnswerError(error, rpc, job, token, model, budget);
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
    reviewComparison: input.reviewComparison,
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
      text: corpusText(input.sources),
      ...(cache ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
    };
    const signal = requestSignal(books.size ? 100000 : 45000, deadline, ownership);
    return requestModel(startCall, 'openai', model, 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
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
              { type: 'text', text: corpusText(input.sources), cache_control: { type: 'ephemeral' } },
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
