# Directory Slideshow (the Review viewer)

A review tool for folders of images, such as AI image output or training datasets: one picture at a time, with

- a caption editor for sidecar `.txt` files (LoRA-dataset style, saved in place),
- keep / edit / delete / skip keys that move files into `keep/` and `edit/` or delete them,
- the ComfyUI or A1111 generation settings read from the file (model, seed, steps, prompts, LoRAs),
- a slideshow timer, random order, tap zones and swipes, full screen that keeps the screen awake,
- optionally a [Piwigo](https://piwigo.org/) gallery as a read-only source (`PIWIGO_URL`).

## Run it

    python3 -m venv venv && ./venv/bin/pip install -r requirements.txt
    SLIDESHOW_IMAGE_DIR=/path/to/images ./venv/bin/python run_embedded.py --port 4500

Then open `http://localhost:4500`. The folder can be changed from the page. It is a single-user tool for a trusted
network: anyone who can open the page can change, move and delete files in the folder it shows.

Keys: ←/→ step, Space play, r random, f full screen, c captions, i settings strip, p prompt popup, k/e/d/s keep,
edit, delete, skip.

## Credits and licence

MIT, © Andy Kendrick. See `CREDITS.md`.
