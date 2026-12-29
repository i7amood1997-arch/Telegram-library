// Library indexes, filtering, similar models and search suggestions (pure, no DOM).
import type { Added, FacetKey, Filters, Item, Library, Sort } from './types';

export const GROUP_ORDER = ['Interior', 'Exterior', 'Scenes', 'Resources'];

export const FACETS: { key: FacetKey; label: string; param: string }[] = [
  { key: 'cat', label: 'Category', param: 'cat' },
  { key: 'style', label: 'Style', param: 'style' },
  { key: 'engine', label: 'Render engine', param: 'engine' },
  { key: 'version', label: '3ds Max version', param: 'max' },
  { key: 'channel', label: 'Channel', param: 'ch' },
];

export const ADDED: { value: Added; label: string; seconds: number }[] = [
  { value: '', label: 'Any time', seconds: 0 },
  { value: '1d', label: 'Last 24 hours', seconds: 86400 },
  { value: '7d', label: 'Last 7 days', seconds: 7 * 86400 },
  { value: '30d', label: 'Last 30 days', seconds: 30 * 86400 },
];

export const SORTS: { value: Sort; label: string }[] = [
  { value: 'relevance', label: 'Best match' },
  { value: 'new', label: 'Newest' },
  { value: 'old', label: 'Oldest' },
  { value: 'title', label: 'Name A–Z' },
  { value: 'size', label: 'Largest' },
];

export interface CategoryInfo {
  name: string;
  group: string;
  count: number;
  cover: Item | null; // newest item with a preview
}

export interface Indexed {
  lib: Library;
  items: Item[]; // newest first, every model once (reposts are in `reposts`)
  reposts: Map<string, Item[]>; // model id -> its other posts, oldest first
  rows: Item[]; // the library exactly as published; picture-matching files refer to these rows
  rowOf: Map<string, number>;
  byId: Map<string, Item>;
  channelName: Map<string, string>;
  groups: string[];
  categories: Map<string, CategoryInfo>;
  categoriesByGroup: Map<string, CategoryInfo[]>;
  styleCounts: Map<string, number>;
  tagCounts: [string, number][]; // most used first
  orders: Map<Sort, Item[]>; // whole library per sort order, filled on demand
}

const EMPTY: string[] = Object.freeze([]) as unknown as string[];

/** The payload leaves out empty fields to save memory on phones; fill them in (shared empties). */
function normalize(it: Item): void {
  it.tg ??= EMPTY;
  it.m ??= EMPTY;
  it.co ??= EMPTY;
  it.cap ??= '';
  it.mv ??= null;
  it.th ??= null;
  it.col ??= false;
  it.p ??= it.g !== 'Uncategorized';
}

export function indexLibrary(lib: Library): Indexed {
  for (const it of lib.items) normalize(it);
  const rows = lib.items;
  const rowOf = new Map(rows.map((i, n) => [i.id, n]));
  const byId = new Map(rows.map((i) => [i.id, i]));
  const reposts = new Map<string, Item[]>();
  const items: Item[] = [];
  for (const it of rows) {
    if (!it.du || !byId.has(it.du)) { items.push(it); continue; }
    const list = reposts.get(it.du);
    if (list) list.push(it); else reposts.set(it.du, [it]);
  }
  items.sort((a, b) => b.d - a.d);
  for (const list of reposts.values()) list.sort((a, b) => a.d - b.d);
  const channelName = new Map(lib.channels.map((c) => [String(c.id), c.title || `Channel ${c.id}`]));
  const categories = new Map<string, CategoryInfo>();
  const styleCounts = new Map<string, number>();
  const tags = new Map<string, number>();
  for (const it of items) {
    let c = categories.get(it.c);
    if (!c) {
      c = { name: it.c, group: it.g, count: 0, cover: null };
      categories.set(it.c, c);
    }
    c.count += 1;
    if (!c.cover && it.th) c.cover = it;
    styleCounts.set(it.s, (styleCounts.get(it.s) ?? 0) + 1);
    for (const t of it.tg) tags.set(t, (tags.get(t) ?? 0) + 1);
  }
  const groups = [...GROUP_ORDER.filter((g) => items.some((i) => i.g === g)),
    ...[...new Set(items.map((i) => i.g))].filter((g) => !GROUP_ORDER.includes(g))];
  const categoriesByGroup = new Map<string, CategoryInfo[]>();
  for (const g of groups) {
    const order = lib.taxonomy.categories[g] ?? [];
    const list = [...categories.values()].filter((c) => c.group === g);
    list.sort((a, b) => {
      const ia = order.indexOf(a.name);
      const ib = order.indexOf(b.name);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || b.count - a.count;
    });
    categoriesByGroup.set(g, list);
  }
  const tagCounts = [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4000);
  return { lib, items, reposts, rows, rowOf, byId, channelName, groups, categories, categoriesByGroup, styleCounts, tagCounts, orders: new Map() };
}

