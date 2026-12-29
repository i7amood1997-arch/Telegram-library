// Detail sheet, image lightbox, collection picker, share dialog and toasts.
import { card, favButton, preview } from './cards';
import { browseHref, type AppCtx } from './ctx';
import { similarItems } from './data';
import { edgeFade, el, formatDate, formatSize, icon, lockScroll, relativeTime } from './dom';
import type { Item, OwnerInfo } from './types';

/** A <dialog> that animates out before closing (Escape, backdrop and buttons all use it). */
function animatedDialog(cls: string, label: string) {
  const d = el('dialog', { class: cls, 'aria-label': label });
  let unlock: (() => void) | null = null;
  let timer = 0;
  const show = () => {
    window.clearTimeout(timer);
    d.classList.remove('closing');
    if (d.open) return;
    unlock = lockScroll();
    d.showModal();
  };
  const close = () => {
    if (!d.open || d.classList.contains('closing')) return;
    d.classList.add('closing');
    timer = window.setTimeout(() => d.close(), 220);
  };
  d.addEventListener('close', () => {
    window.clearTimeout(timer);
    d.classList.remove('closing');
    unlock?.();
    unlock = null;
  });
  d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  d.addEventListener('click', (e) => { if (e.target === d) close(); });
  document.body.append(d);
  return { d, show, close };
}

// ---------------------------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------------------------

export function createToaster(): (msg: string) => void {
  // A popover sits in the top layer, so messages show above an open dialog too.
  const box = el('div', { class: 'toast glass', role: 'status', 'aria-live': 'polite', popover: 'manual' });
  const inTopLayer = typeof box.showPopover === 'function';
  document.body.append(box);
  let t = 0;
  return (msg: string) => {
    box.textContent = msg;
    window.clearTimeout(t);
    if (inTopLayer) {
      if (box.matches(':popover-open')) box.hidePopover();
      box.showPopover();
      void box.offsetWidth;
    }
    box.classList.add('on');
    t = window.setTimeout(() => {
      box.classList.remove('on');
      if (inTopLayer) t = window.setTimeout(() => box.hidePopover(), 300);
    }, 2400);
  };
}

// ---------------------------------------------------------------------------------------------
// Lightbox
// ---------------------------------------------------------------------------------------------

