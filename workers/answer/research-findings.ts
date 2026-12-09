import { publicSearchTerms } from '../../supabase/functions/_shared/web-research.ts';
import type { Source } from './answer.ts';
import { handoffReason } from '../../supabase/functions/_shared/handoff-reason.ts';

export type FollowUp = { kind: 'clarify' | 'handoff'; text: string } | { kind: 'insufficient'; text?: string };
export function followUp(value: unknown): FollowUp | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  const text = 'text' in value && typeof value.text === 'string' ? value.text.trim() : '';
  if (text.length > 6000 || /\[\[[WS]\d+\]\]/u.test(text)) return;
  if (value.kind === 'insufficient') return text ? { kind: value.kind, text: handoffReason(text) } : { kind: value.kind };
  if (text && (value.kind === 'clarify' || value.kind === 'handoff'))
    return { kind: value.kind, text: value.kind === 'handoff' ? handoffReason(text) : text };
}

export interface CheckItem { item: number; label: string; compareSources?: true }
export interface ResearchItem extends CheckItem { terms: string[]; ifUnresolved?: FollowUp }
interface EvidenceSource { id: string; text: string; foundUrl?: string }
export interface Finding { text: string; cited: string[]; workbookLocations: Record<string, string> }

export function researchItems(value: unknown, questions: string[]): ResearchItem[] {
  if (!Array.isArray(value)) return [];
  const items: ResearchItem[] = [];
  for (const [index, entry] of value.entries()) {
    const label = typeof entry?.label === 'string' ? entry.label.trim().replace(/\[\[([WS]\d+)\]\]/g, '[$1]') : '';
    if (label)
      items.push({ item: index + 1, label, terms: publicSearchTerms(entry.terms, questions), ifUnresolved: followUp(entry.ifUnresolved),
        ...(entry.compareSources === true && { compareSources: true }) });
  }
  return items;
}

function normalized(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

// Only a documented excerpt (or a verified workbook location) can close an item.
// User-facing claims and search links are built from these accepted findings.
export function collectFindings(raw: unknown, items: ResearchItem[], sources: Source[], pages: EvidenceSource[], known: Map<number, Finding>) {
  if (!raw || typeof raw !== 'object' || !('findings' in raw) || !Array.isArray(raw.findings)) return;
  const locations = 'workbookLocations' in raw ? raw.workbookLocations as Record<string, string> | undefined : undefined;
  for (const row of raw.findings) {
    const item = items.find(item => item.item === row?.item);
    if (!item || typeof row?.text !== 'string' || !Array.isArray(row.evidence) || !row.evidence.length) continue;
    const cited = new Set<string>(), workbookLocations: Record<string, string> = {};
    const valid = row.evidence.every((ref: {source?: unknown; quote?: unknown} | null) => {
      if (typeof ref?.source !== 'string') return false;
      const match = /^([SW])([1-9]\d*)$/.exec(ref.source);
      if (!match) return false;
      const index = Number(match[2]) - 1;
      const source = match[1] === 'S' ? sources[index] : pages[index];
      if (!source) return false;
      if (match[1] === 'S' && sources[index].workbook) {
        const location = locations?.[source.id];
        if (typeof location !== 'string' || !location) return false;
        workbookLocations[source.id] = location;
      } else {
        const quote = typeof ref.quote === 'string' ? normalized(ref.quote) : '';
        if (!quote || !normalized(source.text).includes(quote)) return false;
      }
      cited.add(source.id);
      return true;
    });
    if (!valid) continue;
    if (item.compareSources && !(sources.some(source => cited.has(source.id)) && pages.some(page => cited.has(page.id)))) continue;
    // Some models append the ordinary answer's link marker even in a finding. Only
    // discard a redundant trailing marker for a page whose evidence passed above.
    const text = row.text.trim().replace(/(?:\s*\[\[W[1-9]\d*\]\])+$/u, (tail: string) => {
      const matches = [...tail.matchAll(/\[\[W(\d+)\]\]/gu)];
      return matches.every(m => cited.has(pages[Number(m[1]) - 1]?.id)) ? '' : tail;
    }).trim();
    if (!text || /\[\[[WS]\d+\]\]/u.test(text)) continue;
    known.set(row.item, { text, cited: [...cited], workbookLocations });
  }
}

export function findingsAnswer(items: ResearchItem[], known: Map<number, Finding>, pages: EvidenceSource[], handoff?: FollowUp, failure?: string) {
  const missing = items.filter(item => !known.has(item.item));
  const candidates = missing.map(item => item.ifUnresolved);
  let nextStep = handoff ?? candidates.find(step => step?.kind === 'handoff') ?? candidates.find(step => step?.kind === 'clarify');
  if (!nextStep && missing.length)
    nextStep = { kind: 'insufficient', text: failure ?? candidates.find(step => step?.text)?.text };
  if (!known.size) return nextStep ?? { kind: 'insufficient' };
  const cited = new Set<string>(), locations = new Map<string, Set<string>>();
  const lines: string[] = [];
  for (const item of items) {
    const finding = known.get(item.item);
    if (!finding) continue;
    let line = finding.text;
    for (const id of finding.cited) {
      cited.add(id);
      const index = pages.findIndex(page => page.id === id && page.foundUrl);
      if (index >= 0) line += '[[W' + (index + 1) + ']]';
    }
    for (const [id, location] of Object.entries(finding.workbookLocations)) {
      const used = locations.get(id) ?? new Set<string>();
      used.add(location);
      locations.set(id, used);
    }
    lines.push(line);
  }
  for (const item of missing) lines.push('「' + item.label + '」については、参照した情報で裏付けを確認できませんでした。');
  const workbookLocations = Object.fromEntries([...locations].map(([id, used]) => [id, [...used].join('、')]));
  return { kind: 'answer', text: lines.join('\n'), cited: [...cited], workbookLocations, nextStep };
}