// ---------------------------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------------------------

export function emptyFilters(): Filters {
  const facets = {} as Filters['facets'];
  for (const f of FACETS) facets[f.key] = new Set();
  return { q: '', group: '', facets, added: '', thumb: false, sort: 'relevance' };
}

export function filtersFromParams(p: URLSearchParams): Filters {
  const f = emptyFilters();
  f.q = p.get('q') ?? '';
  f.group = p.get('g') ?? '';
  for (const def of FACETS) {
    f.facets[def.key] = new Set((p.get(def.param) ?? '').split('|').filter(Boolean));
  }
  const added = (p.get('added') ?? '') as Added;
  f.added = ADDED.some((a) => a.value === added) ? added : '';
  f.thumb = p.get('preview') === '1';
  const sort = (p.get('sort') ?? '') as Sort;
  f.sort = SORTS.some((s) => s.value === sort) ? sort : 'relevance';
  return f;
}

export function filtersToParams(f: Filters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.group) p.set('g', f.group);
  for (const def of FACETS) if (f.facets[def.key].size) p.set(def.param, [...f.facets[def.key]].join('|'));
  if (f.added) p.set('added', f.added);
  if (f.thumb) p.set('preview', '1');
  if (f.sort !== 'relevance') p.set('sort', f.sort);
  return p;
}

export function facetValue(item: Item, key: FacetKey): string {
  switch (key) {
    case 'cat': return item.c;
    case 'style': return item.s;
    case 'engine': return item.r;
    case 'version': return item.mv ?? 'Unknown';
    case 'channel': return String(item.ch);
  }
}

/** Every channel that has the model, counting reposts. */
export function channelsOf(idx: Indexed, item: Item): string[] {
  const more = idx.reposts.get(item.id);
  return more ? [...new Set([item, ...more].map((i) => String(i.ch)))] : [String(item.ch)];
}

type CountKey = FacetKey | 'group';

export interface Analysis {
  results: Item[];
  /** Per filter: how many models each value would show, given all the other filters. */
  counts: Record<CountKey, Map<string, number>>;
}

/**
 * Filters and counts everything in a single pass (this runs on every tap, over the whole
 * library). A model that fails exactly one filter still counts towards that filter's values.
 */
export function analyze(idx: Indexed, base: Item[], f: Filters): Analysis {
  const since = f.added ? Date.now() / 1000 - ADDED.find((a) => a.value === f.added)!.seconds : 0;
  const active = FACETS.filter((d) => f.facets[d.key].size).map((d) => d.key);
  const keys = FACETS.map((d) => d.key);
  const counts = { group: new Map() } as Analysis['counts'];
  for (const k of keys) counts[k] = new Map();
  const bump = (k: CountKey, v: string) => counts[k].set(v, (counts[k].get(v) ?? 0) + 1);
  const tally = (it: Item, k: FacetKey) => {
    if (k === 'channel' && idx.reposts.has(it.id)) for (const c of channelsOf(idx, it)) bump(k, c);
    else bump(k, facetValue(it, k));
  };
  const fits = (it: Item, k: FacetKey) => f.facets[k].has(facetValue(it, k))
    || (k === 'channel' && idx.reposts.has(it.id) && channelsOf(idx, it).some((c) => f.facets.channel.has(c)));
  const results: Item[] = [];
  for (const it of base) {
    if (it.d < since || (f.thumb && !it.th)) continue;
    let failed: CountKey | null = f.group && it.g !== f.group ? 'group' : null;
    let fails = failed ? 1 : 0;
    for (const k of active) {
      if (fits(it, k)) continue;
      failed = k;
      if (++fails > 1) break;
    }
    if (fails > 1) continue;
    if (failed) { if (failed === 'group') bump('group', it.g); else tally(it, failed); continue; }
    results.push(it);
    bump('group', it.g);
    for (const k of keys) tally(it, k);
  }
  return { results, counts };
}

