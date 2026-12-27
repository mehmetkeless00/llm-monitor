export type DiffLine = {
  kind: "same" | "added" | "removed";
  text: string;
  /** 1-based line numbers. NULL on the side where the line does not exist. */
  before: number | null;
  after: number | null;
};

/** Cells of the comparison table. Above this the changed middle is shown as replaced. */
const MAX_CELLS = 4_000_000;

/** Longest common subsequence of lines. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const lines: DiffLine[] = [];
  const same = (i: number, j: number) => lines.push({ kind: "same", text: a[i]!, before: i + 1, after: j + 1 });
  const removed = (i: number) => lines.push({ kind: "removed", text: a[i]!, before: i + 1, after: null });
  const added = (j: number) => lines.push({ kind: "added", text: b[j]!, before: null, after: j + 1 });

  for (let i = 0; i < start; i++) same(i, i);

  const rows = endA - start;
  const columns = endB - start;
  if (rows * columns > MAX_CELLS) {
    for (let i = start; i < endA; i++) removed(i);
    for (let j = start; j < endB; j++) added(j);
  } else {
    // table[i][j]: common lines left from i and j to the end.
    const width = columns + 1;
    const table = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = columns - 1; j >= 0; j--) {
        table[i * width + j] =
          a[start + i] === b[start + j]
            ? table[(i + 1) * width + j + 1]! + 1
            : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows || j < columns) {
      if (i < rows && j < columns && a[start + i] === b[start + j]) same(start + i++, start + j++);
      else if (i < rows && (j >= columns || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) removed(start + i++);
      else added(start + j++);
    }
  }

  for (let i = endA; i < a.length; i++) same(i, endB + i - endA);
  return lines;
}
