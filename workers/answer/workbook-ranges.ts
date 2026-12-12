export function rangeBounds(range: string) {
  const bounds = range.split(':');
  if (bounds.length > 2) return;
  const coords: number[][] = [];
  for (const address of bounds) {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
    if (!match) return;
    const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    if (column > 16384 || +match[2] > 1048576) return;
    coords.push([column, +match[2]]);
  }
  const [start, end = start] = coords;
  if (start[0] <= end[0] && start[1] <= end[1]) return { start, end: [...end] };
}

// Two rectangles are disjoint if their row or column intervals do not
// intersect. Keep the common intersection to check all pairs in one pass.
export function hasDisjointRanges(cells: { sheet: string; range: string }[]) {
  let common: ReturnType<typeof rangeBounds>;
  for (const cell of cells) {
    const bounds = rangeBounds(cell.range);
    if (!bounds) return false;
    if (cell.sheet !== cells[0].sheet) return true;
    if (!common) {
      common = bounds;
      continue;
    }
    for (const axis of [0, 1]) {
      common.start[axis] = Math.max(common.start[axis], bounds.start[axis]);
      common.end[axis] = Math.min(common.end[axis], bounds.end[axis]);
      if (common.start[axis] > common.end[axis]) return true;
    }
  }
  return false;
}
