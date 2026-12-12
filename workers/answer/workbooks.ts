import { requestSignal, type RequestBudget } from '../../supabase/functions/_shared/deadline.ts';
import { answerStatements } from '../../supabase/functions/_shared/handoff-reason.ts';
import { excelFormat } from '../../supabase/functions/_shared/file-formats.ts';
import { originalKey, type Originals } from '../../supabase/functions/_shared/originals.ts';
import { rangeBounds } from './workbook-ranges.ts';
import { workbookSheets } from '../ingest/excel.ts';
import { attributedDraftCells, ModelOutputError, resolveAnswer, type AnswerDraft } from './corpus.ts';
import { sentenceKey } from './research-findings.ts';
import type { AnswerInput, Source } from './answer.ts';

export interface Workbook { importId: string; size: number; sha256: string }
export interface WorkbookCell { source: string; sheet: string; range: string; claim?: string }
export type OriginalReader = Pick<Originals, 'read'>;

export class ModelRequestError extends Error {
  readonly retryable: boolean;
  constructor(provider: 'openai' | 'anthropic' | 'google', status: number, code?: string) {
    super(code === 'context_length_exceeded' || status === 413 ? 'context_length_exceeded' :
      status === 408 || status === 504 ? 'answer_timeout' : provider + '_http_' + status);
    this.retryable = this.message !== 'answer_timeout' && (status >= 500 || [409, 429].includes(status));
  }
}

interface Uploaded { fileId: string; sheets: string[]; until: number }
export type WorkbookFiles = Map<string, Uploaded>;
// Bounded, isolate-local reuse of immutable originals. Remote files expire even
// if an upload succeeds and this worker exits before recording its response.
const cache = new Map<string, Uploaded>();
export function evictMissingWorkbooks(status: number, message: unknown, files: WorkbookFiles) {
  if (![400, 404].includes(status) || typeof message !== 'string' || !/not found|expired|does not exist/i.test(message)) return false;
  let removed = false;
  for (const book of files.values()) {
    if (!message.includes(book.fileId)) continue;
    for (const [key, entry] of cache) if (entry === book) cache.delete(key);
    removed = true;
  }
  return removed;
}
async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
export async function readWorkbookOriginal(storage: OriginalReader, bot: string, book: Workbook, budget?: RequestBudget) {
  const bytes = await storage.read(originalKey(bot, book.importId), book.size, budget);
  if (bytes.length !== book.size || await digest(bytes) !== book.sha256) throw new Error('workbook_original_changed');
  return bytes;
}
export async function attachWorkbooks(provider: 'openai' | 'anthropic', apiKey: string,
  bot: string, sources: Source[], storage?: OriginalReader, deadline?: number, ownership?: AbortSignal): Promise<WorkbookFiles> {
  const files: WorkbookFiles = new Map();
  const books = sources.filter((source): source is Source & { workbook: Workbook } => !!source.workbook);
  if (!books.length) return files;
  if (!storage) throw new Error('workbook_storage_unavailable');
  const scope = await digest(new TextEncoder().encode(apiKey));
  for (const source of books) {
    ownership?.throwIfAborted();
    const book = source.workbook;
    const key = [provider, scope, bot, book.importId, book.sha256].join('/');
    const saved = cache.get(key);
    if (saved && saved.until > Date.now() + 180000) {
      files.set(source.id, saved);
      continue;
    }
    const bytes = await readWorkbookOriginal(storage, bot, book, { deadline, signal: ownership });
    const sheets = await workbookSheets(bytes);
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(bytes)], { type: excelFormat.mime }), book.importId + '.xlsx');
    let url: string, headers: Record<string, string>;
    if (provider === 'openai') {
      url = 'https://api.openai.com/v1/files';
      headers = { authorization: 'Bearer ' + apiKey };
      form.set('purpose', 'user_data');
      form.set('expires_after[anchor]', 'created_at');
      form.set('expires_after[seconds]', '3600');
    } else {
      url = 'https://api.anthropic.com/v1/files';
      headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
      form.set('expires_in_seconds', '3600');
    }
    const started = Date.now();
    const res = await fetch(url, { method: 'POST', headers, body: form, redirect: 'error', signal: requestSignal(20000, deadline, ownership) });
    if (!res.ok) throw new ModelRequestError(provider, res.status);
    const data = await res.json();
    if (typeof data.id !== 'string' || !data.id) throw new Error('workbook_upload_incomplete');
    const remoteExpiry = typeof data.expires_at === 'number' ? data.expires_at * 1000 : Date.parse(data.expires_at);
    const record = { fileId: data.id, sheets, until: Math.min(started + 3600000, remoteExpiry || Infinity) };
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(key, record);
    files.set(source.id, record);
  }
  return files;
}

