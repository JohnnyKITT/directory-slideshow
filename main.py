"""The viewer's server: a FastAPI app that serves the frontend and the JSON API it reads.

The active folder (ACTIVE_DIR) starts as SLIDESHOW_IMAGE_DIR and is switched at runtime by POST /api/set-dir. It is
one global, so this is a single-user tool. Every path the API takes is relative to that folder and checked by
_resolve_within, so nothing outside it can be read or changed. What the API offers:
  folders and pictures   /api/config, /api/set-dir, /api/browse, /api/folders, /api/images, /api/image
  triage                 /api/tag: keep and edit move the file into keep/ or edit/ at the active folder's root;
                         delete removes the file for good; skip does nothing
  captions               /api/caption GET and POST (the sidecar .txt, overwritten in place)
  generation settings    /api/metadata, /api/metadata/raw (metadata.py)
  the home Piwigo        /api/piwigo/albums, /api/piwigo/pictures (piwigo.py, read-only)
The routes, and why each is the way it is, are in CLAUDE.md. Run it with run_embedded.py.
(Header: Claude Sonnet 5.5, 2026-12-03)
"""
import os
import shutil
import string
from pathlib import Path
from fastapi import FastAPI, HTTPException, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from dotenv import load_dotenv

# Package-relative in source layout (backend.main); flat in dist/ where build_dist.py
# copies main.py and metadata.py side by side. (Claude Opus 5 (1M context), 2026-09-05)
try:
    from .metadata import EMPTY as EMPTY_METADATA, extract_metadata, extract_raw
except ImportError:
    from metadata import EMPTY as EMPTY_METADATA, extract_metadata, extract_raw
try:
    from . import piwigo
except ImportError:
    import piwigo

# Load environment variables from .env file if present
load_dotenv()

app = FastAPI(title="Directory Slideshow API")

# The active image directory is switchable at runtime via POST /api/set-dir so the
# slideshow / caption editor can be pointed at ANY folder without restarting the
# service. SLIDESHOW_IMAGE_DIR is only the initial default. (Claude Opus 4.8, 2026-07-27)
DEFAULT_DIR = Path(os.getenv("SLIDESHOW_IMAGE_DIR", "./images")).resolve()
ACTIVE_DIR = DEFAULT_DIR

SUPPORTED_EXTENSION = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp"}

VALID_TAGS = {"keep", "edit", "delete"}


def _base() -> Path:
    """Current active directory; 404 if it no longer exists."""
    if not ACTIVE_DIR.exists() or not ACTIVE_DIR.is_dir():
        raise HTTPException(status_code=404, detail=f"Directory not found: {ACTIVE_DIR}")
    return ACTIVE_DIR


def _resolve_within(rel: str) -> Path:
    """Resolve a base-relative path and guard against traversal outside the active dir."""
    base = _base()
    target = (base / rel).resolve() if rel else base
    # relative_to, not a string prefix: a drive root like "D:\\" already ends in a separator,
    # so "base + os.sep" would never match. (Claude Sonnet 5.5, 2026-10-07)
    try:
        target.relative_to(base)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid path")
    return target


# --- Active-directory control (Claude Opus 4.8, 2026-07-27) ---

class SetDirRequest(BaseModel):
    path: str

@app.get("/api/config")
async def get_config():
    """Return the currently active directory and the startup default."""
    return {"dir": str(ACTIVE_DIR), "default": str(DEFAULT_DIR), "exists": ACTIVE_DIR.is_dir()}

@app.post("/api/set-dir")
async def set_dir(req: SetDirRequest):
    """Point the slideshow at an arbitrary directory (any absolute/relative path on the host)."""
    global ACTIVE_DIR
    candidate = Path(os.path.expanduser(req.path.strip())).resolve()
    if not candidate.exists() or not candidate.is_dir():
        raise HTTPException(status_code=400, detail=f"Not a directory: {candidate}")
    ACTIVE_DIR = candidate
    return {"ok": True, "dir": str(ACTIVE_DIR)}


