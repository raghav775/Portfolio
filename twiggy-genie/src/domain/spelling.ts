/** Edit distance where swapping two neighbouring letters counts as one slip. */
export function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...Array.from({ length: b.length }, () => 0),
  ]);
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      let n = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        n = Math.min(n, d[i - 2]![j - 2]! + 1);
      d[i]![j] = n;
    }
  return d[a.length]![b.length]!;
}

/**
 * The menu word a misspelling most likely stands for: one slip, or two in a long word, and the same
 * first letter. Stricter than most spell checkers, because "burger" must not become "butter".
 */
export function closestWord(word: string, vocabulary: readonly string[]): string | null {
  if (word.length < 4) return null;
  const allowed = word.length >= 8 ? 2 : 1;
  let best: [string, number] | null = null;
  for (const v of vocabulary) {
    if (v.length < 3 || v[0] !== word[0] || Math.abs(v.length - word.length) > allowed) continue;
    const n = distance(word, v);
    if (n <= allowed && (!best || n < best[1])) best = [v, n];
  }
  return best?.[0] ?? null;
}