export const workbookInstructions = [
  '各出典IDに対応するXLSX原本はコード実行環境にあります。Excelを根拠にする場合は実際のファイルパスを確認し、対応する原本をPythonで開いてください。',
  '出典ごとに示したシート名から必要な表を選び、原本のパス取得・読込・見出しの特定を一度のPython実行にまとめます。見出しや条件の列を特定できるまでは値の行を出力しません。',
  'シート名や見出しから構造を確認し、必要な条件を全シート・全行から検索できます。シート間の照合、絞り込み、集計、計算はPython内で行ってください。単位、脚注、数式と保存値を確認し、空欄とゼロを区別します。根拠不足や計算できない数式は推測しません。',
  '途中のツール出力にも、表全体や先頭数行の見本を表示しないでください。小さな表にも適用します。シートを走査するループ内で行を順番に表示したり、head()で標本を表示したりしません。構造の確認には列名・見出し・単位だけを使い、値は必ず質問の対象・日時等で絞り込んだ後、必要な列と計算結果・根拠セルだけを出力します。',
  '回答のcitedに出典IDを含め、参照箇所はexcelCellsに [{"source":"S1","sheet":"シート名","range":"B2:D3"}] の形式で記録します。同じブック内の比較には双方のセル範囲を分けて記録します。通常回答で同じブックを複数の文に使う場合は、各範囲のclaimに該当する結論の一文を転記します。',
  'researchやfindingsでも、Excelを使う項目にはevidenceと同じ応答の最上位のexcelCellsが両方必要です。各セル範囲のitemに、根拠となる一文のfindingsの項目番号を記録します。一文ならclaimの転記は不要です。同じ範囲を複数項目に使う場合も項目ごとに記録します。複数文の項目では各範囲に対応する一文をclaimにも転記します。形式例は {"kind":"findings","findings":[{"item":1,"text":"確認した値","evidence":[{"source":"S2"}]}],"excelCells":[{"item":1,"source":"S2","sheet":"実際のシート名","range":"B7:D7"}]} です。実際に確認した出典IDと範囲に置き換え、セルを特定できない項目はfindingsから省いてください。',
].join('\n');

export function workbookLocations(result: Record<string, unknown>, sources: Source[],
  files: ReadonlyMap<string, { sheets: string[] }>, ranTool: boolean, draft?: AnswerDraft,
  rejected?: Map<string, ModelOutputError>) {
  const locations: Record<string, string> = {};
  // A clarification or handoff can accompany findings for other items.
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const refs = result.kind === 'answer' ? result.cited :
    findings.flatMap(f => Array.isArray(f?.evidence) ? f.evidence.map((e: {source?: string} | null) => e?.source) : []);
  if (!Array.isArray(refs)) return locations;
  const prior = !ranTool && draft ? answerStatements(draft.text) : [];
  const reusable = draft && attributedDraftCells(draft.excelCells);
  const confirmed = new Set(prior.filter(statement => !statement.handoff).map(statement => sentenceKey(statement.text)));
  function checkedLocation(ref: string, source: Source) {
    const file = files.get(source.id);
    if (!file || !Array.isArray(result.excelCells)) throw new ModelOutputError('missing_workbook_evidence');
    const cells = result.excelCells.filter(c => c?.source === ref);
    if (!cells.length) throw new ModelOutputError('missing_workbook_evidence');
    // Without a label, a range can only carry over the single statement it
    // originally supported. Check every finding using it, not just the address.
    const uses = result.kind === 'answer' ? [result.text] : findings.filter(f =>
      Array.isArray(f?.evidence) && f.evidence.some((e: {source?: string} | null) => e?.source === ref)).map(f => f.text);
    const cellsUsed = cells.map(c => {
      if (!ranTool && !reusable?.some(cell => {
        if (cell.source !== ref || cell.sheet !== c.sheet || cell.range !== c.range) return false;
        const claim = cell.claim ?? (prior.length === 1 ? prior[0].text : undefined);
        if (!claim || !confirmed.has(sentenceKey(claim))) return false;
        if (typeof c.claim === 'string') return sentenceKey(c.claim) === sentenceKey(claim);
        return cell.claim === undefined && uses.every(text => typeof text === 'string' && sentenceKey(text) === sentenceKey(claim));
      }))
        throw new ModelOutputError('missing_workbook_evidence');
      if (!file.sheets.includes(c.sheet) || typeof c.range !== 'string' || !rangeBounds(c.range))
        throw new ModelOutputError('invalid_workbook_evidence');
      return c.sheet + ' ' + c.range;
    });
    return [...new Set(cellsUsed)].join('、');
  }
  for (const ref of new Set(refs)) {
    if (typeof ref !== 'string' || !/^S[1-9]\d*$/.test(ref)) continue;
    const source = sources[Number(ref.slice(1)) - 1];
    if (!source?.workbook) continue;
    try {
      locations[source.id] = checkedLocation(ref, source);
    } catch (error) {
      if (!rejected || !(error instanceof ModelOutputError)) throw error;
      rejected.set(ref, error);
    }
  }
  return locations;
}

