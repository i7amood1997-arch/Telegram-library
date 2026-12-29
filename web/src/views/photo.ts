// Search with a photo: pick, paste or drop a picture, frame one object, see what looks like it.
import type { AppCtx, View } from '../ctx';
import { el, icon } from '../dom';
import { VirtualGrid } from '../grid';
import type { Item } from '../types';
import { INPUT } from '../vision';

/** The chosen photo outlives the view, so Back from a model returns to the same search. */
interface Box { x: number; y: number; w: number; h: number } // shares of the picture, 0..1
interface Shot { image: HTMLCanvasElement; box: Box; results: Item[] | null; category: string }
let shot: Shot | null = null;

const MAX_EDGE = 1600;
const MIN_BOX = 0.08;
const FULL: Box = { x: 0, y: 0, w: 1, h: 1 };

export const isPicture = (f: File | null | undefined): f is File => !!f && f.type.startsWith('image/');

export function pictureFrom(data: DataTransfer | null): File | null {
  return [...(data?.files ?? [])].find(isPicture) ?? null;
}

/** Decode and remember a photo; false when the browser cannot read the file. */
export async function setPhoto(file: File): Promise<boolean> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const image = document.createElement('canvas');
    image.width = Math.max(1, Math.round(bitmap.width * scale));
    image.height = Math.max(1, Math.round(bitmap.height * scale));
    image.getContext('2d')!.drawImage(bitmap, 0, 0, image.width, image.height);
    bitmap.close();
    shot = { image, box: { ...FULL }, results: null, category: '' };
    return true;
  } catch {
    return false;
  }
}

/** The framed part on a white square: the same preparation the library's previews got. */
function framed({ image, box }: Shot): Uint8ClampedArray {
  const sw = Math.max(1, box.w * image.width);
  const sh = Math.max(1, box.h * image.height);
  const scale = INPUT / Math.max(sw, sh);
  const c = document.createElement('canvas');
  c.width = c.height = INPUT;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, INPUT, INPUT);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, box.x * image.width, box.y * image.height, sw, sh,
    (INPUT - sw * scale) / 2, (INPUT - sh * scale) / 2, sw * scale, sh * scale);
  return g.getImageData(0, 0, INPUT, INPUT).data;
}