export function createLightbox(): (src: string, alt: string) => void {
  const { d, show, close } = animatedDialog('lightbox', 'Preview image');
  return (src, alt) => {
    const img = el('img', { src, alt });
    img.addEventListener('click', close);
    d.replaceChildren(img, el('button', { class: 'icon-btn lb-close glass', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close', 20)));
    show();
  };
}

// ---------------------------------------------------------------------------------------------
// Collection picker
// ---------------------------------------------------------------------------------------------

export function createCollectionPicker(ctx: () => AppCtx): (item: Item) => void {
  const { d, show, close } = animatedDialog('panel-dialog', 'Add to collection');
  return (item) => {
    const c = ctx();
    const render = () => {
      const input = el('input', { type: 'text', id: 'picker-new', class: 'text-input', placeholder: 'New collection name', maxlength: '60', 'aria-label': 'New collection name' });
      const form = el('form', { class: 'new-col' }, input, el('button', { class: 'pill primary sm', type: 'submit' }, 'Create'));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!input.value.trim()) { input.focus(); return; }
        const col = c.saved.createCollection(input.value);
        c.saved.toggleInCollection(col.id, item.id);
        c.toast(`Added to “${col.name}”`);
        render();
      });
      const rows = c.saved.collections.map((col) => {
        const id = `pick-${col.id}`;
        const box = el('input', { type: 'checkbox', id, checked: col.items.includes(item.id) });
        box.addEventListener('change', () => {
          const on = c.saved.toggleInCollection(col.id, item.id);
          c.toast(on ? `Added to “${col.name}”` : `Removed from “${col.name}”`);
        });
        return el('label', { class: 'opt', for: id }, el('span', { class: 'opt-label' }, col.name),
          el('span', { class: 'opt-count' }, String(col.items.length)), box, el('span', { class: 'tick', 'aria-hidden': 'true' }, icon('check', 16)));
      });
      d.replaceChildren(el('div', { class: 'pd-inner' },
        el('div', { class: 'pd-head' }, el('h2', {}, 'Add to Collection'),
          el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close', 18))),
        el('p', { class: 'muted' }, item.t),
        rows.length ? el('div', { class: 'group-list picker' }, rows) : el('p', { class: 'muted small' }, 'No collections yet. Create one for a project.'),
        form));
    };
    render();
    show();
  };
}

function fadeShelf(node: HTMLElement): HTMLElement {
  edgeFade(node);
  return node;
}

// ---------------------------------------------------------------------------------------------
// Detail sheet
// ---------------------------------------------------------------------------------------------

export function createDetail(ctx: () => AppCtx, lightbox: (src: string, alt: string) => void) {
  const { d, show, close } = animatedDialog('sheet', 'Model details');
  let onClose: (() => void) | null = null;
  let unsub: (() => void) | null = null;
  let opened = 0;
  d.addEventListener('close', () => { opened++; unsub?.(); unsub = null; onClose?.(); });

  // Swipe down from the top of the sheet to dismiss it on touch screens. The gesture is decided
  // on the first movement, so sideways swipes scroll the similar models instead.
  let start: { x: number; y: number; t: number } | null = null;
  let dragging = false;
  let dy = 0;
  const settle = () => { d.style.transition = ''; d.style.translate = ''; };
  d.addEventListener('touchstart', (e) => {
    dragging = false;
    dy = 0;
    start = e.touches.length === 1 && d.scrollTop <= 0
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: e.timeStamp } : null;
  }, { passive: true });
  d.addEventListener('touchmove', (e) => {
    if (!start) return;
    const x = e.touches[0].clientX - start.x;
    const y = e.touches[0].clientY - start.y;
    if (!dragging) {
      if (Math.abs(x) < 6 && Math.abs(y) < 6) return;
      if (y <= Math.abs(x)) { start = null; return; }
      dragging = true;
      d.style.transition = 'none';
    }
    e.preventDefault(); // this is a drag now, not a scroll
    dy = Math.max(0, y);
    d.style.translate = `0 ${dy}px`;
  }, { passive: false });
  const release = (e: TouchEvent) => {
    if (!start || !dragging) return;
    const speed = dy / Math.max(1, e.timeStamp - start.t);
    start = null;
    dragging = false;
    if (e.type === 'touchend' && (dy > 120 || (speed > 0.5 && dy > 24))) {
      // Leave from where the finger let go.
      d.style.transition = 'translate .22s cubic-bezier(.3, .7, .4, 1)';
      d.style.translate = '0 100%';
      close();
    } else settle();
  };
  d.addEventListener('touchend', release);
  d.addEventListener('touchcancel', release);
  d.addEventListener('close', settle);

  function row(labelText: string, value: Node | string | null): HTMLElement | null {
    if (value === null || value === '') return null;
    return el('div', { class: 'row' }, el('span', {}, labelText), el('span', {}, value));
  }

  function open(item: Item, closed: () => void): void {
    const c = ctx();
    onClose = closed;
    const go = (href: string) => { onClose = null; d.close(); c.go(href); };
    const link = (text: string, href: string) => el('a', { href, onclick: (e: Event) => { e.preventDefault(); go(href); } }, text);

    let media: HTMLElement;
    if (item.th) {
      const src = c.thumbUrl(item.th);
      media = el('button', { class: 'd-img', type: 'button', 'aria-label': 'View full screen', onclick: () => lightbox(src, item.t) },
        preview(item, c, 'pv d-pv'), el('span', { class: 'zoomhint frost' }, icon('expand', 14), 'Full screen'));
    } else {
      media = el('div', { class: 'd-img' }, preview(item, c, 'pv d-pv'));
    }

    const fav = favButton(item, c, 'round');
    const colLabel = el('span');
    const syncCols = () => {
      const names = c.saved.collectionsWith(item.id).map((x) => x.name);
      colLabel.textContent = names.length ? `In ${names.join(', ')}` : 'Add to Collection…';
    };
    syncCols();
    unsub?.();
    unsub = c.saved.subscribe(syncCols);
    const lead = (item.du && c.idx.byId.get(item.du)) || item;
    const others = [lead, ...(c.idx.reposts.get(lead.id) ?? [])].filter((x) => x.id !== item.id);
    const simCtx = { ...c, open: (it: Item) => { onClose = null; open(it, closed); history.replaceState(history.state, '', `${location.pathname}${location.search}#/m/${encodeURIComponent(it.id)}`); } };

    const facts = [
      item.r !== 'Unknown' ? item.r : null,
      item.mv ? `3ds Max ${item.mv}` : null,
      formatSize(item.sz),
      item.f.length > 1 ? `${item.f.length} parts` : null,
      item.col ? 'Pack' : null,
    ].filter(Boolean) as string[];

    // Models that look alike; by category and tags until this model has been fingerprinted.
    const similarSec = el('section', { class: 'd-similar' });
    const mine = ++opened;
    void c.vision.similar(item).then((looks) => {
      if (mine !== opened) return;
      const list = looks.length ? looks : similarItems(c.idx, lead, 12);
      if (!list.length) { similarSec.remove(); return; }
      similarSec.replaceChildren(
        el('div', { class: 'sec-head' }, el('h2', {}, looks.length ? 'Looks like this' : 'You might also like'), link(`More ${item.c}`, browseHref({ g: item.g, cat: item.c }))),
        fadeShelf(el('div', { class: 'shelf', role: 'list' }, list.map((it) => card(it, simCtx)))));
    });

    d.replaceChildren(...([
      el('div', { class: 'grabber', 'aria-hidden': 'true' }, el('i')),
      el('button', { class: 'icon-btn sheet-close glass', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close', 16)),
      el('div', { class: 'd-top' },
        media,
        el('div', { class: 'd-info' },
          el('nav', { class: 'crumb', 'aria-label': 'Category' }, link(item.g, browseHref({ g: item.g })), icon('chevron-right', 13), link(item.c, browseHref({ g: item.g, cat: item.c }))),
          el('h2', {}, item.t),
          el('div', { class: 'facts' }, facts.map((t) => el('span', { class: 'fact' }, t))),
          el('div', { class: 'actions' },
            el('a', { class: 'pill primary lg', href: item.l, target: '_blank', rel: 'noopener noreferrer' }, icon('send', 18), 'Open in Telegram'),
            fav),
          el('div', { class: 'group-list' },
            row('Style', item.s !== 'Other' ? link(item.s, browseHref({ style: item.s })) : 'Other'),
            row('Channel', c.idx.channelName.get(String(item.ch)) ?? ''),
            row('Posted', `${formatDate(item.d)} · ${relativeTime(item.d)}`),
            row('Materials', item.m.join(', ')),
            row('Colors', item.co.join(', '))),
          item.tg.length ? el('div', { class: 'tags' }, item.tg.map((t) => link(`#${t}`, browseHref({ q: t })))) : null,
          el('div', { class: 'group-list' },
            el('button', { class: 'row action-row', type: 'button', onclick: () => c.pickCollections(item) },
              colLabel, icon('chevron-right', 16)),
            el('button', { class: 'row action-row', type: 'button', onclick: async () => {
              try { await navigator.clipboard.writeText(item.l); c.toast('Telegram link copied'); } catch { c.toast('Could not copy the link'); }
            } }, el('span', {}, 'Copy Telegram Link'), icon('copy', 16))),
          item.p ? null : el('p', { class: 'muted small' }, 'Not categorized yet. Details may be incomplete.'),
        ),
        el('div', { class: 'd-files' },
          el('div', { class: 'group-list files' }, item.f.map(([name, size]) =>
            el('div', { class: 'row' }, el('span', {}, icon('file', 15), el('span', { class: 'fname' }, name)), el('span', {}, formatSize(size))))),
          others.length ? el('div', { class: 'also' },
            el('h3', {}, others.length === 1 ? 'Also posted in' : `Also posted ${others.length} more times`),
            el('div', { class: 'group-list' }, others.map((o) => el('a', { class: 'row', href: o.l, target: '_blank', rel: 'noopener noreferrer' },
              el('span', {}, el('b', {}, c.idx.channelName.get(String(o.ch)) ?? 'Telegram'), el('small', {}, o.f[0]?.[0] ?? '')),
              el('span', {}, `${formatDate(o.d)} · ${formatSize(o.sz)}`))))) : null,
          item.cap ? el('details', { class: 'caption' }, el('summary', {}, icon('chevron-right', 14), 'Original post text'), el('p', { dir: 'auto' }, item.cap)) : null)),
      similarSec,
    ].filter(Boolean) as Node[]));
    show();
    d.scrollTop = 0;
    d.style.translate = '';
  }

  return {
    open,
    close: () => { onClose = null; if (d.open) d.close(); },
    get isOpen() { return d.open; },
  };
}

// ---------------------------------------------------------------------------------------------
// Share access (owner only)
// ---------------------------------------------------------------------------------------------

export function createShareDialog(owner: OwnerInfo): () => void {
  const { d, show, close } = animatedDialog('panel-dialog', 'Share access');
  const copyButton = (labelText: string, text: string) => {
    const b = el('button', { class: 'pill secondary sm', type: 'button' }, icon('copy', 15), labelText);
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); b.replaceChildren(icon('check', 15), 'Copied'); }
      catch { b.replaceChildren('Copy failed'); }
      setTimeout(() => b.replaceChildren(icon('copy', 15), labelText), 1600);
    });
    return b;
  };
  return () => {
    const site = `${location.origin}${location.pathname}`;
    d.replaceChildren(el('div', { class: 'pd-inner' },
      el('div', { class: 'pd-head' }, el('h2', {}, 'Share Access'),
        el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close', 18))),
      el('p', { class: 'muted' }, 'Guests can browse and search the library. Only you can see this list.'),
      owner.guests.length ? el('ul', { class: 'guest-list' }, owner.guests.map((g) => el('li', { class: 'guest' },
        el('div', { class: 'guest-head' }, el('strong', {}, g.name), el('span', { class: 'muted small' }, `added ${relativeTime(g.created)}`)),
        el('code', { class: 'guest-pw' }, g.password),
        el('div', { class: 'guest-actions' },
          copyButton('Copy password', g.password),
          copyButton('Copy invite', `Model Library\n${site}\nPassword: ${g.password}`)))))
        : el('p', { class: 'empty-note' }, 'No guests yet.'),
      owner.secret_guests ? el('p', { class: 'muted small' }, `${owner.secret_guests} more guest password(s) are set in the GUEST_PASSWORDS secret.`) : null,
      el('p', { class: 'muted small' }, 'To add or remove a guest, run the “Sync library” workflow with mode add-guest or remove-guest and the guest’s name.')));
    show();
  };
}
