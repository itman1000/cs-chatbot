// The DB supplies the same absolute deadline on every delivery of a question.
export function timeLeft(deadline: number) {
  const remaining = deadline - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0)
    throw new DOMException('answer_timeout', 'TimeoutError');
  return remaining;
}

export interface RequestBudget { deadline?: number; signal?: AbortSignal }

export function requestSignal(maxMs: number, deadline?: number, parent?: AbortSignal) {
  parent?.throwIfAborted();
  const timeout = AbortSignal.timeout(deadline === undefined ? maxMs : Math.min(maxMs, timeLeft(deadline)));
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

export function isTimeout(error: unknown) {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}
