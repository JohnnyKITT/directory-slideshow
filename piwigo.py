"""Piwigo as a picture source (DS-4): read-only, as a guest, standard library only.

Every source hands the frontend the same picture record, so an engine never needs to know where a picture lives:

    {"id": "piwigo:124",           # unique across sources
     "url": "http://…/i.php?…",   # a size fit for the screen; the browser loads it from Piwigo directly
     "full": "http://…/upload/…",  # the original
     "width": 1201, "height": 1600,
     "title": "…", "date": "2026-11-09 14:34:02",
     "albums": ["School · ClassDojo"],
     "caption": {"who": "…", "where": "…", "when": "…", "words": "…"}}   # any of them "" when unknown

The caption is internal information (Andy, 2026-12-02): the Review version shows it in its caption panel; the wall
versions never put text on or around a picture.

How the caption is read follows what tyrell-corp's filer writes (TC-65, its docs/SCHOOL.md "Pictures to the home
Piwigo"): the picture's name is who posted it, its description is the post's words (HTML-escaped), its date is when,
and the album it is filed in says where it came from.

Piwigo writes the addresses it returns from the host it was asked on, so PIWIGO_URL must be an address the browser can
reach too: the default is the home Piwigo on the photo host. Set PIWIGO_URL="" to turn the source off.
Guest access means only albums Piwigo shows to guests are seen. Nothing here can change Piwigo.
(Claude Sonnet 5.5, 2026-12-02)
"""
from __future__ import annotations

import html
import json
import os
import re
import urllib.parse
import urllib.request

PIWIGO_URL = os.getenv("PIWIGO_URL", "").rstrip("/")
TIMEOUT_S = 8
PER_PAGE = 200
MAX_PICTURES = 5000          # one album list in the browser; past this, a slideshow is no longer the right view
# Largest first. Piwigo 16.5's names; a few installs still use the short ones (xxl, xl).
SIZES = ["xxlarge", "xxl", "xlarge", "xl", "large", "medium", "small"]


class PiwigoError(Exception):
    pass


def enabled() -> bool:
    return bool(PIWIGO_URL)


def _get(method: str, **params) -> dict:
    """One guest call to ws.php. Piwigo answers JSON as text/plain, so the body is parsed whatever its type."""
    query = urllib.parse.urlencode({"format": "json", "method": method, **params})
    req = urllib.request.Request(f"{PIWIGO_URL}/ws.php?{query}", headers={"User-Agent": "directory-slideshow"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError) as e:
        raise PiwigoError(f"Piwigo at {PIWIGO_URL} did not answer: {e}") from e
    if data.get("stat") != "ok":
        raise PiwigoError(f"Piwigo said: {data.get('message') or data}")
    return data.get("result") or {}


def _albums_raw() -> list[dict]:
    return _get("pwg.categories.getList", recursive="true").get("categories") or []


def list_albums() -> list[dict]:
    """Albums that hold pictures (their own or their sub-albums'), labelled with their path, sorted by label."""
    cats = _albums_raw()
    by_id = {int(c["id"]): c for c in cats if "id" in c}
    out = []
    for c in cats:
        total = int(c.get("total_nb_images") or c.get("nb_total_images") or c.get("nb_images") or 0)
        if total <= 0:
            continue
        path = [by_id[int(i)]["name"] for i in str(c.get("uppercats") or c["id"]).split(",") if int(i) in by_id]
        out.append({"id": int(c["id"]), "name": c.get("name", ""), "label": " / ".join(path) or c.get("name", ""),
                    "count": total})
    return sorted(out, key=lambda a: a["label"].lower())


def _words(comment: str | None) -> str:
    """The post's words: Piwigo keeps descriptions as HTML; the record carries plain text."""
    if not comment:
        return ""
    text = re.sub(r"<br\s*/?>", "\n", comment, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    return html.unescape(text).strip()


def _best_url(img: dict) -> str:
    ders = img.get("derivatives") or {}
    for size in SIZES:
        url = (ders.get(size) or {}).get("url")
        if url:
            return url
    return img.get("element_url") or ""


def to_record(img: dict, album_names: dict[int, str]) -> dict:
    """One Piwigo picture (as pwg.categories.getImages gives it) as the shared picture record."""
    albums = [album_names.get(int(c["id"]), "") for c in (img.get("categories") or []) if "id" in c]
    albums = [a for a in albums if a]
    name = (img.get("name") or "").strip()
    date = img.get("date_creation") or img.get("date_available") or ""
    return {
        "id": f"piwigo:{img['id']}",
        "url": _best_url(img),
        "full": img.get("element_url") or "",
        "width": int(img.get("width") or 0),
        "height": int(img.get("height") or 0),
        "title": name or img.get("file") or "",
        "date": date,
        "albums": albums,
        "caption": {"who": name, "where": ", ".join(albums), "when": date, "words": _words(img.get("comment"))},
    }


def album_pictures(album_id: int) -> list[dict]:
    """Every picture in an album and its sub-albums, oldest first, as picture records."""
    names = {int(c["id"]): c.get("name", "") for c in _albums_raw() if "id" in c}
    out, page = [], 0
    while len(out) < MAX_PICTURES:
        result = _get("pwg.categories.getImages", cat_id=album_id, recursive="true", page=page,
                      per_page=PER_PAGE, order="date_creation ASC, id ASC")
        imgs = result.get("images") or []
        out.extend(to_record(i, names) for i in imgs if _best_url(i))
        total = int((result.get("paging") or {}).get("total_count") or 0)
        if len(imgs) < PER_PAGE or (total and (page + 1) * PER_PAGE >= total):
            break
        page += 1
    return out[:MAX_PICTURES]
