"""Visual fingerprints of the previews: duplicate posts, similar models and photo search.

Everything here is derived from the preview images and can be recomputed, so it lives in a cache
file (kept between runs by the workflow), not in the data branch.

Per preview the cache keeps
  sig  16x16 RGB miniature        -> finds candidates for "the same picture"
  emb  384 numbers from DINOv2    -> what the object looks like (similar models, photo search)
"""

from __future__ import annotations

import hashlib
import logging
import os
import time
from collections import Counter
from collections.abc import Iterable
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .grouping import normalize_base

log = logging.getLogger("pipeline.visual")

EMB_DIM = 384
EMB_INPUT = 224
_MEAN = np.array([0.485, 0.456, 0.406], np.float32)
_STD = np.array([0.229, 0.224, 0.225], np.float32)

# Candidate pairs: miniatures that agree in shape and in colour.
CAND_CORR = 0.92
CAND_RMS = 0.14
# Same picture: the fine detail agrees nearly everywhere. A watermark spoils a few blocks only,
# while two materials on the same preview sphere disagree all over.
DETAIL_EDGE = 96
DETAIL_BLOCK = 12
BLOCK_CORR = 0.75
SAME_SHARE = 0.72
COLOUR_GAP = 7.0  # median difference (0..255) outside white areas; colour versions stay separate
# The same archive (identical file sizes) needs only a similar picture.
SAME_FILE_EMB = 0.60
SAME_FILE_MIN_BYTES = 1_000_000


# --------------------------------------------------------------------------------------------
# Reading pictures
# --------------------------------------------------------------------------------------------

def _signature(path: str) -> np.ndarray | None:
    try:
        with Image.open(path) as img:
            small = img.convert("RGB").resize((16, 16), Image.Resampling.BOX)
            return np.asarray(small, np.uint8)
    except Exception:
        return None


def _detail(path: str) -> tuple[np.ndarray, np.ndarray] | None:
    """Fine detail (grey minus its blur) per block, unit length; and each block's strength."""
    try:
        with Image.open(path) as img:
            grey = np.asarray(img.convert("L").resize((DETAIL_EDGE, DETAIL_EDGE),
                                                      Image.Resampling.BOX), np.float32)
    except Exception:
        return None
    pad = np.pad(grey, 2, mode="edge")
    blur = sum(pad[y:y + DETAIL_EDGE, x:x + DETAIL_EDGE] for y in range(5) for x in range(5)) / 25
    n = DETAIL_EDGE // DETAIL_BLOCK
    blocks = (grey - blur).reshape(n, DETAIL_BLOCK, n, DETAIL_BLOCK).swapaxes(1, 2)
    blocks = blocks.reshape(n * n, -1)
    blocks = blocks - blocks.mean(1, keepdims=True)
    strength = np.linalg.norm(blocks, axis=1)
    return (blocks / np.maximum(strength, 1e-6)[:, None]).astype(np.float32), strength


def same_share(a: tuple[np.ndarray, np.ndarray], b: tuple[np.ndarray, np.ndarray]) -> float:
    """Share of detailed blocks that match (0..1); 0 when there is too little detail to tell."""
    clear = np.maximum(a[1], b[1]) > 14
    if clear.sum() < 6:
        return 0.0
    corr = (a[0] * b[0]).sum(1)
    return float((corr[clear] > BLOCK_CORR).mean())


def _verify(job: list[tuple[int, str, int, str]]) -> list[tuple[int, int, float]]:
    seen: dict[int, Any] = {}
    out = []
    for i, pi, j, pj in job:
        for k, p in ((i, pi), (j, pj)):
            if k not in seen:
                seen[k] = _detail(p)
        if seen[i] is not None and seen[j] is not None:
            out.append((i, j, same_share(seen[i], seen[j])))
    return out


