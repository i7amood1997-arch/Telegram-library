"""End-to-end pipeline run with a fake Telegram client (no network)."""

import io
from types import SimpleNamespace

import pytest
from PIL import Image

from pipeline import crypto
from pipeline import main as pm
from pipeline import telegram_client as tc
from pipeline.grouping import Msg

T0 = 1_700_000_000.0


def _jpeg() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (900, 700), (90, 120, 60)).save(buf, "JPEG")
    return buf.getvalue()


class FakeClient:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False


def install_fakes(monkeypatch, feed):
    entity = SimpleNamespace(id=777, title="Secret Channel", username=None)

    async def resolve(self, ref):
        return entity

    async def fetch_range(client, ent, min_id, max_id, deadline, limit):
        msgs = sorted((m for m in feed if m.id > min_id and (not max_id or m.id < max_id)),
                      key=lambda m: m.id, reverse=True)
        return msgs[:limit], {}, len(msgs) <= limit

    async def download_photos(client, entities, items, cache, deadline, on_result):
        for it in items:
            on_result(it, _jpeg(), "ok")

    monkeypatch.setattr(tc, "make_client", lambda *a: FakeClient())
    monkeypatch.setattr(tc.ChannelResolver, "resolve", resolve)
    monkeypatch.setattr(tc, "fetch_range", fetch_range)
    monkeypatch.setattr(tc, "download_photos", download_photos)


def env(monkeypatch):
    for k, v in {"TG_API_ID": "1", "TG_API_HASH": "h", "TG_SESSION": "s", "TG_CHANNELS": "777",
                 "SITE_PASSWORD": "pw", "THUMB_SECRET": "ts", "ANTHROPIC_API_KEY": ""}.items():
        monkeypatch.setenv(k, v)


def test_sync_end_to_end(tmp_path, monkeypatch, capsys):
    env(monkeypatch)
    out_file = tmp_path / "gh_output"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out_file))
    feed = [Msg(1, T0, "photo", text="Lovely sofa"),
            Msg(2, T0 + 5, "archive", file_name="Lovely_Sofa_corona.rar", size=5_000_000)]
    install_fakes(monkeypatch, feed)

    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0
    lib = crypto.decrypt_json_multi((tmp_path / "library.enc").read_text(), "pw")
    assert len(lib["items"]) == 1
    it = lib["items"][0]
    assert it["th"] and (tmp_path / "thumbs" / it["th"]).exists()
    assert it["l"] == "https://t.me/c/777/2"
    assert it["r"] == "Corona"  # regex hint used even without Claude
    assert "changed=true" in out_file.read_text()

    # Logs must not leak library content.
    logs = capsys.readouterr()
    for secret in ("Lovely", "Secret Channel", "Sofa"):
        assert secret not in logs.out + logs.err

    # Second run, nothing new: no file changes.
    before = {p.name: p.stat().st_mtime_ns for p in tmp_path.glob("*.enc")}
    out_file.write_text("")
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0
    assert "changed=false" in out_file.read_text()
    assert before == {p.name: p.stat().st_mtime_ns for p in tmp_path.glob("*.enc")}

    # A later part arrives in the next run and merges into the same item.
    feed.append(Msg(3, T0 + 9, "archive", file_name="Lovely_Sofa_corona.zip", size=1))
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0
    lib = crypto.decrypt_json_multi((tmp_path / "library.enc").read_text(), "pw")
    assert len(lib["items"]) == 1 and len(lib["items"][0]["f"]) == 2


