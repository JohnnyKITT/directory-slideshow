"""Generation-metadata extraction for slideshow images.

Reads whatever a generator embedded in the file (ComfyUI's API-format `prompt`
JSON, its UI `workflow` JSON, or an A1111-style `parameters` string) and boils it
down to the handful of settings worth showing under an image: model, seed, steps,
cfg, sampler, scheduler, size, LoRAs, and the positive/negative prompt.

Pure stdlib on purpose. The dist venv is rebuilt from requirements.txt on every
deploy, so pulling in Pillow just to read a tEXt chunk would be a poor trade;
PNG/JPEG/WebP metadata containers are simple enough to walk directly.

Nothing here whitelists node class names. Real workflows on this system use nodes
like `CheckpointLoaderAdvancedDisTorch2MultiGPU`, so sampler/checkpoint/LoRA
detection is by input *shape* (a node carrying `steps` + `cfg` is a sampler; a
string ending in `.safetensors` is a model) rather than by class_type.

(Claude Opus 5 (1M context), 2026-09-05)
"""

import json
import re
import struct
import zlib
from pathlib import Path

MODEL_EXTENSIONS = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".sft", ".gguf", ".onnx")

# Inputs that are plainly generation parameters, never prose — keeps the prompt
# walker from scooping up sampler names and filenames as prompt text.
NON_PROSE_KEYS = {
    "sampler_name", "scheduler", "ckpt_name", "vae_name", "clip_name", "clip_name1",
    "clip_name2", "unet_name", "lora_name", "control_net_name", "model_name",
    "upscale_model", "image", "filename_prefix", "type", "device", "weight_dtype",
    "precision", "add_noise", "return_with_leftover_noise", "preset", "format",
    "swap_model", "facedetection", "face_restore_model", "style", "quantization",
}

# Input names that hold prompt text in the wild (CLIPTextEncode, string primitives,
# concat/wildcard nodes, …). Anything else is only taken when it reads like prose.
PROSE_KEYS = {
    "text", "text_g", "text_l", "string", "value", "prompt", "positive", "negative",
    "text_a", "text_b", "text_c", "text_d", "wildcard_text", "populated_text",
    "text_positive", "text_negative", "string_a", "string_b", "caption",
}

MAX_HEADER_BYTES = 32 * 1024 * 1024  # refuse pathological metadata blobs


# --------------------------------------------------------------------------
# Container readers: pull raw key -> text pairs out of the file
# --------------------------------------------------------------------------

def _read_png_text(fh) -> dict:
    """Collect tEXt/zTXt/iTXt chunks up to the first IDAT (metadata always precedes it)."""
    out = {}
    fh.seek(8)  # past the 8-byte signature
    while True:
        head = fh.read(8)
        if len(head) < 8:
            break
        length, ctype = struct.unpack(">I4s", head)
        if length > MAX_HEADER_BYTES:
            break
        if ctype in (b"IDAT", b"IEND"):
            break
        if ctype in (b"tEXt", b"zTXt", b"iTXt"):
            data = fh.read(length)
            try:
                key, value = _decode_png_text_chunk(ctype, data)
                if key and value:
                    out[key] = value
            except Exception:
                pass
        else:
            fh.seek(length, 1)
        fh.seek(4, 1)  # CRC
    return out


def _decode_png_text_chunk(ctype: bytes, data: bytes):
    keyword, rest = data.split(b"\x00", 1)
    key = keyword.decode("latin-1")
    if ctype == b"tEXt":
        return key, rest.decode("utf-8", "replace")
    if ctype == b"zTXt":
        # rest = compression_method(1) + zlib stream
        return key, zlib.decompress(rest[1:]).decode("utf-8", "replace")
    # iTXt: compression_flag(1) compression_method(1) lang\0 translated\0 text
    compressed = rest[0] == 1
    rest = rest[2:]
    _lang, rest = rest.split(b"\x00", 1)
    _translated, text = rest.split(b"\x00", 1)
    if compressed:
        text = zlib.decompress(text)
    return key, text.decode("utf-8", "replace")


