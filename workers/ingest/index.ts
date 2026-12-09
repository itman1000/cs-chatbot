import { database, type DbEnv } from '../../supabase/functions/_shared/db.ts';
import { originals } from '../../supabase/functions/_shared/originals.ts';
import { pdfOcr } from './pdf-ocr.ts';
import { imageOcr } from './image.ts';
import { ingest } from './ingest.ts';
import { removeRetiredOriginals } from './cleanup.ts';

interface Env extends DbEnv {
  PDF_OCR_MODEL?: string;
  IMAGE_OCR_MODEL?: string;
  OPENAI_API_KEY?: string;
  IMPORTS: { sendBatch(messages: { body: { jobId: string }; contentType: 'json' }[]): Promise<unknown> };
}
interface Message {
  body: { jobId: string };
  ack(): void;
  retry(options: { delaySeconds: number }): void;
}
export default {
  async queue(batch: { queue: string; messages: Message[] }, env: Env) {
    const rpc = database(env);
    for (const msg of batch.messages) {
      try {
        if (batch.queue === 'cs-chat-imports-dlq') await rpc('cs_dead_import', { job: msg.body.jobId });
        else
          await ingest(msg.body.jobId, rpc, originals(env), { pdf: pdfOcr(env), image: imageOcr(env) });
        msg.ack();
      } catch {
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(_event: unknown, env: Env) {
    const rpc = database(env);
    try {
      const jobs = await rpc<string[]>('cs_imports_due', {});
      if (jobs.length) {
        await env.IMPORTS.sendBatch(jobs.map((jobId) => ({ body: { jobId }, contentType: 'json' })));
        await rpc('cs_imports_sent', { jobs });
      }
    } finally {
      await removeRetiredOriginals(rpc, originals(env));
    }
  },
};
