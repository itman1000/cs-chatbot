import { requestSignal, type RequestBudget } from '../../supabase/functions/_shared/deadline.ts';
import { excelFormat } from '../../supabase/functions/_shared/file-formats.ts';
import { originalKey, type Originals } from '../../supabase/functions/_shared/originals.ts';
import { workbookSheets } from '../ingest/excel.ts';
import { ModelOutputError, resolveAnswer } from './corpus.ts';
import type { AnswerInput, Source } from './answer.ts';

export interface Workbook { importId: string; size: number; sha256: string }
export interface WorkbookCell { source: string; sheet: string; range: string }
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
  'シート名や見出しから構造を確認し、必要な条件を全シート・全行から検索できます。シート間の照合、絞り込み、集計、計算はPython内で行ってください。単位、脚注、数式と保存値を確認し、空欄とゼロを区別します。根拠不足や計算できない数式は推測しません。',
  '途中のツール出力にも、表全体や先頭数行の見本を表示しないでください。表の構造はPython内で調べ、確認が必要ならシート名・見出し・単位だけを返してください。データ行は質問の条件で絞り込んでから、回答に必要な値・適用条件・計算結果と根拠セルだけを出力してください。',
  '回答のcitedに出典IDを含め、参照箇所はexcelCellsに [{"source":"S1","sheet":"シート名","range":"B2:D3"}] の形式で記録します。複数箇所は個別に記録してください。',
  'researchやfindingsでも、Excelを使う項目にはevidenceと同じ応答の最上位のexcelCellsが両方必要です。形式例は {"kind":"findings","findings":[{"item":1,"text":"確認した値","evidence":[{"source":"S2"}]}],"excelCells":[{"source":"S2","sheet":"実際のシート名","range":"B7:D7"}]} です。実際に確認した出典IDと範囲に置き換え、セルを特定できない項目はfindingsから省いてください。',
].join('\n');

function validRange(range: string) {
  const bounds = range.split(':');
  if (bounds.length > 2) return false;
  const coords: number[][] = [];
  for (const address of bounds) {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
    if (!match) return false;
    const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    if (column > 16384 || +match[2] > 1048576) return false;
    coords.push([column, +match[2]]);
  }
  return coords.length === 1 || coords[0].every((n, i) => n <= coords[1][i]);
}
export function workbookLocations(result: Record<string, unknown>, sources: Source[], files: ReadonlyMap<string, { sheets: string[] }>, ranTool: boolean, priorCells: WorkbookCell[] = []) {
  const locations: Record<string, string> = {};
  const refs = (result.kind === 'findings' || result.kind === 'research' || result.kind === 'coverage') && Array.isArray(result.findings)
    ? result.findings.flatMap(f => Array.isArray(f?.evidence) ? f.evidence.map((e: {source?: string} | null) => e?.source) : [])
    : result.kind === 'answer' ? result.cited : [];
  if (!Array.isArray(refs)) return locations;
  for (const ref of new Set(refs)) {
    const source = typeof ref === 'string' && /^S[1-9]\d*$/.test(ref) ? sources[Number(ref.slice(1)) - 1] : undefined;
    if (!source?.workbook) continue;
    const file = files.get(source.id);
    if (!file || !Array.isArray(result.excelCells)) throw new ModelOutputError('missing_workbook_evidence');
    const cells = result.excelCells.filter(c => c?.source === ref);
    if (!cells.length) throw new ModelOutputError('missing_workbook_evidence');
    const cellsUsed = cells.map(c => {
      if (!ranTool && !priorCells.some(prior => prior.source === ref && prior.sheet === c.sheet && prior.range === c.range))
        throw new ModelOutputError('missing_workbook_evidence');
      if (!file.sheets.includes(c.sheet) || typeof c.range !== 'string' || !validRange(c.range))
        throw new ModelOutputError('invalid_workbook_evidence');
      return c.sheet + ' ' + c.range;
    });
    locations[source.id] = [...new Set(cellsUsed)].join('、');
  }
  return locations;
}

export function resolveWorkbookAnswer(result: Record<string, unknown>, input: AnswerInput,
  files: ReadonlyMap<string, { sheets: string[] }>, ranTool: boolean) {
  const priorCells = !input.verificationRetry || input.verificationRetry === 'research_plan' ? input.answerDraft?.excelCells : [];
  let locations: Record<string, string>;
  try {
    locations = workbookLocations(result, input.sources, files, ranTool, priorCells);
  } catch (error) {
    // The list of unanswered requests can still guide research without adopting an unverified repair.
    if (!input.reviewComparison || result.kind !== 'coverage' || !(error instanceof ModelOutputError)) throw error;
    return resolveAnswer({ ...result, findings: [] }, input);
  }
  return resolveAnswer(result, input, locations);
}
