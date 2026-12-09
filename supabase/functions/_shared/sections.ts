export interface Section {
  location: string;
  text: string;
}
export class InvalidOriginal extends Error {}

export function chunkSections(parts: Iterable<Section>): Section[] {
  const sections: Section[] = [];
  for (const { text: raw, location } of parts) {
    if (location.length > 1024) throw new InvalidOriginal('heading_too_long');
    const chars = Array.from(raw.trim());
    let start = 0;
    while (start < chars.length) {
      let end = Math.min(start + 4000, chars.length);
      if (end < chars.length) {
        const line = chars.slice(start, end).lastIndexOf('\n');
        if (line >= 2000) end = start + line + 1;
      }
      const text = chars.slice(start, end).join('').trim();
      if (text) sections.push({ location, text });
      if (sections.length > 512) throw new InvalidOriginal('too_many_sections');
      start = end;
    }
  }
  if (!sections.length) throw new InvalidOriginal('empty_text');
  return sections;
}
