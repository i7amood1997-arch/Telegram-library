// Virtualized responsive card grid: only rows near the viewport exist in the DOM.
import { card, type CardContext } from './cards';
import type { Item } from './types';

const BUFFER_PX = 900;
// Card = 4:3 preview + fixed text block. Phones get two columns.
const metrics = (width: number) =>
  width < 640 ? { min: 150, gap: 12, info: 58 } : { min: 250, gap: 22, info: 66 };

export class VirtualGrid {
  private items: Item[] = [];
  private cols = 1;
  private cardW = 0;
  private rowH = 1;
  private gap = 20;
  /** Cards on the page, by model id, so filtering and sorting move cards instead of rebuilding them. */
  private rendered = new Map<string, { node: HTMLElement; index: number }>();
  private frame = 0;
  private readonly onScroll = () => this.schedule();
  private readonly observer: ResizeObserver;

  constructor(private readonly root: HTMLElement, private readonly ctx: CardContext) {
    window.addEventListener('scroll', this.onScroll, { passive: true });
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(root);
  }

  destroy(): void {
    window.removeEventListener('scroll', this.onScroll);
    this.observer.disconnect();
  }

  setItems(items: Item[]): void {
    this.items = items;
    this.layout();
  }

  private layout(): void {
    const width = this.root.clientWidth;
    if (!width) return;
    const { min, gap, info } = metrics(width);
    const cols = Math.max(1, Math.floor((width + gap) / (min + gap)));
    const cardW = (width - gap * (cols - 1)) / cols;
    this.cols = cols;
    this.cardW = cardW;
    this.gap = gap;
    this.rowH = Math.round(cardW * 0.75) + info + gap;
    const rows = Math.ceil(this.items.length / cols);
    this.root.style.height = `${Math.max(0, rows * this.rowH - gap)}px`;
    this.render(true);
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  private render(place = false): void {
    if (!this.root.isConnected) return;
    const top = -this.root.getBoundingClientRect().top;
    const firstRow = Math.max(0, Math.floor((top - BUFFER_PX) / this.rowH));
    const lastRow = Math.floor((top + window.innerHeight + BUFFER_PX) / this.rowH);
    const start = firstRow * this.cols;
    const end = Math.min(this.items.length, (lastRow + 1) * this.cols);
    const wanted = new Set<string>();
    for (let i = start; i < end; i++) wanted.add(this.items[i].id);
    for (const [id, { node }] of this.rendered) {
      if (wanted.has(id)) continue;
      node.remove();
      this.rendered.delete(id);
    }
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const item = this.items[i];
      let entry = this.rendered.get(item.id);
      if (entry && entry.index === i && !place) continue;
      if (!entry) {
        entry = { node: card(item, this.ctx), index: i };
        entry.node.style.position = 'absolute';
        this.rendered.set(item.id, entry);
        frag.append(entry.node);
      }
      entry.index = i;
      const { style } = entry.node;
      const x = (i % this.cols) * (this.cardW + this.gap);
      style.transform = `translate(${x}px, ${Math.floor(i / this.cols) * this.rowH}px)`;
      style.width = `${this.cardW}px`;
      style.height = `${this.rowH - this.gap}px`;
    }
    this.root.append(frag);
  }
}