def test_sync_with_picture_matching(tmp_path, monkeypatch, capsys):
    """A repost is marked, the picture files match the library, and a failure is harmless."""
    import numpy as np

    from pipeline import visual

    env(monkeypatch)
    data, vis = tmp_path / "data", tmp_path / "visual"
    monkeypatch.setenv("VISUAL_DIR", str(vis))
    feed = [Msg(1, T0, "photo"),
            Msg(2, T0 + 5, "archive", file_name="Lovely_Sofa.rar", size=5_000_000),
            Msg(31, T0 + 90_000, "photo"),
            Msg(32, T0 + 90_005, "archive", file_name="Repost.rar", size=5_000_000),
            Msg(61, T0 + 190_000, "photo"),
            Msg(62, T0 + 190_005, "archive", file_name="Other.rar", size=9_000_000)]
    install_fakes(monkeypatch, feed)

    def fake_embeddings(self, model_path, budget_s):
        self.emb[:] = np.random.default_rng(1).integers(40, 90, self.emb.shape)
        self.has_emb[:] = True
        return len(self.names)

    monkeypatch.setattr(visual.VisualCache, "add_embeddings", fake_embeddings)
    assert pm.main(["sync", "--data-dir", str(data)]) == 0
    lib = crypto.decrypt_json_multi((data / "library.enc").read_text(), "pw")
    assert {it["id"]: it.get("du") for it in lib["items"]} == {
        "777:2": None, "777:32": "777:2", "777:62": None}
    folder = tmp_path / "visual-site" / lib["vis"]
    assert sorted(p.name for p in folder.iterdir()) == ["n0.bin", "vectors.bin"]
    logs = capsys.readouterr()
    assert "Lovely" not in logs.out + logs.err and "Repost" not in logs.out + logs.err

    # Nothing new: the library stays as it is and the same folder is published again.
    before = (data / "library.enc").read_text()
    assert pm.main(["sync", "--data-dir", str(data)]) == 0
    assert (data / "library.enc").read_text() == before and folder.exists()

    def broken(self):
        raise RuntimeError("Lovely")

    monkeypatch.setattr(visual.VisualCache, "find_same", broken)
    assert pm.main(["sync", "--data-dir", str(data)]) == 0
    lib = crypto.decrypt_json_multi((data / "library.enc").read_text(), "pw")
    assert "vis" not in lib and len(lib["items"]) == 3


def test_missing_config_fails(tmp_path, monkeypatch):
    for k in ("SITE_PASSWORD", "TG_SESSION"):
        monkeypatch.delenv(k, raising=False)
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 2


def test_wrong_password_does_not_overwrite(tmp_path, monkeypatch):
    env(monkeypatch)
    install_fakes(monkeypatch, [Msg(2, T0, "archive", file_name="a.rar", size=1)])
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0
    original = (tmp_path / "db.enc").read_text()
    monkeypatch.setenv("SITE_PASSWORD", "different")
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 3
    assert (tmp_path / "db.enc").read_text() == original


# ---------- concurrent thumbnail downloads ----------

def test_best_photo_size_picks_smallest_large_enough():
    sizes = [SimpleNamespace(type="s", w=90, h=67), SimpleNamespace(type="m", w=320, h=240),
             SimpleNamespace(type="x", w=800, h=600), SimpleNamespace(type="y", w=1280, h=960),
             SimpleNamespace(type="i")]  # stripped size without dimensions
    assert tc.best_photo_size(SimpleNamespace(sizes=sizes)).type == "m"
    assert tc.best_photo_size(SimpleNamespace(sizes=sizes[:1])).type == "s"


def test_download_photos_prefetches_and_reports(monkeypatch):
    import asyncio
    import time as _time

    photo = SimpleNamespace(sizes=[SimpleNamespace(w=800, h=600)])
    calls = {"get": 0, "download": 0}

    class Client:
        async def get_messages(self, entity, ids):
            calls["get"] += 1
            # id 99 was deleted; id 50 is a text message
            return [None if i == 99 else SimpleNamespace(id=i, photo=None if i == 50 else photo)
                    for i in ids]

        async def download_media(self, msg, file, thumb):
            calls["download"] += 1
            assert thumb.w == 800
            return b"img"

    items = [{"id": f"1:{i}", "channel_id": 1, "preview_message_id": i}
             for i in [10, 11, 50, 99]]
    results = {}
    cache = {(1, 10): SimpleNamespace(id=10, photo=photo)}  # already fetched this run
    asyncio.run(tc.download_photos(Client(), {1: object()}, items, cache, _time.time() + 60,
                                   lambda it, d, e: results.__setitem__(it["id"], (d, e))))
    assert calls["get"] == 1 and calls["download"] == 2
    assert results == {"1:10": (b"img", "ok"), "1:11": (b"img", "ok"),
                       "1:50": (None, "missing"), "1:99": (None, "missing")}


def test_download_photos_respects_deadline():
    import asyncio
    import time as _time

    class Client:
        async def get_messages(self, entity, ids):
            raise AssertionError("should not fetch after deadline")

    asyncio.run(tc.download_photos(Client(), {1: object()},
                                   [{"id": "1:1", "channel_id": 1, "preview_message_id": 1}],
                                   {}, _time.time() - 1, lambda *a: None))


