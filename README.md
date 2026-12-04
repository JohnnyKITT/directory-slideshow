# Directory Slideshow

**Go through a folder of images fast, and fix their captions on the way.** Built for reviewing AI image output and
preparing LoRA training datasets: one picture at a time, its caption beside it, the settings that made it one key
away, and keep / edit / delete on single keys.

![An image with its generation settings strip and caption editor below it](docs/screenshots/review.jpg)

> 📸 **To add:** a short GIF of triage: K, E and D moving through a folder (`docs/screenshots/triage.gif`).

## What it does

- **Captions, edited in place.** Press **c**: each image's sidecar `.txt` (the kohya / LoRA-dataset convention) opens
  below it. Save with Ctrl+Enter, or just move on: it saves as you go.
- **Triage on single keys.** **k** moves the image to `keep/`, **e** to `edit/`, **d** deletes it, **s** skips.
- **How it was made.** Press **i** for a strip of the settings embedded in the file (model, seed, steps, CFG,
  sampler, scheduler, size, LoRAs), and **p** for the full prompt, negative prompt and every sampler pass, each with a
  Copy button. It reads ComfyUI's prompt and workflow graphs (whatever the node names) and A1111-style parameters,
  from PNG, JPEG and WebP.
- **A slideshow when you want one.** Space plays, **r** shuffles, arrows step.
- **Folders anywhere.** Type a path or browse to one; subfolders with images are listed automatically.
- **Touch friendly.** Tap the left or right third to step, swipe, pinch to zoom; full screen keeps the screen awake.
- **Piwigo, read-only (optional).** Set `PIWIGO_URL` and your Piwigo albums appear beside the folders, with their
  captions shown but never changed.

![The prompt popup with prompt, negative prompt, settings, LoRAs and models](docs/screenshots/prompt.png)

## Get started

You need Python 3.10 or newer.

```sh
python3 -m venv venv
./venv/bin/pip install -r requirements.txt
SLIDESHOW_IMAGE_DIR=/path/to/images ./venv/bin/python run_embedded.py --port 4500
```

Open `http://localhost:4500`. On Windows: `venv\Scripts\pip` and `venv\Scripts\python`, and set
`SLIDESHOW_IMAGE_DIR` with `set` first.

| Setting | |
|---|---|
| `SLIDESHOW_IMAGE_DIR` | the folder shown first (the page can switch to any other) |
| `PIWIGO_URL` | a Piwigo gallery to show read-only, e.g. `http://photos.local`; unset or empty: off |
| `--port` | the port (default 4500) |

**Mind who can reach it.** It's a single-user tool for your own machine or a trusted network: anyone who can open the
page can move and delete files in the folder it shows.

## Keys

| Key | | Key | |
|---|---|---|---|
| ← → | previous / next | **c** | caption editor |
| Space | play / pause | **i** | settings strip |
| **r** | random order | **p** | prompt popup |
| **f** | full screen | **k e d s** | keep, edit, delete, skip |

## How it's built

A small [FastAPI](https://fastapi.tiangolo.com/) server (`main.py`; `metadata.py` reads the embedded settings with
the standard library only; `piwigo.py` is the Piwigo source) and a plain JavaScript page (`index.html`, `script.js`,
`style.css`, plus `core/`, shared with its sibling apps).

**Sibling apps:** [Kitchen Timer](https://github.com/JohnnyKITT/kitchen-timer) ·
[Timer App](https://github.com/JohnnyKITT/timer-app) · [WallFrames](https://github.com/JohnnyKITT/wallframes) ·
[Time Hacker 3000](https://github.com/JohnnyKITT/time-hacker-3000).

## Credits and licence

Server by [FastAPI](https://fastapi.tiangolo.com/) and [Uvicorn](https://www.uvicorn.org/); screen-awake fallback by
[NoSleep.js](https://github.com/richtr/NoSleep.js). Full list in [CREDITS.md](CREDITS.md).

[MIT](LICENSE) © Andy Kendrick. Written with AI help (Anthropic's Claude).
