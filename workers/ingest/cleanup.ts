import type { Rpc } from '../../supabase/functions/_shared/db.ts';
import { originalKey, type Originals } from '../../supabase/functions/_shared/originals.ts';

export async function removeRetiredOriginals(rpc: Rpc, storage: Pick<Originals, 'remove'>) {
  const batch = crypto.randomUUID();
  const jobs = await rpc<{ bot: string; job: string }[]>('cs_claim_original_cleanup', { batch });
  if (!jobs.length) return;
  await storage.remove(jobs.map(({ bot, job }) => originalKey(bot, job)));
  await rpc('cs_finish_original_cleanup', { batch });
}
