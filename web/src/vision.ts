// Similar models (precomputed) and photo search (runs in a worker on this device).
import type { Indexed } from './data';
import type { Item } from './types';
import type { VisionReply, VisionRequest } from './vision.worker';

const SHARD = 1024; // same as pipeline/visual.py
const NEIGHBOURS = 12;
export const INPUT = 224;

export class Vision {
  private readonly shards = new Map<number, Promise<Uint32Array | null>>();
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private pending = new Map<number, { ok: (rows: Uint32Array) => void; fail: (e: Error) => void }>();

  constructor(private readonly idx: Indexed, private readonly base: string) {}

  /** False until the pipeline has fingerprinted the library. */
  get available(): boolean { return !!this.idx.lib.vis; }

  private get folder(): string { return `${this.base}visual/${this.idx.lib.vis}/`; }

  /** Models that look like this one; empty when it has no fingerprint (yet). */
  async similar(item: Item): Promise<Item[]> {
    if (!this.available) return [];
    // A repost has no row of its own: ask for the post that represents it.
    const row = this.idx.rowOf.get(item.du ?? item.id);
    if (row === undefined) return [];
    const n = Math.floor(row / SHARD);
    let shard = this.shards.get(n);
    if (!shard) {
      shard = fetch(`${this.folder}n${n}.bin`, { cache: 'force-cache' })
        .then(async (r) => (r.ok ? new Uint32Array(await r.arrayBuffer()) : null))
        .catch(() => { this.shards.delete(n); return null; });
      this.shards.set(n, shard);
    }
    const data = await shard;
    if (!data) return [];
    const at = (row % SHARD) * NEIGHBOURS;
    return this.items(data.subarray(at, at + NEIGHBOURS));
  }

  private items(rows: Uint32Array): Item[] {
    return Array.from(rows, (r) => this.idx.rows[r]).filter(Boolean);
  }

  /** Download the model (about 25 MB, kept by the browser) and get ready. */
  start(onProgress: (share: number) => void): Promise<void> {
    if (this.ready) return this.ready;
    const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      const fail = () => { this.stop(); reject(new Error('Photo search could not start')); };
      worker.onerror = fail;
      worker.onmessage = (ev: MessageEvent<VisionReply>) => {
        const msg = ev.data;
        if (msg.type === 'progress') onProgress(msg.share);
        else if (msg.type === 'ready') resolve();
        else if (msg.type === 'found') { this.pending.get(msg.id)?.ok(msg.rows); this.pending.delete(msg.id); }
        else if (msg.id === undefined) fail();
        else { this.pending.get(msg.id)?.fail(new Error('Photo search failed')); this.pending.delete(msg.id); }
      };
    });
    const abs = (path: string) => new URL(path, location.href).href;
    worker.postMessage({ type: 'load', model: abs(`${this.base}visual/model.onnx`), vectors: abs(`${this.folder}vectors.bin`) } satisfies VisionRequest);
    return this.ready;
  }

  async find(pixels: Uint8ClampedArray): Promise<Item[]> {
    await this.ready;
    const id = ++this.seq;
    const rows = await new Promise<Uint32Array>((ok, fail) => {
      this.pending.set(id, { ok, fail });
      this.worker!.postMessage({ type: 'find', id, pixels } satisfies VisionRequest);
    });
    return this.items(rows);
  }

  /** Free the model's memory (it matters on phones). */
  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    this.pending.clear();
  }
}
