// Browse: large title, category chips, filter sheet, virtualized grid.
import { type AppCtx, type View } from '../ctx';
import {
  ADDED, FACETS, SORTS, activeFilterCount, analyze, facetValue, filtersFromParams,
  filtersToParams, sortItems, sortedLibrary, type Analysis,
} from '../data';
import { edgeFade, el, icon, lockScroll, plural } from '../dom';
import { VirtualGrid } from '../grid';
import type { Added, FacetKey, Filters, Item, Sort } from '../types';

/** A button with a count that is updated in place, so taps never lose focus or scroll position. */
interface Counted { node: HTMLButtonElement; count: HTMLElement }

export function browseView(ctx: AppCtx, params: URLSearchParams): View {
  const { idx } = ctx;
  const f: Filters = filtersFromParams(params);
  let ranked: Item[] | null = null;
  let corrected: string | null = null;
  let searchSeq = 0;
  let last: Analysis | null = null;

  // Skeleton --------------------------------------------------------------------------------------
  const title = el('h1');
  const count = el('p', { class: 'title-sub', 'aria-live': 'polite' });
  const clearSearch = el('button', { class: 'pill secondary sm', type: 'button', hidden: true, onclick: () => { f.q = ''; ranked = null; corrected = null; update(); } }, icon('close', 14), 'Clear search');
  const groupSeg = el('div', { class: 'seg seg-page', role: 'group', 'aria-label': 'Groups' });
  const chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Categories' });
  const activeChips = el('div', { class: 'active-chips' });
  const filterDot = el('span', { class: 'count-dot', hidden: true });
  const filterBtn = el('button', { class: 'pill secondary sm', type: 'button', 'aria-controls': 'filter-sheet', 'aria-expanded': 'false', onclick: () => toggleSheet(true) },
    icon('sliders', 16), 'Filters', filterDot);
  const sortSel = el('select', { class: 'select', id: 'sort', 'aria-label': 'Sort by' }, SORTS.map((s) => el('option', { value: s.value }, s.label)));
  sortSel.addEventListener('change', () => { f.sort = sortSel.value as Sort; update(); });

  const facetsEl = el('div', { class: 'facets' });
  const showBtn = el('button', { class: 'pill primary block', type: 'button', onclick: () => toggleSheet(false) });
  const resetBtn = el('button', { class: 'link', type: 'button', onclick: () => clearFilters() }, 'Reset');
  const closeBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close filters', onclick: () => toggleSheet(false) }, icon('close', 18));
  const sheet = el('aside', { class: 'filter-sheet glass-strong', id: 'filter-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Filters', inert: true },
    el('div', { class: 'fs-head' }, el('h2', {}, 'Filters'), resetBtn, closeBtn),
    facetsEl, el('div', { class: 'fs-foot' }, showBtn));
  const scrim = el('div', { class: 'fs-scrim', onclick: () => toggleSheet(false) });

  const gridRoot = el('div', { class: 'grid', role: 'list' });
  const empty = el('div', { class: 'empty', hidden: true });
  const grid = new VirtualGrid(gridRoot, ctx);

  const root = el('div', { class: 'view wrap browse' },
    el('header', { class: 'big-title' }, el('div', {}, title, count), clearSearch),
    groupSeg,
    chips,
    el('div', { class: 'toolbar' }, filterBtn, activeChips, el('label', { class: 'sort', for: 'sort' }, el('span', {}, 'Sort'), sortSel)),
    empty, gridRoot);
  edgeFade(groupSeg);
  edgeFade(chips);
  // The sheet lives on <body> so page transitions cannot trap it under the navigation.
  document.body.append(scrim, sheet);

  let unlock: (() => void) | null = null;
  function toggleSheet(open: boolean): void {
    if (open === !!unlock) return;
    if (open) { buildFacets(); syncFacets(); }
    document.body.classList.toggle('sheet-open', open);
    sheet.inert = !open;
    filterBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      unlock = lockScroll();
      closeBtn.focus({ preventScroll: true });
    } else {
      unlock?.();
      unlock = null;
      filterBtn.focus({ preventScroll: true });
    }
  }
  sheet.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); toggleSheet(false); } });

  // Search -------------------------------------------------------------------------------------------
  async function runSearch(): Promise<void> {
    const q = f.q.trim();
    if (!q) { ranked = null; corrected = null; update(); return; }
    const seq = ++searchSeq;
    title.textContent = heading();
    count.textContent = 'Searching…';
    const found = await ctx.search.search(q);
    if (seq !== searchSeq || !root.isConnected) return;
    ranked = found.items;
    corrected = found.corrected;
    update();
  }

  function clearFilters(): void {
    for (const d of FACETS) if (d.key !== 'cat') f.facets[d.key].clear();
    f.added = '';
    f.thumb = false;
    update();
  }

  // Rendering ------------------------------------------------------------------------------------------
  function heading(): string {
    if (f.q.trim()) return `“${f.q.trim()}”`;
    if (f.facets.cat.size === 1) return [...f.facets.cat][0];
    if (f.facets.style.size === 1 && !f.group) return `${[...f.facets.style][0]}`;
    if (f.group) return f.group;
    if (f.added === '7d') return 'New this week';
    return 'All Models';
  }

  function counted(cls: string, label: string, onclick: () => void): Counted {
    const n = el('span', { class: 'n' });
    return { node: el('button', { class: cls, type: 'button', 'aria-pressed': 'false', onclick }, label, n), count: n };
  }

  /** Show exactly `names` in `row`, reusing the buttons that are already there. */
  function fill(row: HTMLElement, pool: Map<string, Counted>, names: string[], make: (n: string) => Counted): void {
    const nodes = names.map((n) => {
      let c = pool.get(n);
      if (!c) { c = make(n); pool.set(n, c); }
      return c.node;
    });
    if (nodes.length !== row.children.length || nodes.some((n, i) => row.children[i] !== n)) row.replaceChildren(...nodes);
  }

  const groupBtns = new Map<string, Counted>();
  function renderGroups(counts: Map<string, number>): void {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const names = ['', ...idx.groups.filter((g) => counts.get(g) || f.group === g)];
    fill(groupSeg, groupBtns, names, (g) => counted('', g || 'All', () => {
      f.group = g;
      for (const c of [...f.facets.cat]) if (g && idx.categories.get(c)?.group !== g) f.facets.cat.delete(c);
      update();
    }));
    for (const g of names) {
      const b = groupBtns.get(g)!;
      b.node.setAttribute('aria-pressed', String(f.group === g));
      b.count.textContent = (g ? counts.get(g) ?? 0 : total).toLocaleString('en');
    }
  }

  const chipBtns = new Map<string, Counted>();
  function renderCategoryChips(counts: Map<string, number>): void {
    const names = (f.group ? [f.group] : idx.groups)
      .flatMap((g) => (idx.categoriesByGroup.get(g) ?? []).map((c) => c.name))
      .filter((n) => (counts.get(n) ?? 0) > 0 || f.facets.cat.has(n));
    const all = ['', ...names];
    fill(chips, chipBtns, all, (n) => counted('chip', n || 'All', () => {
      const on = f.facets.cat.has(n);
      f.facets.cat.clear();
      if (n && !on) f.facets.cat.add(n);
      update();
      chipBtns.get(n)!.node.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    }));
    for (const n of all) {
      const b = chipBtns.get(n)!;
      b.node.setAttribute('aria-pressed', String(n ? f.facets.cat.has(n) : f.facets.cat.size === 0));
      b.count.textContent = n ? (counts.get(n) ?? 0).toLocaleString('en') : '';
    }
  }

  const label = (key: FacetKey, v: string) => (key === 'channel' ? idx.channelName.get(v) ?? v : v);

  function ordered(key: FacetKey, present: string[]): string[] {
    const tax = idx.lib.taxonomy;
    if (key === 'version') return present.sort((a, b) => (a === 'Unknown' ? 1 : b === 'Unknown' ? -1 : b.localeCompare(a)));
    if (key === 'channel') return present.sort((a, b) => label(key, a).localeCompare(label(key, b), 'en', { numeric: true }));
    const order = key === 'style' ? tax.styles : tax.render_engines;
    const at = (v: string) => { const i = order.indexOf(v); return i < 0 ? 99 : i; };
    return present.sort((a, b) => at(a) - at(b));
  }

  // Filter sheet: built once when first opened, then only its counts and switches change.
  let syncers: ((counts: Analysis['counts']) => void)[] | null = null;

  function section(name: string, open: boolean, body: Node[], active: () => number): HTMLElement {
    const badge = el('span', { class: 'facet-active', hidden: true });
    syncers!.push(() => { const n = active(); badge.hidden = !n; badge.textContent = String(n); });
    return el('details', { class: 'facet', open },
      el('summary', {}, el('span', {}, name), badge, icon('chevron', 16)),
      el('div', { class: 'group-list' }, body));
  }

  function buildFacets(): void {
    if (syncers) return;
    syncers = [];
    const nodes: Node[] = [];
    for (const def of FACETS) {
      if (def.key === 'cat') continue; // categories are the chips row
      const sel = f.facets[def.key];
      const values = ordered(def.key, [...new Set([...idx.rows.map((i) => facetValue(i, def.key)), ...sel])]);
      const rows = values.map((value) => {
        const id = `f-${def.key}-${value}`.replace(/[^\w-]/g, '_');
        const box = el('input', { type: 'checkbox', role: 'switch', id });
        const n = el('span', { class: 'opt-count' });
        const node = el('label', { class: 'opt', for: id }, el('span', { class: 'opt-label' }, label(def.key, value)), n, box, el('span', { class: 'switch', 'aria-hidden': 'true' }));
        box.addEventListener('change', () => { if (box.checked) sel.add(value); else sel.delete(value); update(); });
        syncers!.push((counts) => {
          const c = counts[def.key].get(value) ?? 0;
          n.textContent = c.toLocaleString('en');
          box.checked = sel.has(value);
          node.classList.toggle('zero', !c && !box.checked);
        });
        return node;
      });
      nodes.push(section(def.label, def.key === 'style', rows, () => sel.size));
    }
    const radios = ADDED.map((a) => {
      const id = `added-${a.value || 'any'}`;
      const r = el('input', { type: 'radio', name: 'added', id });
      r.addEventListener('change', () => { f.added = a.value as Added; update(); });
      syncers!.push(() => { r.checked = f.added === a.value; });
      return el('label', { class: 'opt radio', for: id }, el('span', { class: 'opt-label' }, a.label), r, el('span', { class: 'tick', 'aria-hidden': 'true' }, icon('check', 16)));
    });
    nodes.push(section('Date added', false, radios, () => (f.added ? 1 : 0)));
    const thumb = el('input', { type: 'checkbox', role: 'switch', id: 'only-preview' });
    thumb.addEventListener('change', () => { f.thumb = thumb.checked; update(); });
    syncers.push(() => { thumb.checked = f.thumb; });
    nodes.push(el('div', { class: 'group-list solo' }, el('label', { class: 'opt', for: 'only-preview' },
      el('span', { class: 'opt-label' }, 'Only with preview image'), thumb, el('span', { class: 'switch', 'aria-hidden': 'true' }))));
    facetsEl.replaceChildren(...nodes);
  }

  function syncFacets(): void {
    if (last) syncers?.forEach((fn) => fn(last!.counts));
  }

  function renderActive(): void {
    const list: HTMLElement[] = [];
    const chip = (text: string, remove: () => void) => list.push(
      el('button', { class: 'chip active', type: 'button', 'aria-label': `Remove filter ${text}`, onclick: () => { remove(); update(); } }, text, icon('close', 13)));
    for (const def of FACETS) {
      if (def.key === 'cat') continue;
      for (const v of f.facets[def.key]) chip(label(def.key, v), () => f.facets[def.key].delete(v));
    }
    if (f.added) chip(ADDED.find((a) => a.value === f.added)!.label, () => { f.added = ''; });
    if (f.thumb) chip('With preview', () => { f.thumb = false; });
    activeChips.replaceChildren(...list);
  }

  function update(): void {
    last = analyze(idx, ranked ?? sortedLibrary(idx, f.sort), f);
    const results = ranked ? sortItems(last.results, f.sort) : last.results;
    grid.setItems(results);
    title.textContent = heading();
    const n = results.length;
    count.textContent = corrected && n ? `${plural(n, 'model')} for “${corrected}”` : plural(n, 'model');
    clearSearch.hidden = !f.q.trim();
    showBtn.textContent = `Show ${plural(n, 'model')}`;
    const active = activeFilterCount(f) - f.facets.cat.size;
    filterDot.hidden = !active;
    filterDot.textContent = String(active);
    resetBtn.hidden = !active;
    sortSel.querySelector<HTMLOptionElement>('option[value="relevance"]')!.disabled = !f.q.trim();
    sortSel.value = !f.q.trim() && f.sort === 'relevance' ? 'new' : f.sort;
    if (n === 0) {
      empty.replaceChildren(icon('search', 36), el('h2', {}, 'No models found'),
        el('p', {}, f.q ? `Nothing matches “${f.q}”${active || f.group || f.facets.cat.size ? ' with these filters' : ''}. Check the spelling or try fewer words.` : 'No models match these filters.'),
        el('div', { class: 'cta center' },
          active ? el('button', { class: 'pill primary sm', type: 'button', onclick: clearFilters }, 'Reset filters') : null,
          f.group || f.facets.cat.size ? el('button', { class: 'pill secondary sm', type: 'button', onclick: () => { f.group = ''; f.facets.cat.clear(); update(); } }, 'All categories') : null));
    }
    empty.hidden = n !== 0;
    renderGroups(last.counts.group);
    renderCategoryChips(last.counts.cat);
    syncFacets();
    renderActive();
    const qs = filtersToParams(f).toString();
    ctx.replace(`#/browse${qs ? `?${qs}` : ''}`);
  }

  if (f.q.trim()) void runSearch(); else update();
  // Bring a preselected category into view.
  const [cat] = f.facets.cat;
  if (cat) requestAnimationFrame(() => { const c = chipBtns.get(cat)?.node; if (c) chips.scrollLeft = c.offsetLeft - (chips.clientWidth - c.offsetWidth) / 2; });

  return {
    el: root,
    destroy: () => { grid.destroy(); unlock?.(); document.body.classList.remove('sheet-open'); scrim.remove(); sheet.remove(); },
  };
}
