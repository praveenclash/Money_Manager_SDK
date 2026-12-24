/**
 * Suggestions for the merchant / payer field: names used before, most used first.
 * Typing narrows the list: names that start with the text come first, then a word
 * inside the name that starts with it ("insta" → "Swiggy Instamart"), then any match.
 */

type Named = { name: string; uses: number; last_date: number };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

export function rankPayees<P extends Named>(list: P[], query: string, limit = 6): P[] {
  const q = norm(query);
  const byUse = (a: P, b: P) => b.uses - a.uses || b.last_date - a.last_date;
  if (!q) return [...list].sort(byUse).slice(0, limit);
  const scored: { p: P; score: number }[] = [];
  for (const p of list) {
    const n = norm(p.name);
    const score = n.startsWith(q) ? 0 : n.split(/[\s\-_.&/]+/).some((w) => w.startsWith(q)) ? 1 : n.includes(q) ? 2 : -1;
    if (score >= 0) scored.push({ p, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || byUse(a.p, b.p))
    .slice(0, limit)
    .map((x) => x.p);
}

/** True when the text is exactly one of the names (no need to suggest it again). */
export const isExactPayee = (list: Named[], text: string) => {
  const q = norm(text);
  return !!q && list.some((p) => norm(p.name) === q);
};