@app.get("/api/browse")
async def browse(path: str = ""):
    """List the subfolders of any host directory so the UI can pick one. Empty path = the
    top: the drive letters on Windows, "/" elsewhere. Folders only, no file contents.
    (Claude Sonnet 5.5, 2026-10-07)"""
    drives = []
    if os.name == "nt":
        drives = [f"{c}:\\" for c in string.ascii_uppercase if os.path.isdir(f"{c}:\\")]
        if not path.strip():
            return {"path": "", "parent": None, "dirs": drives, "drives": drives}
    elif not path.strip():
        path = "/"
    p = Path(os.path.expanduser(path.strip())).resolve()
    if not p.is_dir():
        raise HTTPException(status_code=400, detail=f"Not a directory: {p}")
    try:
        dirs = sorted(
            (d.name for d in p.iterdir() if not d.name.startswith(('.', '$')) and d.is_dir()),
            key=str.lower,
        )
    except OSError as e:   # unreadable folder (permissions): show it empty, don't 500
        dirs = []
    parent = str(p.parent) if p.parent != p else ("" if os.name == "nt" else None)
    return {"path": str(p), "parent": parent, "dirs": dirs, "drives": drives}


# --- Triage tagging (Claude Sonnet 4.6, 2026-06-29; base made dynamic 2026-07-27) ---

class TagRequest(BaseModel):
    filename: str
    tag: str

@app.post("/api/tag")
async def tag_image(req: TagRequest):
    """Move image to a subdirectory (keep/edit/delete) or skip. Supports subfolder-relative filenames."""
    if req.tag == "skip":
        return {"ok": True}
    if req.tag not in VALID_TAGS:
        raise HTTPException(status_code=400, detail=f"Invalid tag: {req.tag}")

    src = _resolve_within(req.filename)
    if not src.exists() or not src.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {req.filename}")

    try:
        if req.tag == "delete":
            src.unlink()
            return {"ok": True}

        dest_dir = _base() / req.tag
        dest_dir.mkdir(exist_ok=True)
        shutil.move(str(src), str(dest_dir / src.name))
    except PermissionError as e:
        # e.g. ComfyUI's root-owned output on .50 (Claude Opus 5.5, 2026-10-26)
        raise HTTPException(status_code=403, detail=f"Permission denied: {e.filename}")
    return {"ok": True}


@app.get("/api/folders")
async def list_folders():
    """Return base-relative subfolders that actually contain images, recursively, so a
    root like the datasets dir surfaces nested paths such as 'body_male/images'.
    "" (root) is included only if it holds images directly. (Claude Opus 4.8, 2026-07-27)"""
    base = _base()
    try:
        img_dirs = []
        for root, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if not d.startswith('.'))
            if any(Path(f).suffix.lower() in SUPPORTED_EXTENSION for f in files):
                rel = "" if Path(root) == base else str(Path(root).relative_to(base))
                img_dirs.append(rel)
            if len(img_dirs) >= 1000:  # safety cap for pathological trees
                break
        # root first, then the rest sorted
        rest = sorted(d for d in img_dirs if d)
        return ([""] if "" in img_dirs else []) + rest
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/images")
async def list_images(folder: str = ""):
    """Returns a sorted list of image filenames in the active directory (or a subfolder)."""
    target = _resolve_within(folder)
    if not target.exists() or not target.is_dir():
        raise HTTPException(status_code=404, detail=f"Directory not found: {target}")
    try:
        files = [
            f.name for f in target.iterdir()
            if f.is_file() and f.suffix.lower() in SUPPORTED_EXTENSION
        ]
        return sorted(files)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/image")
async def serve_image(rel: str):
    """Serve a single image file from within the active directory (replaces the fixed
    /images StaticFiles mount, since the base directory is now dynamic)."""
    target = _resolve_within(rel)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    return FileResponse(str(target), headers={"Cache-Control": "no-cache"})


# --- Caption editor: sidecar .txt read/write for LoRA-style datasets (Claude Opus 4.8, 2026-07-27) ---

