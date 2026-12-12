import { fromMarkdown } from 'mdast-util-from-markdown';
import { toString } from 'mdast-util-to-string';
import { chunkSections, type Section } from './sections.ts';

export function textSections(source: string, keepEmptyHeadings = false): Section[] {
  const text = source.replace(/^\uFEFF+/u, '').replace(/\r\n?/g, '\n');
  return chunkSections(markdownSections(text, keepEmptyHeadings));
}

function* markdownSections(source: string, keepEmptyHeadings: boolean): Generator<Section> {
  const headings: string[] = [];
  let heading = '';
  let start = 0;
  let headingStart = 0;
  let depth = 0;
  function section(end: number, nextDepth: number): Section {
    let text = source.slice(start, end);
    // In free text a standalone heading may itself be the entire instruction.
    if (keepEmptyHeadings && depth > 0 && nextDepth <= depth && !text.trim())
      text = source.slice(headingStart, start);
    return heading ? { text, location: heading } : { text, location: '本文', locationEn: 'Body' };
  }
  for (const node of fromMarkdown(source).children) {
    if (node.type !== 'heading' || !node.position) continue;
    const offset = node.position.start.offset!;
    yield section(offset, node.depth);
    headingStart = offset;
    depth = node.depth;
    headings.length = depth - 1;
    headings.push(toString(node).trim());
    heading = headings.filter(Boolean).join(' › ');
    start = node.position.end.offset!;
  }
  yield section(source.length, 0);
}
