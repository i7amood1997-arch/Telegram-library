"""Duplicate detection, similar models and the published picture files."""

import numpy as np
import pytest
from PIL import Image, ImageDraw

from pipeline import visual
from pipeline.build_index import build_library
from pipeline.config import load_taxonomy
from pipeline.visual import VisualCache, group_duplicates, site_token, write_site_files

TAX = load_taxonomy()


def picture(seed: int, watermark: str = "", tint=(1.0, 1.0, 1.0)) -> Image.Image:
    rng = np.random.default_rng(seed)
    noise = rng.integers(10, 215, (9, 12, 3)).astype(np.float32) * np.array(tint)
    img = Image.fromarray(np.clip(noise, 0, 255).astype(np.uint8)).resize((360, 270))
    # Fine surface detail on top of the large shapes, as in a render.
    grain = np.random.default_rng(seed + 50).integers(-45, 45, (135, 180))
    fine = np.kron(grain, np.ones((2, 2)))[..., None]
    img = Image.fromarray(np.clip(np.asarray(img, np.float32) + fine, 0, 255).astype(np.uint8))
    if watermark:
        ImageDraw.Draw(img).rectangle([270, 225, 350, 262], fill=(240, 200, 40))
    return img


def post(iid: str, thumb: str, at: float, size: int = 5_000_000, category: str | None = "Tables"):
    cls = {"title": "Oak Table", "group": "Interior", "category": category, "style": "Modern",
           "render_engine": "Corona"} if category else None
    return {"id": iid, "channel_id": 1, "message_ids": [1], "thumb": thumb, "posted_at": at,
            "files": [{"name": "a.rar", "size": size}], "caption": "", "classification": cls}


@pytest.fixture
def thumbs(tmp_path):
    folder = tmp_path / "thumbs"
    folder.mkdir()
    picture(1).save(folder / "a.webp", quality=62)
    picture(1, watermark="x").resize((320, 240)).save(folder / "b.webp", quality=55)
    picture(2).save(folder / "c.webp", quality=62)
    picture(1, tint=(1.0, .7, .5)).save(folder / "d.webp", quality=62)  # colour version
    return folder


def make_cache(tmp_path, thumbs):
    names = ["a.webp", "b.webp", "c.webp", "d.webp"]
    cache = VisualCache(tmp_path / "v" / "cache.npz", thumbs, names)
    cache.add_signatures()
    cache.find_same()
    return cache


def test_repost_with_watermark_is_the_same_picture(tmp_path, thumbs):
    cache = make_cache(tmp_path, thumbs)
    pairs = [sorted(cache.names[i] for i in p) for p in cache.same.tolist()]
    assert pairs == [["a.webp", "b.webp"]]
    posts = [post("new", "b.webp", 200), post("old", "a.webp", 100),
             post("x", "c.webp", 50), post("tint", "d.webp", 60)]
    assert group_duplicates(posts, cache) == {"new": "old"}


def test_cache_survives_and_forgets_removed_previews(tmp_path, thumbs):
    make_cache(tmp_path, thumbs).save()
    again = VisualCache(tmp_path / "v" / "cache.npz", thumbs, ["b.webp", "c.webp", "a.webp"])
    assert again.has_sig.all() and again.paired.all() and len(again.same) == 1
    assert again.find_same() == 0
    fewer = VisualCache(tmp_path / "v" / "cache.npz", thumbs, ["b.webp", "c.webp"])
    assert len(fewer.same) == 0
    (tmp_path / "v" / "cache.npz").write_bytes(b"broken")
    assert not VisualCache(tmp_path / "v" / "cache.npz", thumbs, ["a.webp"]).has_sig.any()


