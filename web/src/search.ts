// Promise wrapper around the search worker.
import type { Doc, SearchReply, SearchRequest } from './search.worker';
import type { Item } from './types';

/** Only the start of a post's text is searchable; titles, tags and file names carry the rest. */
const CAPTION_SEARCH_CHARS = 120;
/** Models handed to the worker per step, so typing and animations never wait for it. */
const SLICE = 6000;

export interface SearchResult {
  items: Item[];
  /** The spelling that was searched instead, when the typed one matched nothing. */
  corrected: string | null;
}

/** The worker starts when search is first needed (opening Search warms it up). */
export class SearchIndex {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private pending = new Map<number, (r: SearchReply) => void>();

  constructor(private readonly items: Item[], private readonly reposts: ReadonlyMap<string, Item[]>) {}

  warm(): Promise<void> {
    this.ready ??= this.start();
    return this.ready;
  }

  private start(): Promise<void> {
    const worker = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    return new Promise((resolve) => {
      worker.onmessage = (ev: MessageEvent<SearchReply | { ready: true }>) => {
        if ('ready' in ev.data) { resolve(); return; }
        this.pending.get(ev.data.id)?.(ev.data);
        this.pending.delete(ev.data.id);
      };
      let from = 0;
      const send = () => {
        const docs = this.items.slice(from, from + SLICE).map((it): Doc => [
          it.t,
          `${it.tg.join(' ')} ${it.c} ${it.g} ${it.s} ${it.r}`,
          `${it.f.map((f) => f[0]).join(' ')} ${(this.reposts.get(it.id) ?? []).map((r) => `${r.t} ${r.f[0]?.[0] ?? ''}`).join(' ')} ${it.m.join(' ')} ${it.co.join(' ')} ${it.cap.slice(0, CAPTION_SEARCH_CHARS)}`,
        ]);
        from += SLICE;
        const last = from >= this.items.length;
        worker.postMessage({ type: 'docs', docs, last } satisfies SearchRequest);
        if (!last) setTimeout(send);
      };
      send();
    });
  }

  async search(q: string): Promise<SearchResult> {
    await this.warm();
    const id = ++this.seq;
    const reply = await new Promise<SearchReply>((resolve) => {
      this.pending.set(id, resolve);
      this.worker!.postMessage({ type: 'search', id, q } satisfies SearchRequest);
    });
    return { items: Array.from(reply.hits, (i) => this.items[i]), corrected: reply.corrected };
  }
}