function sortBy(items: Item[], sort: Exclude<Sort, 'relevance'>): Item[] {
  switch (sort) {
    case 'new': return [...items].sort((a, b) => b.d - a.d);
    case 'old': return [...items].sort((a, b) => a.d - b.d);
    case 'size': return [...items].sort((a, b) => b.sz - a.sz);
    case 'title': {
      // Plain comparison of lower-case titles: many times faster than locale-aware sorting, which
      // would freeze a phone for seconds on this many models.
      const keyed = items.map((it) => ({ it, k: it.t.toLowerCase() }));
      keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
      return keyed.map((x) => x.it);
    }
  }
}

/** Whole library in a given order; each order is sorted once and then reused. */
export function sortedLibrary(idx: Indexed, sort: Sort): Item[] {
  if (sort === 'new' || sort === 'relevance') return idx.items;
  let list = idx.orders.get(sort);
  if (!list) {
    list = sortBy(idx.items, sort);
    idx.orders.set(sort, list);
  }
  return list;
}

export function sortItems(items: Item[], sort: Sort): Item[] {
  return sort === 'relevance' ? items : sortBy(items, sort);
}

export function activeFilterCount(f: Filters): number {
  return FACETS.reduce((n, d) => n + f.facets[d.key].size, 0) + (f.added ? 1 : 0) + (f.thumb ? 1 : 0);
}

// ---------------------------------------------------------------------------------------------
// Similar models: same category, ranked by shared tags, style and engine.
// ---------------------------------------------------------------------------------------------

export function similarItems(idx: Indexed, item: Item, limit = 12): Item[] {
  const tags = new Set(item.tg);
  const mats = new Set(item.m);
  const scored: [number, Item][] = [];
  for (const other of idx.items) {
    if (other.id === item.id || other.c !== item.c) continue;
    let score = 0;
    for (const t of other.tg) if (tags.has(t)) score += 3;
    for (const m of other.m) if (mats.has(m)) score += 1;
    if (other.s === item.s && item.s !== 'Other') score += 2;
    if (other.r === item.r && item.r !== 'Unknown') score += 0.5;
    if (other.th) score += 0.5;
    scored.push([score, other]);
  }
  scored.sort((a, b) => b[0] - a[0] || b[1].d - a[1].d);
  return scored.slice(0, limit).map(([, it]) => it);
}

// ---------------------------------------------------------------------------------------------
// Search suggestions
// ---------------------------------------------------------------------------------------------

export type Suggestion =
  | { kind: 'search'; label: string; q: string }
  | { kind: 'category'; label: string; group: string; count: number }
  | { kind: 'style'; label: string; count: number }
  | { kind: 'tag'; label: string; count: number };

function rank(name: string, q: string): number {
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.split(/[\s&/-]+/).some((w) => w.startsWith(q))) return 2;
  if (n.includes(q)) return 3;
  return -1;
}

export function suggest(idx: Indexed, raw: string): Suggestion[] {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const out: Suggestion[] = [{ kind: 'search', label: raw.trim(), q: raw.trim() }];
  const cats = [...idx.categories.values()]
    .map((c) => [rank(c.name, q), c] as const)
    .filter(([r]) => r >= 0)
    .sort((a, b) => a[0] - b[0] || b[1].count - a[1].count)
    .slice(0, 4);
  for (const [, c] of cats) out.push({ kind: 'category', label: c.name, group: c.group, count: c.count });
  const styles = [...idx.styleCounts.entries()]
    .filter(([s]) => s !== 'Other' && rank(s, q) >= 0 && rank(s, q) <= 2)
    .slice(0, 2);
  for (const [s, n] of styles) out.push({ kind: 'style', label: s, count: n });
  const tags: Suggestion[] = [];
  for (const [t, n] of idx.tagCounts) {
    const r = rank(t, q);
    if (r < 0 || r > 2 || t === q) continue;
    tags.push({ kind: 'tag', label: t, count: n });
    if (tags.length >= 6) break;
  }
  out.push(...tags);
  return out;
}