def _read_exif_text(tiff: bytes) -> dict:
    """Pull ImageDescription / UserComment out of a TIFF header (the guts of an EXIF blob)."""
    out = {}
    if len(tiff) < 8:
        return out
    endian = "<" if tiff[:2] == b"II" else ">" if tiff[:2] == b"MM" else None
    if endian is None:
        return out

    def u16(off):
        return struct.unpack(endian + "H", tiff[off:off + 2])[0]

    def u32(off):
        return struct.unpack(endian + "I", tiff[off:off + 4])[0]

    def read_ifd(offset, depth=0):
        if depth > 2 or offset <= 0 or offset + 2 > len(tiff):
            return
        count = u16(offset)
        for i in range(count):
            entry = offset + 2 + i * 12
            if entry + 12 > len(tiff):
                return
            tag = u16(entry)
            typ = u16(entry + 2)
            n = u32(entry + 4)
            if tag == 0x8769:  # ExifIFD pointer
                read_ifd(u32(entry + 8), depth + 1)
                continue
            if tag not in (0x010E, 0x9286, 0x9C9C, 0x9C9B):  # description, usercomment, XPTitle-ish
                continue
            size = n * (2 if typ == 3 else 4 if typ in (4, 9) else 1)
            if size <= 4:
                raw = tiff[entry + 8:entry + 8 + size]
            else:
                start = u32(entry + 8)
                raw = tiff[start:start + size]
            text = _decode_exif_value(tag, raw)
            if text:
                out["exif_usercomment" if tag == 0x9286 else "exif_description"] = text

    read_ifd(u32(4))
    return out


def _decode_exif_value(tag: int, raw: bytes) -> str:
    if tag == 0x9286 and len(raw) >= 8:  # UserComment carries an 8-byte charset prefix
        prefix, body = raw[:8], raw[8:]
        if prefix.startswith(b"UNICODE"):
            return body.decode("utf-16-be", "replace").rstrip("\x00").strip()
        return body.decode("utf-8", "replace").rstrip("\x00").strip()
    return raw.decode("utf-8", "replace").rstrip("\x00").strip()


def _read_jpeg_text(fh) -> dict:
    """Walk JPEG markers for the EXIF APP1 segment and any COM comment."""
    out = {}
    fh.seek(2)  # past SOI
    while True:
        marker = fh.read(2)
        if len(marker) < 2 or marker[0] != 0xFF:
            break
        code = marker[1]
        if code in (0xD8, 0xD9) or 0xD0 <= code <= 0xD7:
            continue
        if code == 0xDA:  # start of scan — image data follows, stop
            break
        size_bytes = fh.read(2)
        if len(size_bytes) < 2:
            break
        size = struct.unpack(">H", size_bytes)[0] - 2
        if size <= 0 or size > MAX_HEADER_BYTES:
            break
        payload = fh.read(size)
        if code == 0xE1 and payload.startswith(b"Exif\x00\x00"):
            out.update(_read_exif_text(payload[6:]))
        elif code == 0xFE:  # COM
            text = payload.decode("utf-8", "replace").strip("\x00").strip()
            if text:
                out["comment"] = text
    return out


def _read_webp_text(fh) -> dict:
    """Walk RIFF chunks for the EXIF payload."""
    out = {}
    fh.seek(12)  # 'RIFF' + size + 'WEBP'
    while True:
        head = fh.read(8)
        if len(head) < 8:
            break
        ctype, size = struct.unpack("<4sI", head)
        if size > MAX_HEADER_BYTES:
            break
        payload = fh.read(size)
        if size % 2:
            fh.seek(1, 1)  # chunks are padded to even length
        if ctype == b"EXIF":
            if payload.startswith(b"Exif\x00\x00"):
                payload = payload[6:]
            out.update(_read_exif_text(payload))
    return out


def read_embedded_text(path: Path) -> dict:
    """Raw metadata strings keyed by their container key (prompt/workflow/parameters/…)."""
    try:
        with open(path, "rb") as fh:
            sig = fh.read(12)
            if sig.startswith(b"\x89PNG\r\n\x1a\n"):
                return _read_png_text(fh)
            if sig.startswith(b"\xff\xd8"):
                return _read_jpeg_text(fh)
            if sig.startswith(b"RIFF") and sig[8:12] == b"WEBP":
                return _read_webp_text(fh)
    except Exception:
        return {}
    return {}


