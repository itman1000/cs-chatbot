import { originals } from '../_shared/originals.ts';
import { createApi } from './handler.ts';
import { serverAnswerDefault } from '../_shared/answer-models.ts';
import { readPublicPage } from '../_shared/public-page.ts';
import { database, HttpError } from '../_shared/db.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response>): void;
};
function required(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error('Missing setting ' + name);
  return value;
}
const url = required('SUPABASE_URL');
const service = required('SUPABASE_SERVICE_ROLE_KEY');
async function sendJob(queue: string, jobId: string) {
  const endpoint =
    'https://api.cloudflare.com/client/v4/accounts/' +
    required('CF_ACCOUNT_ID') +
    '/queues/' +
    required(queue) +
    '/messages';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + required('CF_QUEUE_TOKEN'),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ body: { jobId }, content_type: 'json' }),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok || !(await res.json()).success) throw new Error('queue_send_failed');
}
Deno.serve(
  createApi({
    serverDefault: serverAnswerDefault({
      ANSWER_MODEL: Deno.env.get('ANSWER_MODEL'), ANSWER_PROVIDER: Deno.env.get('ANSWER_PROVIDER'),
      HIGH_MODEL: Deno.env.get('HIGH_MODEL'), HIGH_PROVIDER: Deno.env.get('HIGH_PROVIDER'),
    }),
    readReferencePage: readPublicPage,
    researchKey: service,
    rpc: database({ SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: service }),
    adminRead: (token) => database({ SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: service }, token),
    adminOrigin: Deno.env.get('ADMIN_ORIGIN'),
    creators: new Set(
      (Deno.env.get('BOT_CREATOR_IDS') ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
    async verifyAdmin(token) {
      const response = await fetch(url + '/auth/v1/user', {
        headers: { apikey: service, authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new HttpError(response.status >= 500 ? 503 : 401, 'authentication_failed');
      const user = await response.json();
      if (typeof user.id !== 'string' || user.is_anonymous) throw new HttpError(401, 'unauthorized');
      return user.id;
    },
    storage: originals({ SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: service }),
    dispatch: (job) => sendJob('CF_ANSWER_QUEUE_ID', job),
    dispatchMail: (job) => sendJob('CF_MAIL_QUEUE_ID', job),
    dispatchImport: (job) => sendJob('CF_IMPORT_QUEUE_ID', job),
  }),
);