def model_input(path: Path) -> np.ndarray:
    """Whole picture on a white square, like the website prepares an uploaded photo."""
    with Image.open(path) as img:
        img = img.convert("RGB")
        w, h = img.size
        edge = max(w, h)
        square = Image.new("RGB", (edge, edge), (255, 255, 255))
        square.paste(img, ((edge - w) // 2, (edge - h) // 2))
        x = np.asarray(square.resize((EMB_INPUT, EMB_INPUT), Image.Resampling.BILINEAR),
                       np.float32) / 255
    return ((x - _MEAN) / _STD).transpose(2, 0, 1)


# --------------------------------------------------------------------------------------------
# Cache
# --------------------------------------------------------------------------------------------

def _unit(x: np.ndarray) -> np.ndarray:
    return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-9)


class VisualCache:
    """Fingerprints per thumbnail name. Rows of removed previews are dropped when loading."""

    def __init__(self, path: Path, thumbs_dir: Path, wanted: Iterable[str]) -> None:
        self.path = path
        self.thumbs_dir = thumbs_dir
        names = sorted({n for n in wanted if (thumbs_dir / n).exists()})
        n = len(names)
        self.names = names
        self.row = {name: i for i, name in enumerate(names)}
        self.sig = np.zeros((n, 16, 16, 3), np.uint8)
        self.emb = np.zeros((n, EMB_DIM), np.int8)
        self.has_sig = np.zeros(n, bool)
        self.has_emb = np.zeros(n, bool)
        self.paired = np.zeros(n, bool)  # already compared with every other paired row
        self.same = np.zeros((0, 2), np.int32)  # verified "same picture" pairs
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            with np.load(self.path, allow_pickle=False) as z:
                old = {k: z[k] for k in z.files}
            to = np.array([self.row.get(str(n), -1) for n in old["names"]], np.int64)
            keep = to >= 0
            for key in ("sig", "emb", "has_sig", "has_emb", "paired"):
                getattr(self, key)[to[keep]] = old[key][keep]
            same = to[old["same"]] if len(old["same"]) else np.zeros((0, 2), np.int64)
            self.same = same[(same >= 0).all(1)].astype(np.int32)
        except Exception as exc:  # a damaged cache is rebuilt, never fatal
            log.warning("visual cache unreadable (%s); starting over", type(exc).__name__)

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp.npz")
        np.savez(tmp, names=np.array(self.names, dtype="U40"), sig=self.sig, emb=self.emb,
                 has_sig=self.has_sig, has_emb=self.has_emb, paired=self.paired, same=self.same)
        os.replace(tmp, self.path)

    def _path(self, i: int) -> str:
        return str(self.thumbs_dir / self.names[i])

    def add_signatures(self) -> int:
        todo = np.nonzero(~self.has_sig)[0]
        if not len(todo):
            return 0
        with ProcessPoolExecutor() as pool:
            found = pool.map(_signature, [self._path(i) for i in todo], chunksize=200)
            for i, sig in zip(todo, found, strict=True):
                if sig is not None:
                    self.sig[i] = sig
                    self.has_sig[i] = True
        return len(todo)

    def add_embeddings(self, model_path: Path, budget_s: float) -> int:
        """Run the vision model on previews that have no embedding yet, within the time budget."""
        todo = np.nonzero(self.has_sig & ~self.has_emb)[0]
        if not len(todo) or not model_path.exists():
            return 0
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = os.cpu_count() or 1
        session = ort.InferenceSession(str(model_path), options,
                                       providers=["CPUExecutionProvider"])
        name = session.get_inputs()[0].name
        stop = time.time() + budget_s
        done = 0
        with ThreadPoolExecutor(4) as pool:
            for a in range(0, len(todo), 32):
                if time.time() > stop:
                    break
                rows = todo[a:a + 32]
                batch = np.stack(list(pool.map(model_input,
                                               [Path(self._path(i)) for i in rows])))
                out = _unit(session.run(None, {name: batch})[0][:, 0].astype(np.float32))
                self.emb[rows] = np.clip(np.round(out * 400), -127, 127).astype(np.int8)
                self.has_emb[rows] = True
                done += len(rows)
        return done

    # Same picture ---------------------------------------------------------------------------

    def _colour_gap(self, i: np.ndarray, j: np.ndarray) -> np.ndarray:
        a = self.sig[i].reshape(len(i), -1, 3).astype(np.int16)
        b = self.sig[j].reshape(len(j), -1, 3).astype(np.int16)
        gap = np.abs(a - b).max(2).astype(np.float32)
        white = np.minimum(a.min(2), b.min(2)) > 236
        gap[white] = np.nan
        out = np.zeros(len(i), np.float32)
        some = ~white.all(1)
        if some.any():
            out[some] = np.nanmedian(gap[some], axis=1)
        return out

    def find_same(self) -> int:
        """Compare new previews with all others; returns the number of new verified pairs."""
        new = np.nonzero(self.has_sig & ~self.paired)[0]
        if not len(new):
            return 0
        rgb = self.sig.reshape(len(self.names), -1).astype(np.float32) / 255
        grey = rgb.reshape(len(rgb), -1, 3) @ np.array([0.299, 0.587, 0.114], np.float32)
        grey -= grey.mean(1, keepdims=True)
        shape = _unit(grey)
        is_new = np.zeros(len(self.names), bool)
        is_new[new] = True
        left: list[np.ndarray] = []
        right: list[np.ndarray] = []
        for a in range(0, len(new), 3000):
            rows = new[a:a + 3000]
            r, j = np.nonzero(shape[rows] @ shape.T > CAND_CORR)
            i = rows[r]
            # Each pair once: against older rows, or the lower row of two new ones.
            ok = self.has_sig[j] & (i != j) & (~is_new[j] | (i < j))
            i, j = i[ok], j[ok]
            if not len(i):
                continue
            near = np.sqrt(((rgb[i] - rgb[j]) ** 2).mean(1)) < CAND_RMS
            i, j = i[near], j[near]
            flat = self._colour_gap(i, j) < COLOUR_GAP if len(i) else np.zeros(0, bool)
            left.append(i[flat])
            right.append(j[flat])
        pairs = np.stack([np.concatenate(left), np.concatenate(right)], 1) if left else \
            np.zeros((0, 2), np.int64)
        pairs = pairs[np.argsort(pairs[:, 0], kind="stable")]
        jobs = [[(int(i), self._path(i), int(j), self._path(j)) for i, j in pairs[a:a + 400]]
                for a in range(0, len(pairs), 400)]
        found: list[tuple[int, int]] = []
        if len(jobs) > 1:
            with ProcessPoolExecutor() as pool:
                results = list(pool.map(_verify, jobs))
        else:
            results = [_verify(job) for job in jobs]
        for part in results:
            found += [(i, j) for i, j, share in part if share >= SAME_SHARE]
        if found:
            self.same = np.concatenate([self.same, np.array(found, np.int32)])
        self.paired[new] = True
        return len(found)


# --------------------------------------------------------------------------------------------
# Duplicate posts
# --------------------------------------------------------------------------------------------

def _same_file(a: dict[str, Any], b: dict[str, Any]) -> bool:
    names = [{normalize_base(f["name"]) for f in it["files"]} - {""} for it in (a, b)]
    if names[0] & names[1]:
        return True
    sizes = [sorted(int(f["size"]) for f in it["files"]) for it in (a, b)]
    return sizes[0] == sizes[1] and sum(sizes[0]) >= SAME_FILE_MIN_BYTES


def group_duplicates(items: list[dict[str, Any]], cache: VisualCache) -> dict[str, str]:
    """item id -> id of the post that represents it (the oldest one), for repeated posts only.

    Channels often post one photo followed by several different archives. Those items show the
    same picture but are different models, so they never join each other, and they join a post
    elsewhere only when the file matches as well.
    """
    parent = list(range(len(items)))
    photo = [(it["channel_id"], it["preview_message_id"])
             if it.get("preview_message_id") is not None else None for it in items]
    uses = Counter(p for p in photo if p)
    shared = [p is not None and uses[p] > 1 for p in photo]
    photos: list[set[tuple[int, int]]] = [{p} if p else set() for p in photo]

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def join(x: int, y: int) -> None:
        if (shared[x] or shared[y]) and not _same_file(items[x], items[y]):
            return
        x, y = find(x), find(y)
        if x != y and not photos[x] & photos[y]:
            parent[x] = y
            photos[y] |= photos[x]

    by_row: dict[int, list[int]] = {}
    for k, it in enumerate(items):
        r = cache.row.get(it.get("thumb") or "")
        if r is not None:
            by_row.setdefault(r, []).append(k)
    for a, b in cache.same.tolist():
        for x in by_row.get(a, []):
            for y in by_row.get(b, []):
                join(x, y)

    # The very same archive posted again with another picture of the model.
    by_size: dict[tuple[int, ...], list[int]] = {}
    for k, it in enumerate(items):
        sizes = tuple(sorted(int(f["size"]) for f in it["files"]))
        if sum(sizes) >= SAME_FILE_MIN_BYTES:
            by_size.setdefault(sizes, []).append(k)
    for members in by_size.values():
        if len(members) < 2:
            continue
        rows = [(k, cache.row.get(items[k].get("thumb") or "")) for k in members]
        rows = [(k, r) for k, r in rows if r is not None and cache.has_emb[r]]
        if len(rows) < 2:
            continue
        vec = _unit(cache.emb[[r for _, r in rows]].astype(np.float32))
        close = vec @ vec.T >= SAME_FILE_EMB
        for x in range(len(rows)):
            for y in range(x + 1, len(rows)):
                if close[x, y]:
                    join(rows[x][0], rows[y][0])

    groups: dict[int, list[int]] = {}
    for k in range(len(items)):
        groups.setdefault(find(k), []).append(k)
    out: dict[str, str] = {}
    for members in groups.values():
        if len(members) < 2:
            continue
        members.sort(key=lambda k: (items[k]["posted_at"], items[k]["id"]))
        lead = items[members[0]]["id"]
        for k in members[1:]:
            out[items[k]["id"]] = lead
    return out


# --------------------------------------------------------------------------------------------
# Files for the website
# --------------------------------------------------------------------------------------------

SHARD = 1024  # models per neighbours file (opening a model downloads one)
NEIGHBOURS = 12
NONE = 0xFFFFFFFF
SEARCH_DIM = 64
NEIGHBOUR_DIM = 128


def site_token(site_items: list[dict[str, Any]], cache: VisualCache) -> str | None:
    """Names the set of visual files that belongs to this exact library; None without vectors."""
    rows = [cache.row.get(it.get("th") or "") for it in site_items]
    if not any(r is not None and cache.has_emb[r] for r in rows):
        return None
    h = hashlib.sha256()
    for it, r in zip(site_items, rows, strict=True):
        ready = r is not None and cache.has_emb[r]
        h.update(f"{it['id']}{int(ready)}{it.get('du', '')}{it.get('th', '')}{it['c']};".encode())
    return h.hexdigest()[:12]


def write_site_files(site_items: list[dict[str, Any]], cache: VisualCache, out: Path) -> int:
    """Similar models per item, and compact vectors for photo search. Rows follow the library."""
    rows = np.array([cache.row.get(it.get("th") or "", -1) for it in site_items], np.int64)
    dup = np.array(["du" in it for it in site_items], bool)
    use = np.nonzero((rows >= 0) & ~dup & cache.has_emb[np.maximum(rows, 0)])[0]
    raw = _unit(cache.emb[rows[use]].astype(np.float32))
    mean = raw.mean(0)
    x = _unit(raw - mean)
    _, basis = np.linalg.eigh(x.T @ x)  # ascending
    basis = basis[:, ::-1].astype(np.float32)
    out.mkdir(parents=True, exist_ok=True)

    # vectors.bin: count, dim, then mean, projection (dim x 384) and count x dim signed bytes.
    proj = basis[:, :SEARCH_DIM]
    small = _unit(x @ proj)
    packed = np.zeros((len(site_items), SEARCH_DIM), np.int8)
    packed[use] = np.clip(np.round(small * 254), -127, 127).astype(np.int8)
    with open(out / "vectors.bin", "wb") as fh:
        fh.write(np.array([len(site_items), SEARCH_DIM], "<u4").tobytes())
        fh.write(mean.astype("<f4").tobytes())
        fh.write(proj.T.astype("<f4").tobytes())
        fh.write(packed.tobytes())

    vec = _unit(x @ basis[:, :NEIGHBOUR_DIM])
    kinds = {c: i for i, c in enumerate(sorted({it["c"] for it in site_items}))}
    kind = np.array([kinds[site_items[i]["c"]] for i in use], np.int32)
    table = np.full((len(site_items), NEIGHBOURS), NONE, "<u4")
    k = min(NEIGHBOURS, len(use) - 1)

    def block(a: int) -> None:
        part = slice(a, min(a + 1000, len(use)))
        score = vec[part] @ vec.T
        score += 0.06 * (kind[part][:, None] == kind[None])  # same category wins close calls
        score[np.arange(score.shape[0]), np.arange(part.start, part.stop)] = -9
        best = np.argpartition(-score, k - 1, axis=1)[:, :k]
        order = np.argsort(-np.take_along_axis(score, best, 1), axis=1, kind="stable")
        table[use[part], :k] = use[np.take_along_axis(best, order, 1)]

    if k > 0:
        with ThreadPoolExecutor(os.cpu_count() or 1) as pool:
            list(pool.map(block, range(0, len(use), 1000)))
    for s in range(0, len(site_items), SHARD):
        (out / f"n{s // SHARD}.bin").write_bytes(table[s:s + SHARD].tobytes())
    return len(use)
