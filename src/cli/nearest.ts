/** The known word that the user probably meant, if any. "others" gives words that stand for a known one. */
export function nearest(typed: string, known: string[], others: Record<string, string> = {}): string | undefined {
  const word = typed.toLowerCase();
  if (Object.hasOwn(others, word)) return others[word];
  // One mistake for a short word, more for a longer one.
  const limit = Math.max(1, Math.floor(lengthOf(word) / 3));
  const distances = known.map((name) => ({ name, distance: distanceBetween(word, name) }));
  const [best] = distances.sort((a, b) => a.distance - b.distance);
  if (best && best.distance <= limit) return best.name;

  const alike = known.filter((name) => (
    (lengthOf(word) > 2 && name.startsWith(word)) || (lengthOf(name) > 2 && word.startsWith(name))
  ));
  return alike.length === 1 ? alike[0] : undefined;
}

/** Without the dashes of an option. */
const lengthOf = (word: string) => word.replace(/^--/, '').length;

/** How many letters to add, remove, replace, or swap with the next one, to go from one word to the other. */
function distanceBetween(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const isSame = a[i - 1] === b[j - 1];
      row[j] = Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + (isSame ? 0 : 1));
      const isSwapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      if (isSwapped) row[j] = Math.min(row[j]!, rows[i - 2]![j - 2]! + 1);
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}