export function photoView(ctx: AppCtx): View {
  const { vision } = ctx;
  let alive = true;
  let seq = 0;

  const file = el('input', { type: 'file', accept: 'image/*', class: 'sr-only', id: 'photo-file', tabindex: '-1', 'aria-hidden': 'true' });
  file.addEventListener('change', () => { const f = file.files?.[0]; file.value = ''; if (f) void ctx.searchPhoto(f); });
  const choose = () => file.click();

  const status = el('p', { class: 'title-sub', role: 'status', 'aria-live': 'polite' });
  const bar = el('i');
  const progress = el('div', { class: 'load-bar on', hidden: true, 'aria-hidden': 'true' }, bar);
  const retry = el('button', { class: 'pill secondary sm', type: 'button', hidden: true, onclick: () => void search() }, 'Try again');
  const chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Categories' });
  const gridRoot = el('div', { class: 'grid', role: 'list' });
  const grid = new VirtualGrid(gridRoot, ctx);

  const header = el('header', { class: 'big-title' }, el('div', {}, el('h1', {}, 'Search with a photo'), status));
  const root = el('div', { class: 'view wrap photo' }, header, file);

  if (!vision.available) {
    status.textContent = 'The library’s pictures are still being prepared for this. Please check back in a few hours.';
    return { el: root, destroy: () => grid.destroy() };
  }

  if (!shot) {
    status.textContent = 'Find models that look like a picture from a client, a catalogue or Pinterest.';
    root.append(el('button', { class: 'drop', type: 'button', onclick: choose },
      el('span', { class: 'drop-ic' }, icon('image', 30)),
      el('b', {}, 'Choose a photo'),
      el('span', { class: 'only-hover' }, 'or drop it here, or paste it with ', el('kbd', {}, ctx.pasteKey)),
      el('small', {}, 'Your photo stays on this device. The first search downloads about 35 MB.')));
    return { el: root, destroy: () => grid.destroy() };
  }

  const current = shot;

  // Framing ---------------------------------------------------------------------------------------
  const picture = current.image;
  picture.className = 'shot-img';
  picture.setAttribute('role', 'img');
  picture.setAttribute('aria-label', 'Your photo');
  const frame = el('div', { class: 'crop', tabindex: '0', role: 'group', 'aria-label': 'Search area. Use the arrow keys to move it, and Shift with the arrow keys to resize it.' },
    ['nw', 'ne', 'sw', 'se'].map((k) => el('span', { class: `crop-h ${k}`, 'data-h': k })));
  const stage = el('div', { class: 'shot' }, picture, frame);
  stage.style.aspectRatio = `${picture.width} / ${picture.height}`;
  stage.style.setProperty('--ratio', String(picture.width / picture.height));

  const place = () => {
    const { x, y, w, h } = current.box;
    Object.assign(frame.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
  };
  place();

  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  let drag: { mode: string; px: number; py: number; from: Box } | null = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    const handle = (e.target as HTMLElement).dataset.h;
    const r = stage.getBoundingClientRect();
    const px = clamp((e.clientX - r.left) / r.width, 0, 1);
    const py = clamp((e.clientY - r.top) / r.height, 0, 1);
    const b = current.box;
    const whole = b.w > 0.98 && b.h > 0.98;
    const inside = !whole && px > b.x && px < b.x + b.w && py > b.y && py < b.y + b.h;
    // Corners resize, dragging the frame moves it, and dragging anywhere else draws a new one.
    drag = { mode: handle ?? (inside ? 'move' : 'new'), px, py, from: { ...b } };
    stage.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = stage.getBoundingClientRect();
    const px = clamp((e.clientX - r.left) / r.width, 0, 1);
    const py = clamp((e.clientY - r.top) / r.height, 0, 1);
    const b = drag.from;
    if (drag.mode === 'move') {
      current.box = { ...b, x: clamp(b.x + px - drag.px, 0, 1 - b.w), y: clamp(b.y + py - drag.py, 0, 1 - b.h) };
    } else {
      // The opposite corner stays where it is.
      const fx = drag.mode === 'new' ? drag.px : drag.mode.includes('w') ? b.x + b.w : b.x;
      const fy = drag.mode === 'new' ? drag.py : drag.mode.includes('n') ? b.y + b.h : b.y;
      if (drag.mode === 'new' && Math.abs(px - fx) < 0.02 && Math.abs(py - fy) < 0.02) return;
      const w = Math.max(MIN_BOX, Math.abs(px - fx));
      const h = Math.max(MIN_BOX, Math.abs(py - fy));
      current.box = { x: clamp(px < fx ? fx - w : fx, 0, 1 - w), y: clamp(py < fy ? fy - h : fy, 0, 1 - h), w, h };
    }
    place();
  });
  const drop = () => {
    if (!drag) return;
    const changed = JSON.stringify(drag.from) !== JSON.stringify(current.box);
    drag = null;
    if (changed) void search();
  };
  stage.addEventListener('pointerup', drop);
  stage.addEventListener('pointercancel', drop);
  let keyTimer = 0;
  frame.addEventListener('keydown', (e) => {
    const step = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[e.key];
    if (!step) return;
    e.preventDefault();
    const b = current.box;
    const [dx, dy] = step.map((v) => v * 0.03);
    current.box = e.shiftKey
      ? { ...b, w: clamp(b.w + dx, MIN_BOX, 1 - b.x), h: clamp(b.h + dy, MIN_BOX, 1 - b.y) }
      : { ...b, x: clamp(b.x + dx, 0, 1 - b.w), y: clamp(b.y + dy, 0, 1 - b.h) };
    place();
    window.clearTimeout(keyTimer);
    keyTimer = window.setTimeout(() => void search(), 500);
  });

  const reset = el('button', { class: 'pill secondary sm', type: 'button', onclick: () => { current.box = { ...FULL }; place(); void search(); } }, 'Whole photo');
  root.append(
    el('section', { class: 'shot-row' }, stage,
      el('div', { class: 'shot-side' },
        el('p', { class: 'shot-tip' }, el('b', {}, 'Frame one object. '), 'Drag over the sofa, lamp or chair you want. Tight frames give the best matches.'),
        el('div', { class: 'shot-actions' }, el('button', { class: 'pill secondary sm', type: 'button', onclick: choose }, icon('image', 16), 'Another photo'), reset),
        el('p', { class: 'muted small' }, 'Your photo stays on this device.'))),
    el('div', { class: 'shot-status' }, progress, retry), chips, gridRoot);

  // Results -----------------------------------------------------------------------------------------
  function render(): void {
    const all = current.results ?? [];
    const counts = new Map<string, number>();
    for (const it of all) counts.set(it.c, (counts.get(it.c) ?? 0) + 1);
    // Categories in order of their best match, not their size: the first one is usually right.
    if (current.category && !counts.has(current.category)) current.category = '';
    chips.replaceChildren(...['', ...[...counts.keys()].slice(0, 10)].map((c) => el('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(current.category === c),
      onclick: () => { current.category = c; render(); },
    }, c || 'All', c ? el('span', {}, String(counts.get(c))) : null)));
    chips.hidden = !all.length;
    const list = current.category ? all.filter((it) => it.c === current.category) : all;
    grid.setItems(list);
    status.textContent = current.category ? `Closest matches in ${current.category}` : 'Closest matches first';
  }

  async function search(): Promise<void> {
    const mine = ++seq;
    retry.hidden = true;
    gridRoot.classList.add('stale');
    status.textContent = 'Looking for similar models…';
    try {
      const slow = window.setTimeout(() => { if (alive && mine === seq) { progress.hidden = false; status.textContent = 'Getting photo search ready… Only the first time takes this long.'; } }, 700);
      await vision.start((share) => { bar.style.transform = `scaleX(${share})`; });
      window.clearTimeout(slow);
      progress.hidden = true;
      if (!alive || mine !== seq) return;
      status.textContent = 'Looking for similar models…';
      const results = await vision.find(framed(current));
      if (!alive || mine !== seq) return;
      current.results = results;
      render();
    } catch {
      if (!alive || mine !== seq) return;
      progress.hidden = true;
      retry.hidden = false;
      status.textContent = 'Photo search could not start. Check your connection and try again.';
    } finally {
      if (mine === seq) gridRoot.classList.remove('stale');
    }
  }

  if (current.results) render(); else void search();

  return {
    el: root,
    destroy: () => { alive = false; window.clearTimeout(keyTimer); grid.destroy(); vision.stop(); },
  };
}