class CaptionSaveRequest(BaseModel):
    filename: str   # base-relative, e.g. "body_male/images/ComfyUI_0000.png" or "ComfyUI_0000.png"
    caption: str

def _caption_path_for(filename: str) -> Path:
    """Resolve the sidecar .txt path (same basename, .txt) for an image, guarding traversal."""
    img = _resolve_within(filename)
    return img.with_suffix(".txt")

@app.get("/api/caption")
async def get_caption(filename: str):
    """Return the sidecar .txt caption for an image ('' if there is no caption file yet)."""
    txt = _caption_path_for(filename)
    if txt.exists() and txt.is_file():
        try:
            return {"caption": txt.read_text(encoding="utf-8"), "exists": True}
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))
    return {"caption": "", "exists": False}

@app.post("/api/caption")
async def save_caption(req: CaptionSaveRequest):
    """Overwrite (or create) the sidecar .txt caption next to the image, in place."""
    txt = _caption_path_for(req.filename)
    if not txt.parent.exists() or not txt.parent.is_dir():
        raise HTTPException(status_code=404, detail="Folder not found")
    try:
        txt.write_text(req.caption, encoding="utf-8")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    return {"ok": True, "file": txt.name}


# --- ComfyUI / A1111 generation metadata (Claude Opus 5 (1M context), 2026-09-05) ---

@app.get("/api/metadata")
async def get_metadata(rel: str):
    """Generation settings embedded in the image: model, seed, steps, cfg, sampler,
    scheduler, size, LoRAs, and the positive/negative prompt. Always 200 — an image
    with no embedded metadata returns the same shape with available=false, so the UI
    can render a 'no metadata' state without treating it as an error."""
    target = _resolve_within(rel)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    try:
        return extract_metadata(target)
    except Exception as e:
        # A malformed/unknown container should never break navigation.
        return dict(EMPTY_METADATA, error=str(e))


@app.get("/api/metadata/raw")
async def get_metadata_raw(rel: str):
    """The unparsed embedded blobs (ComfyUI `prompt`/`workflow` JSON, A1111
    `parameters`, …) for the popup's copy-raw action. Kept off /api/metadata because
    a full workflow graph is often hundreds of KB and would slow every navigation."""
    target = _resolve_within(rel)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    try:
        return {"raw": extract_raw(target)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# --- Piwigo as a picture source, read-only (DS-4; Claude Sonnet 5.5, 2026-12-02) ---
# Both answer 200 with an "error" when Piwigo is off or unreachable, so a folder slideshow never breaks over it.
# Blocking urllib calls, so plain `def`: FastAPI runs them in its thread pool.

@app.get("/api/piwigo/albums")
def piwigo_albums():
    if not piwigo.enabled():
        return {"enabled": False, "albums": []}
    try:
        return {"enabled": True, "url": piwigo.PIWIGO_URL, "albums": piwigo.list_albums()}
    except piwigo.PiwigoError as e:
        return {"enabled": True, "url": piwigo.PIWIGO_URL, "albums": [], "error": str(e)}


@app.get("/api/piwigo/pictures")
def piwigo_pictures(album: int):
    if not piwigo.enabled():
        return {"enabled": False, "pictures": []}
    try:
        return {"enabled": True, "album": album, "pictures": piwigo.album_pictures(album)}
    except piwigo.PiwigoError as e:
        return {"enabled": True, "album": album, "pictures": [], "error": str(e)}


# --- Frontend serving ---

_frontend_dir = Path(__file__).parent

@app.get("/")
async def serve_index():
    # Read and return HTML directly so StaticFiles mount can't intercept and strip headers (Claude Sonnet 4.6, 2026-06-15)
    content = (_frontend_dir / "index.html").read_text()
    return Response(content=content, media_type="text/html", headers={
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
    })

# Serve the frontend — must be last so /api/ routes take priority (Claude Sonnet 4.6, 2026-06-12)
app.mount("/", StaticFiles(directory=str(_frontend_dir), html=True), name="frontend")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
