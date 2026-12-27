export interface DiffLine { text: string; changed: boolean }

export function compareLines(left: string, right: string): { left: DiffLine[]; right: DiffLine[] } | undefined {
  const a = left.split('\n'), b = right.split('\n');
  // Bound the quadratic algorithm; very large texts retain the ordinary preview.
  if ((a.length + 1) * (b.length + 1) > 1_000_000) return undefined;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * width + j] = a[i] === b[j] ? 1 + table[(i + 1) * width + j + 1] : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const first = a.map(text => ({ text, changed: true })), second = b.map(text => ({ text, changed: true }));
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { first[i++].changed = false; second[j++].changed = false; }
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else j++;
  }
  return { left: first, right: second };
}
