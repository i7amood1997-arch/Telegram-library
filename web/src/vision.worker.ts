/// <reference lib="webworker" />
// Photo search, entirely on this device: the photo is never uploaded anywhere.
// The same vision model that fingerprinted the library turns the photo into numbers, which are
// compared with the library's compact vectors (written by pipeline/visual.py).
import * as ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';

export type VisionRequest =
  | { type: 'load'; model: string; vectors: string }
  | { type: 'find'; id: number; pixels: Uint8ClampedArray };
export type VisionReply =
  | { type: 'progress'; share: number }
  | { type: 'ready' }
  | { type: 'found'; id: number; rows: Uint32Array }
  | { type: 'error'; id?: number };

export const INPUT = 224;
const DIM = 384;
const RESULTS = 200;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let session: ort.InferenceSession | null = null;
let count = 0;
let dim = 0;
let mean = new Float32Array();
let projection = new Float32Array();
let vectors = new Int8Array();

const post = (msg: VisionReply, transfer: Transferable[] = []) => self.postMessage(msg, { transfer });

async function download(urls: string[]): Promise<ArrayBuffer[]> {
  const got = urls.map(() => 0);
  const size = urls.map(() => 0);
  return Promise.all(urls.map(async (url, i) => {
    // These files never change under the same address, so the browser may keep them.
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    size[i] = Number(res.headers.get('content-length')) || 1;
    const counted = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        got[i] += chunk.length;
        const total = size.reduce((a, b) => a + b, 0);
        if (size.every(Boolean)) post({ type: 'progress', share: Math.min(1, got.reduce((a, b) => a + b, 0) / total) });
        out.enqueue(chunk);
      },
    }));
    return new Response(counted).arrayBuffer();
  }));
}

async function load(modelUrl: string, vectorsUrl: string): Promise<void> {
  ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that threads need
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  const [model, data] = await download([modelUrl, vectorsUrl]);
  [count, dim] = new Uint32Array(data, 0, 2);
  mean = new Float32Array(data, 8, DIM);
  projection = new Float32Array(data, 8 + DIM * 4, dim * DIM);
  vectors = new Int8Array(data, 8 + DIM * 4 * (1 + dim), count * dim);
  session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'] });
}

const unit = (v: Float32Array): Float32Array => {
  const len = Math.hypot(...v) || 1;
  return v.map((x) => x / len);
};

async function find(pixels: Uint8ClampedArray): Promise<Uint32Array> {
  const n = INPUT * INPUT;
  const input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) input[c * n + i] = (pixels[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  }
  const out = await session!.run({ [session!.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, INPUT, INPUT]) });
  const first = unit((out[session!.outputNames[0]].data as Float32Array).slice(0, DIM));
  const centred = unit(first.map((x, i) => x - mean[i]));
  const query = new Float32Array(dim);
  for (let d = 0; d < dim; d++) {
    let sum = 0;
    for (let i = 0; i < DIM; i++) sum += projection[d * DIM + i] * centred[i];
    query[d] = sum;
  }
  const scores = new Float32Array(count);
  for (let r = 0, at = 0; r < count; r++) {
    let sum = 0;
    for (let d = 0; d < dim; d++) sum += vectors[at++] * query[d];
    scores[r] = sum;
  }
  // Models without a picture and hidden reposts have all-zero vectors, so they score 0.
  const cut = Float32Array.from(scores).sort()[Math.max(0, count - RESULTS)];
  const rows: number[] = [];
  for (let r = 0; r < count; r++) if (scores[r] >= cut && scores[r] > 0) rows.push(r);
  return Uint32Array.from(rows.sort((a, b) => scores[b] - scores[a]));
}

self.onmessage = async (ev: MessageEvent<VisionRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'load') {
      await load(msg.model, msg.vectors);
      post({ type: 'ready' });
    } else {
      const rows = await find(msg.pixels);
      post({ type: 'found', id: msg.id, rows }, [rows.buffer as ArrayBuffer]);
    }
  } catch {
    post({ type: 'error', id: msg.type === 'find' ? msg.id : undefined });
  }
};
