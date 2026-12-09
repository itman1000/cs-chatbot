import type { Rpc } from '../../supabase/functions/_shared/db.ts';

export function maintainAnswerLease(rpc: Rpc, job: string, token: string, until: string, deadline: number) {
  const controller = new AbortController();
  let stopped = false;
  let heartbeat: ReturnType<typeof setTimeout>;
  let expiry: ReturnType<typeof setTimeout>;

  function schedule(expires: number) {
    clearTimeout(expiry);
    if (stopped || controller.signal.aborted || expires >= deadline) return;
    const remaining = expires - Date.now();
    const loseLease = () => controller.abort(new Error('answer_lease_lost'));
    if (!Number.isFinite(remaining) || remaining <= 0) return loseLease();
    expiry = setTimeout(loseLease, remaining);
    heartbeat = setTimeout(async () => {
      try {
        const next = await rpc<string | null>('cs_renew_answer', { job, token }, { deadline: expires, signal: controller.signal });
        if (next === null) loseLease();
        else schedule(Date.parse(next));
      } catch {
        // A lost renewal response does not prove ownership. Retry only within the last confirmed lease.
        schedule(expires);
      }
    }, Math.max(100, Math.floor(remaining / 3)));
  }
  schedule(Date.parse(until));
  return {
    signal: controller.signal,
    stop() {
      stopped = true;
      controller.abort();
      clearTimeout(heartbeat);
      clearTimeout(expiry);
    },
  };
}
