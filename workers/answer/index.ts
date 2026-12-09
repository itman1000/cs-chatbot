import { originals } from '../../supabase/functions/_shared/originals.ts';
import { database, type DbEnv } from '../../supabase/functions/_shared/db.ts';
import { solWebSearch } from './sol-search.ts';
import { generalSearch, researchClient } from './research-client.ts';
import { answerJob } from './answer.ts';
import { answerEngines, type ModelEnv } from './models.ts';

interface Env extends DbEnv, ModelEnv {
  ANSWERS: { sendBatch(messages: { body: { jobId: string }; contentType: 'json' }[], options?: { delaySeconds: number }): Promise<unknown> };
}
interface JobMessage {
  body: { jobId: string };
  ack(): void;
  retry(options: { delaySeconds: number }): void;
}
export default {
  async queue(batch: { queue: string; messages: JobMessage[] }, env: Env) {
    const rpc = database(env);
    for (const message of batch.messages) {
      try {
        const job = message.body.jobId;
        if (batch.queue === 'cs-chat-answers-dlq') {
          await rpc('cs_dead_letter', { job });
        } else {
          const wake = await rpc<{ ready: boolean; delaySeconds: number; answerDeadline: string } | null>('cs_answer_wakeup', { job });
          if (wake) {
            // Arm the next check BEFORE claiming: a hard stop can happen immediately after the DB commit.
            await env.ANSWERS.sendBatch([{ body: { jobId: job }, contentType: 'json' }], { delaySeconds: wake.delaySeconds });
            if (wake.ready) {
              const web = researchClient(env.SUPABASE_URL + '/functions/v1/api', fetch, env.SUPABASE_SERVICE_ROLE_KEY);
              const searchKey = env.OPENAI_API_KEY?.trim();
              const search = searchKey ? generalSearch(rpc, solWebSearch(searchKey), web.readResults) : undefined;
              await answerJob(job, rpc, answerEngines(env, originals(env)), web.crawl, search, Date.parse(wake.answerDeadline))
                .catch(() => console.warn('予約済みの再配信で回答状態を確認します。', job));
            }
          }
        }
        message.ack();
      } catch {
        message.retry({ delaySeconds: 1 });
      }
    }
  },
  async scheduled(_event: unknown, env: Env) {
    const rpc = database(env);
    const jobs = await rpc<string[]>('cs_maintenance', {});
    if (jobs.length) {
      await env.ANSWERS.sendBatch(jobs.map((jobId) => ({ body: { jobId }, contentType: 'json' })));
      await rpc('cs_mark_dispatched', { jobs });
    }
  },
};
