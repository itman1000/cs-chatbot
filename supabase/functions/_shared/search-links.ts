import type { Language } from './language.ts';

export interface SearchLink {
  title: string;
  url: string;
  offsets: number[];
}

export interface StoredCitation {
  kind?: string;
  via?: string;
  title: string;
  url?: string;
  offsets?: number[];
}

export interface ChatTurnData {
  jobId: string;
  question: string;
  status: string;
  answer: string | null;
  answerLanguage?: Language;
  attemptedSteps?: string[];
  correctedSteps?: string[];
}

export type VisitorTurn = ChatTurnData & { sources: SearchLink[] };
export type StoredTurn = ChatTurnData & { sources: StoredCitation[] };

export function visitorTurn({ jobId, question, status, answer, answerLanguage, attemptedSteps, correctedSteps, sources }: StoredTurn): VisitorTurn {
  return { jobId, question, status, answer, answerLanguage, attemptedSteps, correctedSteps, sources: publicSearchLinks(answer, sources) };
}

export function linkUrl(value?: string) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Ignore invalid citation URLs. */ }
}

// Decide placement before discarding admin-only sources. A single general-search
// page cited alongside an internal source can have several distinct positions.
export function publicSearchLinks(answer: string | null, sources: StoredCitation[]): SearchLink[] {
  if (!answer) return [];
  const links = new Map<string, SearchLink>();
  let hasOtherSources = false;
  for (const source of sources) {
    const url = linkUrl(source.url);
    if (source.kind !== 'web' || source.via !== 'search' || !url) {
      hasOtherSources = true;
      continue;
    }
    const offsets = Array.isArray(source.offsets)
      ? source.offsets.filter(n => Number.isInteger(n) && n > 0 && n <= answer.length) : [];
    if (!offsets.length) offsets.push(answer.length);
    const link = links.get(url.href) ?? { title: source.title || url.hostname, url: url.href, offsets: [] };
    link.offsets.push(...offsets);
    links.set(url.href, link);
  }
  return [...links.values()].map(link => ({ ...link,
    offsets: !hasOtherSources && links.size === 1 ? [Math.max(...link.offsets)] : [...new Set(link.offsets)].sort((a, b) => a - b),
  }));
}