def test_same_archive_needs_a_similar_picture(tmp_path, thumbs):
    cache = make_cache(tmp_path, thumbs)
    vec = np.zeros((4, visual.EMB_DIM), np.int8)
    vec[cache.row["a.webp"], 0] = vec[cache.row["c.webp"], 0] = 100
    vec[cache.row["d.webp"], 1] = 100
    cache.emb[:] = vec
    cache.has_emb[:] = True
    posts = [post("1", "a.webp", 1, 7_654_321), post("2", "c.webp", 2, 7_654_321),
             post("3", "d.webp", 3, 7_654_321)]
    assert group_duplicates(posts, cache) == {"2": "1"}


def test_different_files_under_one_photo_stay_separate(tmp_path, thumbs):
    """Channel 1 posted one photo with two archives; channel 2 reposted the second archive."""
    for name in ("e.webp", "f.webp"):
        (thumbs / name).write_bytes((thumbs / "a.webp").read_bytes())
    cache = VisualCache(tmp_path / "w" / "cache.npz", thumbs,
                        ["a.webp", "b.webp", "e.webp", "f.webp"])
    cache.add_signatures()
    assert cache.find_same() == 6
    first = {**post("1:1", "a.webp", 1, 5_000_000), "preview_message_id": 9}
    second = {**post("1:2", "e.webp", 2, 6_000_000), "preview_message_id": 9}
    second["files"] = [{"name": "Lamp_Set.rar", "size": 6_000_000}]
    repost = {**post("2:1", "b.webp", 3, 6_100_000), "channel_id": 2, "preview_message_id": 4}
    repost["files"] = [{"name": "Lamp_Set.rar", "size": 6_100_000}]
    other = {**post("3:1", "f.webp", 4, 7_000_000), "channel_id": 3, "preview_message_id": 5}
    other["files"] = [{"name": "Third.rar", "size": 7_000_000}]
    assert group_duplicates([first, second, repost], cache) == {"2:1": "1:2"}
    # A post that matches by picture only cannot pull the two archives together.
    found = group_duplicates([first, second, repost, other], cache)
    assert "1:1" not in found and "1:2" not in found and "1:1" not in found.values()


def test_library_marks_reposts_and_borrows_their_category():
    db = {"channels": {}, "items": {p["id"]: p for p in (
        post("1", "a.webp", 1, category=None), post("2", "b.webp", 2))}}
    lib = build_library(db, TAX, None, {"2": "1"})
    by_id = {it["id"]: it for it in lib["items"]}
    assert by_id["2"]["du"] == "1" and "du" not in by_id["1"]
    assert by_id["1"]["c"] == "Tables"


def test_site_files(tmp_path, thumbs):
    cache = make_cache(tmp_path, thumbs)
    items = build_library({"channels": {}, "items": {p["id"]: p for p in (
        post("1", "a.webp", 1), post("2", "b.webp", 2), post("3", "c.webp", 3),
        post("4", "d.webp", 4))}}, TAX, None, {"2": "1"})["items"]
    assert site_token(items, cache) is None  # no vectors yet
    rng = np.random.default_rng(0)
    cache.emb[:] = rng.integers(-60, 60, cache.emb.shape)
    cache.has_emb[:] = True
    token = site_token(items, cache)
    assert token and token == site_token(items, cache)
    out = tmp_path / "site"
    assert write_site_files(items, cache, out) == 3
    table = np.fromfile(out / "n0.bin", "<u4").reshape(len(items), visual.NEIGHBOURS)
    dup = next(i for i, it in enumerate(items) if it["id"] == "2")
    assert (table[dup] == visual.NONE).all()
    for i, row in enumerate(table):
        near = [r for r in row if r != visual.NONE]
        assert i not in near and dup not in near and len(near) == (0 if i == dup else 2)
    head = np.fromfile(out / "vectors.bin", "<u4", count=2)
    assert head.tolist() == [4, visual.SEARCH_DIM]
    size = 8 + 4 * visual.EMB_DIM * (1 + visual.SEARCH_DIM) + 4 * visual.SEARCH_DIM
    assert (out / "vectors.bin").stat().st_size == size
