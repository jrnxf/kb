// The one rule that guesses what a mistyped word was meant to be: a flag, a command, later a note id.

/** The number of single-letter edits between two words. Two letters swapped count as one edit. */
function distance(a: string, b: string): number {
  let prev: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j]!, prev[j - 2]! + 1);
    }
    prev = row;
    row = next;
  }
  return row[b.length]!;
}

/** The known words that `name` is most likely a typo of: all that are equally close, or none. */
export function closest(name: string, known: string[]): string[] {
  const ranked = known.map((k) => ({ k, d: k.startsWith(name) || name.startsWith(k) ? 1 : distance(name, k) })).sort((a, b) => a.d - b.d || a.k.localeCompare(b.k));
  const best = ranked[0];
  if (!best || best.d > Math.max(1, Math.floor(name.length / 3))) return [];
  return ranked.filter((r) => r.d === best.d).map((r) => r.k);
}
