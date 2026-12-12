import type { StartModelCall } from './model-calls.ts';
import { requestSignal, timeLeft } from '../../supabase/functions/_shared/deadline.ts';
import { searchTermFilter, searchUrl, type CheckedSearchUrl, type SearchHit, type SearchPage, type SearchTurn } from '../../supabase/functions/_shared/web-research.ts';
import type { Rpc } from '../../supabase/functions/_shared/db.ts';
import type { ReadPage, SearchPages } from './answer.ts';

export function researchClient(base: string, send: (req: Request) => Promise<Response>, apiKey?: string) {
  async function post(path: string, lease: string, data: object, timeout: number, deadline?: number, ownership?: AbortSignal) {
    const expires = Math.min(deadline ?? Infinity, Date.now() + timeout);
    const signal = requestSignal(timeout, expires, ownership);
    const response = await send(new Request(base + '/internal/' + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + lease, 'content-type': 'application/json',
        ...(apiKey ? { apikey: apiKey } : {}) },
      body: JSON.stringify({ ...data, deadline: expires }), signal, redirect: 'error',
    }));
    signal.throwIfAborted();
    if (!response.ok) throw new Error('research_unavailable');
    return response.json();
  }
  const crawl: ReadPage = (job, lease, site, terms, deadline, ownership) =>
    post('reference-crawl', lease, { job, site: site.id, terms }, 36000, deadline, ownership);
  async function readResults(job: string, lease: string, hits: SearchHit[], receivedAt: string, deadline?: number, ownership?: AbortSignal, readCitedBodies = false): Promise<SearchPage[]> {
    const urls = new Set<string>();
    const evidence = new Map<string, Exclude<SearchHit, string>>();
    for (const hit of hits.slice(0, 8)) {
      const url = searchUrl(typeof hit === 'string' ? hit : hit.url);
      if (!url) continue;
      urls.add(url);
      if (typeof hit !== 'string' && hit.text.trim()) evidence.set(url, hit);
    }
    if (!urls.size) return [];
    const checked: CheckedSearchUrl[] = await post('search-pages', lease,
      { job, urls: [...urls], citedUrls: [...evidence.keys()], readCitedBodies }, 12000, deadline, ownership);
    return checked.flatMap<SearchPage>(({ foundUrl, page }) => {
      const cited = evidence.get(foundUrl);
      if (page) return [{ ...page, foundUrl, evidenceKind: 'page_body' }];
      if (cited) return [{ evidenceKind: 'search_quote', receivedAt, foundUrl, url: foundUrl,
        title: cited.title || new URL(foundUrl).hostname, text: cited.text }];
      return [];
    });
  }
  return { crawl, readResults };
}

export type SearchWeb = (terms: string[], startCall: StartModelCall, deadline?: number, goal?: string, targets?: string[][], ownership?: AbortSignal) => Promise<SearchHit[]>;

export function generalSearch(rpc: Rpc, lookup: SearchWeb, read: ReturnType<typeof researchClient>['readResults']): SearchPages {
  return async (job, token, terms, startCall, deadline, goal, targets, ownership, readCitedBodies) => {
    const history = await rpc<SearchTurn[] | null>('cs_web_search_history', { job, token }, { deadline, signal: ownership });
    if (!history) return [];
    const filterTerms = searchTermFilter(history);
    const words = filterTerms(terms, targets ? 8 : 4);
    const focus = targets?.map(target => filterTerms(target)).filter(target => target.length);
    if (focus ? !focus.length : !words.length) return [];
    ownership?.throwIfAborted();
    if (deadline !== undefined) timeLeft(deadline);
    const hits = await lookup(words, startCall, deadline, goal, focus, ownership);
    return hits.length ? read(job, token, hits, new Date().toISOString(), deadline, ownership, readCitedBodies) : [];
  };
}