# --------------------------------------------------------------------------
# ComfyUI API-format graph parsing
# --------------------------------------------------------------------------

def _is_link(v) -> bool:
    """A wired input is [source_node_id, output_index]."""
    return (isinstance(v, list) and len(v) == 2
            and isinstance(v[0], (str, int)) and isinstance(v[1], int))


def _inputs(node) -> dict:
    ins = node.get("inputs")
    return ins if isinstance(ins, dict) else {}


def _is_model_file(v) -> bool:
    return isinstance(v, str) and v.lower().endswith(MODEL_EXTENSIONS)


def _is_sampler_node(node) -> bool:
    ins = _inputs(node)
    return "steps" in ins and "cfg" in ins


def _resolve_scalar(nodes: dict, value, depth: int = 0):
    """Follow a wired input back to whatever literal feeds it (primitive nodes, seed
    generators, …) so `steps` linked from a PrimitiveInt still reports a number."""
    if not _is_link(value):
        return value
    if depth > 8:
        return None
    src = nodes.get(str(value[0]))
    if not src:
        return None
    ins = _inputs(src)
    for key in ("value", "int", "float", "number", "seed", "text", "string"):
        if key in ins:
            return _resolve_scalar(nodes, ins[key], depth + 1)
    for v in ins.values():
        if isinstance(v, (int, float, str)) and not isinstance(v, bool):
            return v
    return None


def _walk_back(nodes: dict, start, visited: set, depth: int = 0):
    """Yield node ids reachable upstream from a wired input, nearest first."""
    if not _is_link(start) or depth > 24:
        return
    nid = str(start[0])
    if nid in visited:
        return
    visited.add(nid)
    node = nodes.get(nid)
    if not node:
        return
    yield nid
    for v in _inputs(node).values():
        yield from _walk_back(nodes, v, visited, depth + 1)


def _looks_like_prose(key: str, value: str) -> bool:
    if not value or not value.strip() or _is_model_file(value):
        return False
    key = key.lower()
    if key in NON_PROSE_KEYS:
        return False
    if key in PROSE_KEYS:
        return True
    # Unknown key: accept only if it reads like a sentence rather than an enum/path.
    return len(value) > 24 and ("," in value or " " in value.strip())


def _collect_prompt_text(nodes: dict, link, visited: set, depth: int = 0) -> list:
    """Gather prose strings upstream of a sampler's positive/negative input, in wiring
    order, so concat chains (Quality + Scene + Prompt) come out reading correctly."""
    if not _is_link(link) or depth > 16:
        return []
    nid = str(link[0])
    if nid in visited:
        return []
    visited.add(nid)
    node = nodes.get(nid)
    if not node:
        return []
    parts = []
    for key, value in _inputs(node).items():
        if _is_link(value):
            parts.extend(_collect_prompt_text(nodes, value, visited, depth + 1))
        elif isinstance(value, str) and _looks_like_prose(key, value):
            parts.append(value.strip())
    return parts


def _join_prompt(parts: list) -> str:
    seen, out = set(), []
    for p in parts:
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return ", ".join(out)


def _primary_sampler(nodes: dict) -> str:
    """The sampler that produced the saved image: walk back from a Save/Preview node
    and take the first sampler found. Falls back to the last sampler in the graph."""
    samplers = [nid for nid, n in nodes.items() if isinstance(n, dict) and _is_sampler_node(n)]
    if not samplers:
        return ""
    save_nodes = [
        nid for nid, n in nodes.items()
        if isinstance(n, dict) and "save" in str(n.get("class_type", "")).lower()
        and "images" in _inputs(n)
    ]
    for nid in save_nodes:
        for up in _walk_back(nodes, _inputs(nodes[nid]).get("images"), set()):
            if up in samplers:
                return up
    # Untraceable: assume the highest-numbered sampler is the latest pass.
    return sorted(samplers, key=lambda s: (int(s) if s.isdigit() else 1 << 30, s))[-1]


