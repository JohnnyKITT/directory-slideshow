"""Start the viewer: `python run_embedded.py [--port 4500]`, from the repo root or from a built dist/.

SLIDESHOW_IMAGE_DIR is the folder shown first (the systemd units set it); without it, the current directory.
build_dist.py copies this file into dist/ and rewrites its import, since main.py sits beside it there.
(Header: Claude Sonnet 5.5, 2026-12-03)
"""
import argparse
import os
import uvicorn
from pathlib import Path

# Default to CWD only if not already set (allows systemd/env override) (Claude Sonnet 4.6, 2026-06-12)
if "SLIDESHOW_IMAGE_DIR" not in os.environ:
    os.environ["SLIDESHOW_IMAGE_DIR"] = str(Path(".").resolve())

# Ensure we can import from the backend directory
import sys
sys.path.append(str(Path(".").resolve()))

try:
    from main import app
except ImportError as e:
    print(f"Error: Could not import FastAPI app. Ensure you are in the project root (or dist/ for packaged builds).")
    print(f"Details: {e}")
    exit(1)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run embedded slideshow server.")
    parser.add_argument("--port", type=int, default=4500, help="Port to run the server on (default: 4500)")
    args = parser.parse_args()

    print("Starting Embedded Slideshow mode...")
    print(f"Serving images from: {os.environ['SLIDESHOW_IMAGE_DIR']}")
    print(f"Access the slideshow at http://localhost:{args.port}")
    uvicorn.run(app, host="0.0.0.0", port=args.port)