def test_rate_limit_stops_downloads_without_counting_failures():
    import asyncio
    import time as _time

    from telethon.errors import FloodPremiumWaitError

    photo = SimpleNamespace(sizes=[SimpleNamespace(w=320, h=240)])

    class Client:
        downloads = 0

        async def get_messages(self, entity, ids):
            return [SimpleNamespace(id=i, photo=photo) for i in ids]

        async def download_media(self, msg, file, thumb):
            Client.downloads += 1
            if Client.downloads >= 3:
                raise FloodPremiumWaitError(request=None, capture=900)
            return b"img"

    items = [{"id": f"1:{i}", "channel_id": 1, "preview_message_id": i} for i in range(300)]
    results = []
    limited = asyncio.run(tc.download_photos(Client(), {1: object()}, items, {},
                                             _time.time() + 60,
                                             lambda it, d, st: results.append(st)))
    assert limited is True
    assert "missing" not in results and all(st == "ok" for st in results)
    assert len(results) < 10  # stopped right away, nothing else attempted


def test_migration_resets_attempts_and_thumb_triggers_reclassify(tmp_path, monkeypatch):
    env(monkeypatch)
    feed = [Msg(1, T0, "photo"), Msg(2, T0 + 5, "archive", file_name="a.rar", size=1)]
    install_fakes(monkeypatch, feed)

    # Seed a DB that looks like the buggy version left it: no thumb, attempts exhausted,
    # classified from text only.
    from pipeline.store import Store

    st = Store(tmp_path, "pw")
    st.load()
    st.db["channels"]["777"] = {"id": 777, "last_message_id": 2, "ref": "777"}
    st.db["items"]["777:2"] = {
        "id": "777:2", "channel_id": 777, "message_ids": [2], "preview_message_id": 1,
        "files": [{"name": "a.rar", "size": 1, "ext": "rar", "part": None, "msg_id": 2}],
        "caption": "", "posted_at": T0, "thumb_attempts": 3,
        "classification": {"title": "A", "group": "Interior", "category": "Tables",
                           "style": "Other", "render_engine": "Unknown"},
        "taxonomy_version": 1, "cls_img": False,
    }
    from pipeline.build_index import build_library
    from pipeline.config import load_taxonomy

    st.save(build_library(st.db, load_taxonomy()), now=1)

    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0
    st2 = Store(tmp_path, "pw")
    st2.load()
    item = st2.db["items"]["777:2"]
    assert item["thumb"] and "thumb_attempts" not in item
    assert "taxonomy_version" not in item  # queued for classification with the image
    assert "thumb_attempts_reset_v1" in st2.db["migrations"]


# ---------- guests managed from the workflow ----------

def test_add_and_remove_guest_via_modes(tmp_path, monkeypatch):
    env(monkeypatch)
    install_fakes(monkeypatch, [Msg(1, T0, "photo"),
                                Msg(2, T0 + 5, "archive", file_name="a.rar", size=1)])
    assert pm.main(["sync", "--data-dir", str(tmp_path)]) == 0

    monkeypatch.setenv("GUEST_NAME", "Friend")
    assert pm.main(["add-guest", "--data-dir", str(tmp_path)]) == 0
    owner = crypto.decrypt_json((tmp_path / "owner.enc").read_text(), "pw")
    assert [g["name"] for g in owner["guests"]] == ["Friend"]
    guest_pw = owner["guests"][0]["password"]
    assert len(guest_pw) == 19 and guest_pw.count("-") == 3

    lib = (tmp_path / "library.enc").read_text()
    assert crypto.decrypt_json_multi(lib, guest_pw)["items"]
    assert crypto.decrypt_json_multi(lib, "pw")["items"]
    with pytest.raises(crypto.DecryptionError):  # guests cannot read the share list
        crypto.decrypt_json((tmp_path / "owner.enc").read_text(), guest_pw)

    assert pm.main(["add-guest", "--data-dir", str(tmp_path)]) == 4  # duplicate name
    assert pm.main(["remove-guest", "--data-dir", str(tmp_path)]) == 0
    lib = (tmp_path / "library.enc").read_text()
    with pytest.raises(crypto.DecryptionError):
        crypto.decrypt_json_multi(lib, guest_pw)
    assert crypto.decrypt_json((tmp_path / "owner.enc").read_text(), "pw")["guests"] == []
    assert pm.main(["remove-guest", "--data-dir", str(tmp_path)]) == 4  # already gone