def _collect_loras(nodes: dict) -> list:
    """LoRAs from standard loaders plus the rgthree Power Lora Loader dict form."""
    loras, seen = [], set()

    def add(name, strength=None, clip_strength=None, enabled=True):
        if not isinstance(name, str) or not name.strip() or name.lower() in ("none", "null"):
            return
        short = name.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
        if short in seen:
            return
        seen.add(short)
        loras.append({
            "name": short,
            "path": name if short != name else None,
            "strength": strength,
            "clip_strength": clip_strength if clip_strength != strength else None,
            "enabled": bool(enabled),
        })

    for node in nodes.values():
        if not isinstance(node, dict):
            continue
        ins = _inputs(node)
        cls = str(node.get("class_type", "")).lower()
        for key, value in ins.items():
            k = key.lower()
            # rgthree "Power Lora Loader": lora_1 = {on, lora, strength}
            if isinstance(value, dict) and ("lora" in value or "on" in value):
                add(value.get("lora") or value.get("lora_name"),
                    value.get("strength") or value.get("strength_model"),
                    value.get("strengthTwo") or value.get("strength_clip"),
                    value.get("on", True))
            elif "lora" in k and _is_model_file(value):
                add(value,
                    _resolve_scalar(nodes, ins.get("strength_model", ins.get("strength"))),
                    _resolve_scalar(nodes, ins.get("strength_clip")))
            elif "lora" in cls and _is_model_file(value) and "name" in k:
                add(value,
                    _resolve_scalar(nodes, ins.get("strength_model", ins.get("strength"))),
                    _resolve_scalar(nodes, ins.get("strength_clip")))
    return loras


def _collect_models(nodes: dict) -> dict:
    """Bucket every model file referenced in the graph by what the input name says it is."""
    buckets = {}

    def add(bucket, value):
        short = value.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
        buckets.setdefault(bucket, [])
        if short not in buckets[bucket]:
            buckets[bucket].append(short)

    for node in nodes.values():
        if not isinstance(node, dict):
            continue
        for key, value in _inputs(node).items():
            if not _is_model_file(value):
                continue
            k = key.lower()
            if "lora" in k:
                continue
            if "ckpt" in k or "checkpoint" in k:
                add("checkpoint", value)
            elif "unet" in k or "diffusion" in k:
                add("unet", value)
            elif "vae" in k:
                add("vae", value)
            elif "clip" in k or "text_encoder" in k or "t5" in k:
                add("clip", value)
            elif "control" in k:
                add("controlnet", value)
            elif "upscale" in k:
                add("upscale", value)
            elif "style" in k or "ipadapter" in k or "adapter" in k:
                add("adapter", value)
            else:
                add("other", value)
    return buckets


def _find_dimensions(nodes: dict, sampler_id: str):
    """Prefer the latent feeding the primary sampler; otherwise any width/height node."""
    candidates = []
    for nid, node in nodes.items():
        if not isinstance(node, dict):
            continue
        ins = _inputs(node)
        w, h = _resolve_scalar(nodes, ins.get("width")), _resolve_scalar(nodes, ins.get("height"))
        if isinstance(w, (int, float)) and isinstance(h, (int, float)):
            candidates.append((nid, int(w), int(h)))
    if not candidates:
        return None
    if sampler_id and sampler_id in nodes:
        upstream = list(_walk_back(nodes, _inputs(nodes[sampler_id]).get("latent_image"), set()))
        for nid, w, h in candidates:
            if nid in upstream:
                return f"{w}x{h}"
    _nid, w, h = candidates[0]
    return f"{w}x{h}"


def _sampler_fields(nodes: dict, node_id: str) -> dict:
    """Named generation params from one sampler node, links resolved to literals."""
    ins = _inputs(nodes[node_id])
    get = lambda k: _resolve_scalar(nodes, ins.get(k))
    fields = {
        "seed": get("seed") if "seed" in ins else get("noise_seed"),
        "steps": get("steps"),
        "cfg": get("cfg"),
        "sampler": get("sampler_name"),
        "scheduler": get("scheduler"),
        "denoise": get("denoise"),
    }
    return {k: v for k, v in fields.items() if v is not None and v != ""}


