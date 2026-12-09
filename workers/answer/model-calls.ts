import type { Rpc } from '../../supabase/functions/_shared/db.ts';
import { timeLeft, type RequestBudget } from '../../supabase/functions/_shared/deadline.ts';

type Provider = 'openai' | 'anthropic' | 'google';
export type GenerationPurpose = 'answer' | 'research_plan' | 'evidence_check';
type Purpose = GenerationPurpose | 'web_search';
type Outcome = 'succeeded' | 'failed' | 'unknown';
interface Usage {
  input?: number; output?: number; cached?: number; cacheWrite?: number; webSearchCalls?: number;
  inputPartial?: boolean; outputPartial?: boolean;
}
interface CallResult { outcome: Outcome; status: number | null; usage: Usage }
type Finish = (report: CallResult) => void;
export type StartModelCall = (provider: Provider, model: string) => Promise<Finish> | Finish | void;
export class ModelCallStartError extends Error {}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// The cache is part of OpenAI/Google prompt counts. Anthropic reports the
// uncached, cache-read and cache-write inputs as separate, additive counters.
function knownTokens(parts: (number | undefined)[]) {
  const reported = parts.filter((n): n is number => n !== undefined);
  return reported.length ? reported.reduce((a, b) => a + b) : undefined;
}
function reportedUsage(provider: Provider, data: any): Usage {
  const u = provider === 'google' ? data?.usageMetadata : data?.usage;
  if (!u) return {};
  if (provider === 'openai') return {
    input: count(u.input_tokens), output: count(u.output_tokens),
    cached: count(u.input_tokens_details?.cached_tokens), cacheWrite: count(u.input_tokens_details?.cache_write_tokens),
  };
  if (provider === 'anthropic') {
    const cached = count(u.cache_read_input_tokens), cacheWrite = count(u.cache_creation_input_tokens);
    const inputs = [count(u.input_tokens), cached, cacheWrite];
    return { input: knownTokens(inputs), inputPartial: inputs.includes(undefined), output: count(u.output_tokens), cached, cacheWrite };
  }
  const inputs = [count(u.promptTokenCount), count(u.toolUsePromptTokenCount)];
  const outputs = [count(u.candidatesTokenCount), count(u.thoughtsTokenCount)];
  return { input: knownTokens(inputs), inputPartial: inputs.includes(undefined),
    output: knownTokens(outputs), outputPartial: outputs.includes(undefined), cached: count(u.cachedContentTokenCount) };
}

export async function requestModel<T>(start: StartModelCall, provider: Provider, model: string, url: string,
  init: RequestInit, decode: (response: Response, data: any, report: CallResult) => T): Promise<T> {
  init.signal?.throwIfAborted();
  const finish = await start(provider, model);
  const report: CallResult = { outcome: 'unknown', status: null, usage: {} };
  try {
    init.signal?.throwIfAborted();
    const response = await fetch(url, init);
    report.status = response.status;
    if (!response.ok) report.outcome = 'failed';
    const data = await response.json().catch(error => {
      init.signal?.throwIfAborted();
      if (response.ok) throw error;
      return {};
    });
    report.usage = reportedUsage(provider, data);
    report.outcome = response.ok ? 'succeeded' : 'failed';
    try {
      return decode(response, data, report);
    } catch (error) {
      report.outcome = 'failed';
      throw error;
    }
  } finally {
    finish?.(report);
  }
}

// Retry only the idempotent bookkeeping RPC if its acknowledgement was lost.
async function writeRecord<T>(rpc: Rpc, name: string, args: Record<string, unknown>, budget: RequestBudget) {
  try {
    return await rpc<T>(name, args, budget);
  } catch {
    budget.signal?.throwIfAborted();
    if (budget.deadline !== undefined) timeLeft(budget.deadline);
    return rpc<T>(name, args, budget);
  }
}

export function trackModelCalls(rpc: Rpc, job: string, token: string, budget: { deadline: number; signal: AbortSignal }) {
  let sequence = 0;
  const models = new Set<string>();
  const writes: Promise<void>[] = [];
  function start(purpose: Purpose): StartModelCall {
    return async (provider, model) => {
      const id = crypto.randomUUID();
      const args = { job, token, call_id: id, seq: ++sequence, call_purpose: purpose, call_provider: provider, call_model: model };
      const accepted = await writeRecord<boolean>(rpc, 'cs_start_model_call', args, budget).catch(() => false);
      budget.signal.throwIfAborted();
      timeLeft(budget.deadline);
      if (!accepted) throw new ModelCallStartError('model_call_not_recorded');
      models.add(model);
      return ({ outcome, status, usage }) => {
        const result = { job, call_id: id, result: outcome, http_code: status, metrics: usage };
        // Finishing telemetry cannot trigger a second model call or hold up the answer.
        writes.push(writeRecord<void>(rpc, 'cs_finish_model_call', result, { signal: AbortSignal.timeout(2000) })
          .catch(() => { console.warn('モデル利用記録の結果を確定できませんでした。', job, id); }));
      };
    };
  }
  return { start, models, flush: () => Promise.all(writes) };
}
