/**
 * How alike two claims are, and whether one reads like the status of work:
 * shared by remember()'s write guard (memory.ts) and the nightly dream
 * (dream.ts), so a fact is judged the same way going in and being checked.
 */

const STOP = new Set(
  "a an the and or but of to in on at for with by from as is are was were be been being it its this that these those he she they them his her their user user's justin justin's midna i me my you your has have had do does did not no so if than then there here".split(
    " ",
  ),
);

/** The claim's words: lower case, no punctuation, no filler. */
export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

/** Shared words over all words (Jaccard): 1 is the same words. */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

/** The same words in the same order, case and punctuation aside. */
export const sameWords = (a: string, b: string) =>
  a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * How alike two claims are, 0–1: 1 word for word; else their overlap, when
 * both have at least three words (so "Likes tea" and "Likes coffee" stay apart).
 */
export function similarity(a: string, b: string, wa = words(a), wb = words(b)): number {
  if (sameWords(a, b)) return 1;
  return Math.min(wa.size, wb.size) >= 3 ? overlap(wa, wb) : 0;
}

/** Words that make a fact read like the status of work, or a date, rather than something durable. */
const STATUS =
  /\b(pending|to-?do|not yet|still (?:has|have|needs?|owes?|waiting)|waiting (?:on|for)|tomorrow|tonight|today|this (?:week|weekend|morning|afternoon|evening|month)|next (?:week|month|year|mon|tue|wed|thu|fri|sat|sun)\w*|until|deadline|due|scheduled|is going to|plans? to|will (?:be|have|start|finish|move|go)|currently|right now|at the moment|working on|in progress)\b|\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}\b/i;

export function readsLikeStatus(text: string): boolean {
  return STATUS.test(text);
}
