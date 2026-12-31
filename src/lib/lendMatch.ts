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
/** Names the bank SMS use for a person (People & SMS names), by the person's name words. Loaded by loadPersonAliases. */
let ALIASES = new Map<string, string[]>();
const personKey = (p: string) => nameWords(p).join(' ');
export function setPersonAliases(rows: { name: string; alias: string }[]) {
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const k = personKey(r.name);
    if (k) map.set(k, [...(map.get(k) ?? []), r.alias]);
  }
  ALIASES = map;
}

/** The person by name, or by any name their bank SMS use ("Sasi" = "SASI KUMAR", a UPI id). */
export function personIn(person: string, text: string | null | undefined): boolean {
  return nameIn(person, text) || (ALIASES.get(personKey(person)) ?? []).some((alias) => nameIn(alias, text));
}

function nameIn(person: string, text: string | null | undefined): boolean {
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

export type OpenLending = { id: string; person: string; amount: number; returned: number; lent_on: number; split_id?: string | null };

/** A friend pays a split share back within this long of the purchase (after that it is more likely for something else). */
export const SPLIT_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

/**
 * A credit is a friend paying their share of a split purchase (like a GPay split) only when it is that share: the
 * same person, the exact amount still due (±₹1, equal shares are rounded), after the purchase and within
 * SPLIT_WINDOW_MS. A part payment counts only when the bank / UPI note says "split". The same friend sending money
 * for anything else (a different amount, much later) stays income and is only offered as "Money back?".
 */
export function fitsSplitShare(l: OpenLending, credit: { amount: number; date: number; text: string }): boolean {
  const due = l.amount - l.returned;
  if (!(credit.amount > 0) || due <= 0) return false;
  if (credit.date < l.lent_on - GIVEN_SLACK_MS || credit.date > l.lent_on + SPLIT_WINDOW_MS) return false;
  if (!personIn(l.person, credit.text)) return false;
  if (Math.abs(credit.amount - due) < 1) return true;
  return /\bsplit\b/i.test(credit.text) && credit.amount <= due + 0.005;
}

/** The loose rule: the person's name, not more than is due, after it was given (any amount, any time later). */
const fitsLoosely = (l: OpenLending, credit: { amount: number; date: number; text: string }) =>
  credit.date >= l.lent_on - GIVEN_SLACK_MS && credit.amount > 0 && credit.amount <= l.amount - l.returned + 0.005 && personIn(l.person, credit.text);

/**
 * The money reminder a credit pays back, if any. A split share needs its exact share (fitsSplitShare) and is
 * preferred when it matches; any other reminder: oldest first, name matches, amount within what is due.
 * A credit bigger than what is due is left as income (it may be for something else).
 * `loose` (for "Money back?" suggestions, which you confirm): every reminder by the plain rule.
 */
export function pickLending<L extends OpenLending>(lendings: L[], credit: { amount: number; date: number; text: string }, opts: { loose?: boolean } = {}): L | undefined {
  const fits = (l: L) => (opts.loose || !l.split_id ? fitsLoosely(l, credit) : fitsSplitShare(l, credit));
  return [...lendings]
    .filter(fits)
    .sort((a, b) => Number(!a.split_id) - Number(!b.split_id) || a.lent_on - b.lent_on)
    .at(0);
}
