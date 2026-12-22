/// <reference lib="webworker" />
// Search over the whole library, off the main thread.
//
// There is no inverted index: every model is three short normalized strings and a query is a
// linear scan with String.indexOf. That is ready in a moment, needs a fraction of the memory of
// an index (it has to fit on a phone) and still answers in tens of milliseconds.

/** One model: [title, tags + category + style + engine, file names + post text]. */
export type Doc = [string, string, string];
export type SearchRequest =
  | { type: 'docs'; docs: Doc[]; last: boolean }
  | { type: 'search'; id: number; q: string };
export interface SearchReply { id: number; hits: Int32Array; corrected: string | null }

const titles: string[] = [];
const keys: string[] = [];
const rest: string[] = [];
let vocabulary: Map<string, number> | null = null;

/** Lower-case words separated by single spaces, with a leading space so " so" finds word starts. */
const normalize = (s: string): string => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`;

function termsOf(q: string): string[] {
  return [...new Set(normalize(q).trim().split(' ').filter(Boolean))]
    // "sofas" should also find "sofa".
    .map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}

function scan(terms: string[], every: boolean): Int32Array {
  const wanted = terms.map((t) => ` ${t}`);
  const found: number[] = [];
  const scores: number[] = [];
  for (let i = 0; i < titles.length; i++) {
    let score = 0;
    let matched = 0;
    for (const w of wanted) {
      const at = titles[i].indexOf(w);
      if (at >= 0) {
        const next = titles[i].charCodeAt(at + w.length);
        score += next === 32 || Number.isNaN(next) ? 6 : 4; // a whole word beats a prefix
      } else if (keys[i].includes(w)) score += 2.5;
      else if (rest[i].includes(w)) score += 1;
      else if (every) break;
      else continue;
      matched++;
    }
    if (every ? matched === wanted.length : matched > 0) {
      found.push(i);
      scores.push(score + (every ? 0 : matched * 10));
    }
  }
  // Best score first; models arrive newest first, so ties stay newest first.
  const order = found.map((_, k) => k).sort((a, b) => scores[b] - scores[a] || found[a] - found[b]);
  return Int32Array.from(order, (k) => found[k]);
}

/** Edit distance with adjacent swaps; stops early once it exceeds `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2] + 1);
      row.push(d);
      if (d < best) best = d;
    }
    if (best > max) return max + 1;
    before = prev;
    prev = row;
  }
  return prev[b.length];
}

/** The closest common word in titles, tags and categories, for misspelled terms. */
function correct(term: string): string {
  if (term.length < 3 || /\d/.test(term)) return term;
  if (!vocabulary) {
    vocabulary = new Map();
    for (const list of [titles, keys]) {
      for (const line of list) {
        for (const w of line.split(' ')) if (w.length > 2) vocabulary.set(w, (vocabulary.get(w) ?? 0) + 1);
      }
    }
  }
  for (const w of vocabulary.keys()) if (w.startsWith(term)) return term; // a real word already
  const max = term.length > 5 ? 2 : 1;
  let best = term;
  let bestRank = Infinity;
  for (const [w, n] of vocabulary) {
    const d = distance(term, w, max);
    if (d > max) continue;
    const rank = d * 10 + (w[0] === term[0] ? 0 : 5) - Math.log10(n);
    if (rank < bestRank) { bestRank = rank; best = w; }
  }
  return best;
}

self.onmessage = (ev: MessageEvent<SearchRequest>) => {
  const msg = ev.data;
  if (msg.type === 'docs') {
    for (const [t, k, r] of msg.docs) {
      titles.push(normalize(t));
      keys.push(normalize(k));
      rest.push(normalize(r));
    }
    if (msg.last) self.postMessage({ ready: true });
    return;
  }
  const terms = termsOf(msg.q);
  let hits: Int32Array = terms.length ? scan(terms, true) : new Int32Array();
  let corrected: string | null = null;
  if (!hits.length && terms.length) {
    const fixed = terms.map(correct);
    if (fixed.some((t, i) => t !== terms[i])) {
      hits = scan(fixed, true);
      if (hits.length) corrected = fixed.join(' ');
    }
    if (!hits.length && terms.length > 1) hits = scan(terms, false);
  }
  const reply: SearchReply = { id: msg.id, hits, corrected };
  self.postMessage(reply, { transfer: [hits.buffer as ArrayBuffer] });
};