// Exclude a workbook only when all of its references explicitly point
// outside the answer. Its cells must not be reused in a later research plan.
function relevantWorkbooks(result: Record<string, unknown>, sources: Source[]) {
  const { text, cited, evidence } = result;
  if (result.kind !== 'answer' || typeof text !== 'string' || !Array.isArray(cited) || !Array.isArray(evidence)) return result;
  if (!sources.some(source => source.workbook)) return result;
  const claims = new Set(answerStatements(text).map(statement => sentenceKey(statement.text.replace(/\[\[W\d+\]\]/gu, ''))));
  const keep = cited.filter(ref => {
    if (typeof ref !== 'string' || !/^S[1-9]\d*$/u.test(ref) || !sources[Number(ref.slice(1)) - 1]?.workbook) return true;
    const uses = evidence.filter(entry => entry?.source === ref);
    return !uses.length || uses.some(entry => typeof entry.claim !== 'string' ||
      !entry.claim.trim() || claims.has(sentenceKey(entry.claim)));
  });
  if (keep.length === cited.length) return result;
  const excelCells = Array.isArray(result.excelCells) ? result.excelCells.filter(cell => keep.includes(cell?.source)) : [];
  return { ...result, cited: keep, excelCells };
}

export function resolveWorkbookAnswer(raw: Record<string, unknown>, input: AnswerInput,
  files: ReadonlyMap<string, { sheets: string[] }>, ranTool: boolean) {
  const result = relevantWorkbooks(raw, input.sources);
  const draft = !input.verificationRetry || input.verificationRetry === 'research_plan' ? input.answerDraft : undefined;
  const rejected = new Map<string, ModelOutputError>();
  const locations = workbookLocations(result, input.sources, files, ranTool, draft, rejected);
  if (!rejected.size) return resolveAnswer(result, input, locations);
  // Preserve the original rows until collectFindings has checked which
  // statements share ranges. A failed book has no verified location.
  const followUp = result.kind === 'clarify' || result.kind === 'handoff';
  const coverage = input.reviewComparison && result.kind === 'coverage';
  if (result.kind !== 'answer' && Array.isArray(result.findings)) {
    const usable = result.findings.some(row => Array.isArray(row?.evidence) && row.evidence.length &&
      row.evidence.every((ref: { source?: unknown } | null) => typeof ref?.source === 'string' && !rejected.has(ref.source)));
    if (coverage || followUp || usable) {
      const excelCells = Array.isArray(result.excelCells) ? result.excelCells.filter(cell => !rejected.has(cell?.source)) : [];
      return resolveAnswer({ ...result, excelCells }, input, locations);
    }
  }
  // With no usable findings, retain the normal verification retry.
  throw rejected.values().next().value;
}