def parse_comfy_prompt(nodes: dict) -> dict:
    """Boil a ComfyUI API-format graph down to displayable settings."""
    sampler_id = _primary_sampler(nodes)
    summary = {}
    positive = negative = ""

    if sampler_id:
        ins = _inputs(nodes[sampler_id])
        summary = _sampler_fields(nodes, sampler_id)
        positive = _join_prompt(_collect_prompt_text(nodes, ins.get("positive"), set()))
        negative = _join_prompt(_collect_prompt_text(nodes, ins.get("negative"), set()))

    # A refiner/upscale pass hides the base pass's settings, so keep every sampler for
    # the detail view. The strip shows the final pass; the popup shows the whole chain.
    passes = []
    for nid in sorted((n for n, node in nodes.items()
                       if isinstance(node, dict) and _is_sampler_node(node)),
                      key=lambda s: (int(s) if s.isdigit() else 1 << 30, s)):
        fields = _sampler_fields(nodes, nid)
        if fields:
            title = (nodes[nid].get("_meta") or {}).get("title") or nodes[nid].get("class_type")
            passes.append(dict(fields, node=nid, title=title, primary=(nid == sampler_id)))

    # No sampler (or an unwired one): fall back to any text-encode-ish node in the graph.
    if not positive:
        for node in nodes.values():
            if not isinstance(node, dict):
                continue
            if "cliptextencode" in str(node.get("class_type", "")).lower():
                text = _inputs(node).get("text")
                if isinstance(text, str) and text.strip():
                    positive = text.strip()
                    break

    models = _collect_models(nodes)
    summary["model"] = (models.get("checkpoint") or models.get("unet") or [None])[0]
    summary["size"] = _find_dimensions(nodes, sampler_id)
    if models.get("vae"):
        summary["vae"] = models["vae"][0]

    return {
        "source": "comfyui",
        "summary": {k: v for k, v in summary.items() if v is not None and v != ""},
        "prompt": positive,
        "negative": negative,
        "loras": _collect_loras(nodes),
        "models": models,
        "passes": passes if len(passes) > 1 else [],
    }


# --------------------------------------------------------------------------
# ComfyUI UI-format workflow (fallback when only `workflow` was embedded)
# --------------------------------------------------------------------------

KNOWN_SCHEDULERS = {
    "normal", "karras", "exponential", "sgm_uniform", "simple", "ddim_uniform",
    "beta", "linear_quadratic", "kl_optimal", "aligned", "beta57",
}


