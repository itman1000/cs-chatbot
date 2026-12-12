// Mask periods that belong to abbreviations without shifting text offsets.
export function maskAbbreviationPeriods(text: string) {
  const mask = (value: string) => value.replace(/\./g, 'x');
  return text
    .replace(/\b[AaPp]\.[Mm]\.(?=[ \t]+[a-z])/gu, mask)
    // A place name can qualify the clock directly, as in "p.m. London time on Tuesday".
    .replace(/\b[AaPp]\.[Mm]\.(?=[ \t]+\(?(?!(?:The|This|That|Our|Your|My|His|Her|Their|Its)[ \t])(?:\p{Lu}[\p{L}\p{M}'’-]*[ \t]+){1,3}[Tt]ime\b(?:[ \t]*(?:[),.!?;]|$)|[ \t]+(?:on|at|for|during)\b))/gu, mask)
    // A full zone name or a parenthesized offset still qualifies the time.
    .replace(/\b[AaPp]\.[Mm]\.(?=[ \t]+\(?(?:UTC|GMT|[ABCEIJMNPW]ST|[ECMP]DT|A[ECW][SD]T|(?:[A-Z][a-z]+[ \t]+){1,3}(?:Standard|Daylight|Summer) Time|Coordinated Universal Time|Greenwich Mean Time)\b)/gu, mask)
    .replace(/\b[ap]\.m\.(?=[ \t]+(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b(?:[ \t]*(?:[,.!?;]|$)|[ \t]+(?:through|to|and|or|until)\b))/giu, mask)
    .replace(/\b(?:mr|mrs|ms|dr|e\.g|i\.e)\.(?=[ \t]+\p{L})|\b(?:no|fig)\.(?=[ \t]+\d)/giu, mask);
}
