"""Build the slim, browser-facing library payload from the pipeline DB."""

from __future__ import annotations

from typing import Any

from .classify import fallback
from .config import Taxonomy
from .grouping import deep_link

INDEX_FORMAT = 2
# Post text shown on the site (the full caption stays in the pipeline DB).
SITE_CAPTION_CHARS = 120


def active_items(db: dict[str, Any], active_channel_ids: set[int] | None) -> list[dict[str, Any]]:
    return [it for it in db.get("items", {}).values()
            if active_channel_ids is None or it["channel_id"] in active_channel_ids]


def _classified(item: dict[str, Any]) -> bool:
    return (item.get("classification") or {}).get("category") not in (None, "Uncategorized")


def build_library(db: dict[str, Any], tax: Taxonomy, active_channel_ids: set[int] | None = None,
                  duplicates: dict[str, str] | None = None) -> dict[str, Any]:
    """`duplicates` maps a repeated post to the post that represents it (see visual.py)."""
    channels = db.get("channels", {})
    duplicates = duplicates or {}
    items = active_items(db, active_channel_ids)
    # A model nobody could classify yet borrows the category of a repost that has one.
    lent: dict[str, dict[str, Any]] = {}
    for item in items:
        if item["id"] in duplicates and _classified(item):
            lent.setdefault(duplicates[item["id"]], item["classification"])
    out_items: list[dict[str, Any]] = []
    for item in items:
        cid = item["channel_id"]
        ch = channels.get(str(cid), {})
        cls = item.get("classification") or fallback(item)
        if not _classified(item):
            cls = lent.get(item["id"], cls)
        link_id = item["message_ids"][0]
        rec: dict[str, Any] = {
            "id": item["id"],
            "t": cls["title"],
            "g": cls["group"],
            "c": cls["category"],
            "s": cls["style"],
            "r": cls["render_engine"],
            "f": [[f["name"], f["size"]] for f in item["files"]],
            "sz": sum(f["size"] for f in item["files"]),
            "d": int(item["posted_at"]),
            "ch": cid,
            "l": deep_link(cid, ch.get("username"), link_id),
        }
        # Optional fields are left out when empty: phones must hold 100k+ items in memory.
        caption = " ".join((item.get("caption") or "").split())[:SITE_CAPTION_CHARS]
        optional = {
            "mv": cls.get("max_version"),
            "tg": cls.get("tags") or None,
            "m": cls.get("materials") or None,
            "co": cls.get("colors") or None,
            "col": True if cls.get("is_collection") else None,
            "cap": caption or None,
            "th": item.get("thumb"),
            "du": duplicates.get(item["id"]),
        }
        rec.update({k: v for k, v in optional.items() if v is not None})
        out_items.append(rec)
    out_items.sort(key=lambda i: (i["d"], i["id"]), reverse=True)
    used = {i["ch"] for i in out_items}
    return {
        "format": INDEX_FORMAT,
        "taxonomy": tax.as_dict(),
        "channels": [
            {"id": int(cid), "title": ch.get("title", "")}
            for cid, ch in sorted(channels.items(), key=lambda kv: kv[1].get("title", ""))
            if int(cid) in used
        ],
        "items": out_items,
    }