def parse_comfy_workflow(wf: dict) -> dict:
    """Best-effort read of the UI workflow format, whose widget values are positional
    and unnamed. Values are identified by type and by the known sampler/scheduler
    vocabularies rather than by position, so it degrades gracefully."""
    nodes = wf.get("nodes") or []
    summary, loras, models = {}, [], {}
    prompts = []

    for node in nodes:
        ntype = str(node.get("type", ""))
        low = ntype.lower()
        widgets = [w for w in (node.get("widgets_values") or []) if w is not None]

        if "sampler" in low and not summary.get("steps"):
            numbers = [w for w in widgets if isinstance(w, (int, float)) and not isinstance(w, bool)]
            strings = [w for w in widgets if isinstance(w, str)]
            scheduler = next((s for s in strings if s.lower() in KNOWN_SCHEDULERS), None)
            sampler = next((s for s in strings
                            if s.lower() not in KNOWN_SCHEDULERS
                            and s.lower() not in ("randomize", "fixed", "increment", "decrement")
                            and not _is_model_file(s)), None)
            if numbers:
                # seed is the large integer; steps/cfg/denoise follow it in every
                # sampler variant, so take them in order once the seed is removed.
                seed = max(numbers, key=abs)
                rest = [n for n in numbers if n is not seed]
                summary["seed"] = int(seed)
                if len(rest) >= 1:
                    summary["steps"] = int(rest[0])
                if len(rest) >= 2:
                    summary["cfg"] = rest[1]
                if len(rest) >= 3:
                    summary["denoise"] = rest[2]
            if sampler:
                summary["sampler"] = sampler
            if scheduler:
                summary["scheduler"] = scheduler

        elif "lora" in low:
            for w in widgets:
                if _is_model_file(w):
                    strengths = [x for x in widgets if isinstance(x, (int, float)) and not isinstance(x, bool)]
                    loras.append({
                        "name": w.rsplit("/", 1)[-1],
                        "path": None,
                        "strength": strengths[0] if strengths else None,
                        "clip_strength": None,
                        "enabled": True,
                    })
                elif isinstance(w, dict) and w.get("lora"):
                    loras.append({
                        "name": str(w["lora"]).rsplit("/", 1)[-1],
                        "path": None,
                        "strength": w.get("strength"),
                        "clip_strength": None,
                        "enabled": bool(w.get("on", True)),
                    })

        elif "checkpoint" in low or "unet" in low or "loader" in low:
            for w in widgets:
                if _is_model_file(w):
                    bucket = "checkpoint" if "checkpoint" in low or "ckpt" in low else "unet" if "unet" in low else "other"
                    models.setdefault(bucket, [])
                    short = w.rsplit("/", 1)[-1]
                    if short not in models[bucket]:
                        models[bucket].append(short)

        elif "emptylatent" in low.replace(" ", "") and not summary.get("size"):
            dims = [w for w in widgets if isinstance(w, (int, float))]
            if len(dims) >= 2:
                summary["size"] = f"{int(dims[0])}x{int(dims[1])}"

        elif "cliptextencode" in low.replace(" ", "") or "primitivestring" in low.replace(" ", ""):
            for w in widgets:
                if isinstance(w, str) and len(w.strip()) > 8:
                    prompts.append((str(node.get("title") or ntype), w.strip()))

    summary["model"] = (models.get("checkpoint") or models.get("unet") or [None])[0]

    # Without link tracing there is no reliable positive/negative split; take the
    # longest negative-looking block as negative and join the rest as positive.
    negative = ""
    positives = []
    for title, text in prompts:
        if "negative" in title.lower() or re.search(r"\b(deformed|disfigured|bad anatomy|watermark|lowres)\b", text, re.I):
            if len(text) > len(negative):
                negative = text
        else:
            positives.append(text)

    return {
        "source": "workflow",
        "summary": {k: v for k, v in summary.items() if v is not None and v != ""},
        "prompt": _join_prompt(positives),
        "negative": negative,
        "loras": loras,
        "models": models,
    }


# --------------------------------------------------------------------------
# A1111 / stable-diffusion.cpp `parameters` string
# --------------------------------------------------------------------------

A1111_KEY_MAP = {
    "steps": "steps",
    "sampler": "sampler",
    "cfg scale": "cfg",
    "seed": "seed",
    "size": "size",
    "model": "model",
    "model hash": "model_hash",
    "vae": "vae",
    "denoising strength": "denoise",
    "schedule type": "scheduler",
    "scheduler": "scheduler",
    "clip skip": "clip_skip",
}


def _split_params(line: str) -> list:
    """Split an A1111 params line on commas that aren't inside quotes."""
    parts, buf, quoted = [], "", False
    for ch in line:
        if ch == '"':
            quoted = not quoted
        if ch == "," and not quoted:
            parts.append(buf)
            buf = ""
        else:
            buf += ch
    if buf.strip():
        parts.append(buf)
    return parts


