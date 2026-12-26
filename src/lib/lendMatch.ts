/**
 * Money that comes back for a money reminder: a credit is that person paying back when every word
 * of the person's name is in the credit (payer name or the bank SMS), it is not more than what is
 * still due, and it came after the money was given. Pure: no React Native imports (Node tests use it).
 */

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'sri', 'smt', 'thiru']);

/** "Mr. SASI KUMAR-romansasi001-1@okicici" → ["sasi", "kumar", "romansasi001", "okicici"] */
export function nameWords(s: string | null | undefined): string[] {
  return (s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w.length >= 2 && !TITLES.has(w));
}

/**
 * Every word of the name is a word of the text ("Sasi Kumar" in "from SASI KUMAR-…@okicici", not "Sasi" in "Sasikala"),
 * or the same name written with / without the space ("Sasikumar" ↔ "SASI KUMAR", "Sasi Kumar" ↔ "SASIKUMAR").
 */
export function personIn(person: string, text: string | null | undefined): boolean {
  const want = nameWords(person);
  if (!want.length) return false;
  const words = nameWords(text);
  const have = new Set(words);
  if (want.every((w) => have.has(w))) return true;
  const joined = want.join('');
  if (joined.length < 5) return false;
  // up to 3 words next to each other in the text that join into the whole name
  for (let i = 0; i < words.length; i++) {
    let s = '';
    for (let j = i; j < Math.min(words.length, i + 3) && s.length < joined.length; j++) {
      s += words[j];
      if (s === joined) return true;
    }
  }
  return false;
}

/** A day of slack: "Given on" may be just a date (midnight) while the money went later that day. */
const GIVEN_SLACK_MS = 24 * 60 * 60 * 1000;

export type OpenLending = { id: string; person: string; amount: number; returned: number; lent_on: number };

/**
 * The money reminder a credit pays back, if any: oldest first, name matches, amount within what is due.
 * A credit bigger than what is due is left as income (it may be for something else).
 */
export function pickLending<L extends OpenLending>(lendings: L[], credit: { amount: number; date: number; text: string }): L | undefined {
  return [...lendings]
    .sort((a, b) => a.lent_on - b.lent_on)
    .find((l) => credit.date >= l.lent_on - GIVEN_SLACK_MS && credit.amount > 0 && credit.amount <= l.amount - l.returned + 0.005 && personIn(l.person, credit.text));
}
