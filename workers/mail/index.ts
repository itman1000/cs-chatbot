import { database, type DbEnv } from '../../supabase/functions/_shared/db.ts';
import { deliverMail, resend } from './deliver.ts';

interface Env extends DbEnv {
  MAIL_FROM: string; ADMIN_ORIGIN: string; RESEND_API_KEY: string;
  MAIL: { sendBatch(messages: { body: { jobId: string }; contentType: 'json' }[]): Promise<unknown> };
}
interface Message { body: { jobId: string }; ack(): void; retry(options: { delaySeconds: number }): void }

export default {
  async queue(batch: { queue: string; messages: Message[] }, env: Env) {
    const rpc = database(env);
    for (const message of batch.messages) {
      try {
        const job = message.body.jobId;
        if (batch.queue === 'cs-chat-mail-dlq') {
          await rpc('cs_mail_dead_letter', { job });
        } else {
          const origin = new URL(env.ADMIN_ORIGIN);
          if (!env.RESEND_API_KEY || !env.MAIL_FROM || origin.protocol !== 'https:' || origin.origin !== env.ADMIN_ORIGIN)
            throw new Error('invalid_mail_configuration');
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.RESEND_API_KEY));
          const scope = 'resend:' + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
          await deliverMail(job, rpc, { sender: env.MAIL_FROM, adminOrigin: origin.origin, scope }, resend(env.RESEND_API_KEY));
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(_event: unknown, env: Env) {
    const rpc = database(env);
    const jobs = await rpc<string[]>('cs_mail_due', {});
    if (jobs.length) {
      await env.MAIL.sendBatch(jobs.map(jobId => ({ body: { jobId }, contentType: 'json' })));
      await rpc('cs_mail_dispatched', { jobs });
    }
  },
};