def parse_a1111(text: str) -> dict:
    """Parse the `positive\\nNegative prompt: …\\nSteps: …` convention."""
    negative = ""
    body = text
    if "Negative prompt:" in text:
        body, after = text.split("Negative prompt:", 1)
        neg_lines = after.split("\n")
        negative = neg_lines[0].strip()
        rest_lines = neg_lines[1:]
    else:
        lines = text.split("\n")
        # The params line is the last one that looks like "Key: value, Key: value"
        rest_lines = [lines[-1]] if len(lines) > 1 and re.search(r"\b(Steps|Sampler|CFG scale|Seed):", lines[-1]) else []
        body = "\n".join(lines[:-1]) if rest_lines else text

    params_line = ""
    for line in rest_lines:
        if re.search(r"\b(Steps|Sampler|CFG scale|Seed|Model):", line):
            params_line = line
            break
    if not params_line and rest_lines:
        params_line = rest_lines[-1]
    # Anything before the params line that followed "Negative prompt:" belongs to it
    if rest_lines and params_line in rest_lines:
        extra_neg = [l for l in rest_lines[:rest_lines.index(params_line)] if l.strip()]
        if extra_neg:
            negative = ", ".join([negative] + extra_neg).strip(", ")

    summary, loras = {}, []
    for part in _split_params(params_line):
        if ":" not in part:
            continue
        key, _, value = part.partition(":")
        key, value = key.strip().lower(), value.strip().strip('"')
        if key in A1111_KEY_MAP:
            mapped = A1111_KEY_MAP[key]
            if mapped in ("steps", "clip_skip", "seed"):
                try:
                    value = int(value)
                except ValueError:
                    pass
            elif mapped in ("cfg", "denoise"):
                try:
                    value = float(value)
                except ValueError:
                    pass
            summary[mapped] = value
        elif key in ("lora hashes", "loras"):
            for item in value.split(","):
                name = item.split(":")[0].strip()
                if name:
                    loras.append({"name": name, "path": None, "strength": None,
                                  "clip_strength": None, "enabled": True})

    for match in re.finditer(r"<lora:([^:>]+)(?::([\d.]+))?", body):
        loras.append({
            "name": match.group(1),
            "path": None,
            "strength": float(match.group(2)) if match.group(2) else None,
            "clip_strength": None,
            "enabled": True,
        })

    models = {"checkpoint": [summary["model"]]} if summary.get("model") else {}
    return {
        "source": "a1111",
        "summary": summary,
        "prompt": body.strip(),
        "negative": negative,
        "loras": loras,
        "models": models,
    }


# --------------------------------------------------------------------------
# Entry point
# --------------------------------------------------------------------------

EMPTY = {
    "available": False, "source": None, "summary": {}, "prompt": "",
    "negative": "", "loras": [], "models": {}, "passes": [], "raw_keys": [],
}


def extract_metadata(path: Path) -> dict:
    """Read one image and return its generation settings (EMPTY-shaped if there are none)."""
    raw = read_embedded_text(path)
    if not raw:
        return dict(EMPTY)

    result = None

    # ComfyUI API-format graph — the richest source, so try it first.
    prompt_json = _load_json(raw.get("prompt"))
    if isinstance(prompt_json, dict) and any(
        isinstance(v, dict) and "class_type" in v for v in prompt_json.values()
    ):
        result = parse_comfy_prompt({k: v for k, v in prompt_json.items() if isinstance(v, dict)})

    if result is None:
        wf_json = _load_json(raw.get("workflow"))
        if isinstance(wf_json, dict) and wf_json.get("nodes"):
            result = parse_comfy_workflow(wf_json)

    if result is None:
        for key in ("parameters", "exif_usercomment", "comment", "exif_description", "Description"):
            text = raw.get(key)
            if isinstance(text, str) and text.strip():
                # Some tools stuff the whole API graph into UserComment.
                embedded = _load_json(text)
                if isinstance(embedded, dict) and any(
                    isinstance(v, dict) and "class_type" in v for v in embedded.values()
                ):
                    result = parse_comfy_prompt({k: v for k, v in embedded.items() if isinstance(v, dict)})
                else:
                    result = parse_a1111(text)
                break

    if result is None:
        return dict(EMPTY, raw_keys=sorted(raw.keys()))

    result["available"] = bool(result["summary"] or result["prompt"] or result["loras"])
    result["raw_keys"] = sorted(raw.keys())
    result.setdefault("passes", [])
    return result


def _load_json(text):
    if not isinstance(text, str) or not text.strip().startswith("{"):
        return None
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        return None


def extract_raw(path: Path) -> dict:
    """The unmodified embedded strings, for the 'copy raw workflow' path in the UI.
    JSON values are pretty-printed so what lands on the clipboard is readable."""
    raw = read_embedded_text(path)
    out = {}
    for key, value in raw.items():
        parsed = _load_json(value)
        out[key] = json.dumps(parsed, indent=2) if parsed is not None else value
    return out
