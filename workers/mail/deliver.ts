import type { Rpc } from '../../supabase/functions/_shared/db.ts';

type Result = { state: 'sent'; id: string } | { state: 'failed' | 'checking'; reason: string };
export type SendMail = (job: string, payload: string, signal: AbortSignal, firstSend: boolean) => Promise<Result>;
export interface MailConfig { sender: string; adminOrigin: string; scope: string }
interface Claim { token: string; payload: string; firstSend: boolean; remainingMs: number }

export async function deliverMail(job: string, rpc: Rpc, config: MailConfig, send: SendMail) {
  const before = performance.now();
  const claim = await rpc<Claim | null>('cs_claim_mail', {
    job, sender: config.sender, admin_origin: config.adminOrigin, scope: config.scope,
  });
  if (!claim) return;
  const remaining = Math.floor(claim.remainingMs - (performance.now() - before));
  if (remaining <= 0) return;
  let result: Result;
  try {
    result = await send(job, claim.payload, AbortSignal.timeout(Math.min(10000, remaining)), claim.firstSend);
  } catch {
    result = { state: 'checking', reason: 'response_unknown' };
  }
  // A later rejection cannot prove that an earlier, unanswered request was rejected.
  if (!claim.firstSend && result.state === 'failed') result = { state: 'checking', reason: 'response_unknown' };
  await rpc('cs_finish_mail', {
    job, token: claim.token, outcome: result.state,
    reference_id: result.state === 'sent' ? result.id : null,
    reason_code: result.state === 'sent' ? null : result.reason,
  });
}

export function resend(key: string, request = fetch): SendMail {
  return async (job, payload, signal) => {
    const response = await request('https://api.resend.com/emails', {
      method: 'POST', body: payload, signal, redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'idempotency-key': job },
    });
    const data = await response.json();
    if (response.ok && typeof data?.id === 'string' && data.id) return { state: 'sent', id: data.id };
    if ([400, 401, 403, 422].includes(response.status) && typeof data?.name === 'string') {
      return { state: 'failed', reason: 'provider_rejected' };
    }
    return { state: 'checking', reason: 'response_unknown' };
  };
}
