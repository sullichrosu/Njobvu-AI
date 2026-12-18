#!/usr/bin/env python3
"""Runs a pre-processing pipeline (OpenCV) against every image in a project.

Invoked by routes/api/v2/preprocessing.js's /apply endpoint as:

    python run_pipeline.py --images <dir> --manifest <manifest.json> --output <dir> [--status <status.json>]

The manifest is `{"steps": [{"type", "order", "params", "scriptPath"?}]}` -
already filtered to enabled steps and sorted by order. Custom steps point at
an uploaded script that exposes `def process(img): -> img` (img is a
cv2/numpy BGR array), loaded dynamically via importlib. A custom step may also
carry `pythonPath`; it then runs in a custom_step_worker.py subprocess started
with that interpreter instead of in this process.
"""
import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

import cv2
import numpy as np


def num(params, key, default):
    """params[key] as a float, or `default` when missing, null, non-numeric or non-finite.

    The web UI used to send null for an emptied number box; routes/api/v2/preprocessing.js
    now normalizes params, but a manifest from an older row must not crash the whole job."""
    value = params.get(key, default)
    if isinstance(value, bool):
        return float(default)
    try:
        value = float(value)
    except (TypeError, ValueError):
        return float(default)
    return value if np.isfinite(value) else float(default)


def inum(params, key, default):
    return int(round(num(params, key, default)))


def flag(params, key, default=False):
    value = params.get(key, default)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def apply_illumination_normalization(img, params):
    method = params.get("method", "clahe")
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if len(img.shape) == 3 else img

    if method == "histogram_equalization":
        normalized = cv2.equalizeHist(gray)
    else:
        clip_limit = num(params, "clipLimit", 2.0)
        tile_grid_size = max(1, inum(params, "tileGridSize", 8))
        clahe = cv2.createCLAHE(clipLimit=clip_limit, tileGridSize=(tile_grid_size, tile_grid_size))
        normalized = clahe.apply(gray)

    return cv2.cvtColor(normalized, cv2.COLOR_GRAY2BGR)


INTERPOLATIONS = {
    "linear": cv2.INTER_LINEAR,
    "nearest": cv2.INTER_NEAREST,
    "cubic": cv2.INTER_CUBIC,
}


def apply_resize(img, params):
    width = max(1, inum(params, "width", 640))
    height = max(1, inum(params, "height", 640))
    interpolation = INTERPOLATIONS.get(params.get("interpolation"), cv2.INTER_LINEAR)

    if flag(params, "keepAspectRatio"):
        h, w = img.shape[:2]
        scale = min(width / w, height / h)
        target = (max(1, int(w * scale)), max(1, int(h * scale)))
        return cv2.resize(img, target, interpolation=interpolation)

    return cv2.resize(img, (width, height), interpolation=interpolation)


def rotation_matrix(h, w, params):
    """2x3 affine (source px -> output px) and output (width, height) for a rotate step."""
    angle = num(params, "angle", 0)
    center = (w / 2, h / 2)
    matrix = cv2.getRotationMatrix2D(center, angle, 1.0)

    if flag(params, "expand"):
        cos = abs(matrix[0, 0])
        sin = abs(matrix[0, 1])
        new_w = int((h * sin) + (w * cos))
        new_h = int((h * cos) + (w * sin))
        matrix[0, 2] += (new_w / 2) - center[0]
        matrix[1, 2] += (new_h / 2) - center[1]
        return matrix, (new_w, new_h)

    return matrix, (w, h)


def apply_rotate(img, params):
    h, w = img.shape[:2]
    matrix, size = rotation_matrix(h, w, params)
    return cv2.warpAffine(img, matrix, size)


def crop_box(h, w, params):
    top = num(params, "top", 0)
    bottom = num(params, "bottom", 0)
    left = num(params, "left", 0)
    right = num(params, "right", 0)

    y0 = int(h * top / 100)
    y1 = h - int(h * bottom / 100)
    x0 = int(w * left / 100)
    x1 = w - int(w * right / 100)

    y0, y1 = max(0, y0), max(y0 + 1, y1)
    x0, x1 = max(0, x0), max(x0 + 1, x1)
    return x0, y0, x1, y1


def apply_crop(img, params):
    h, w = img.shape[:2]
    x0, y0, x1, y1 = crop_box(h, w, params)
    return img[y0:y1, x0:x1]


PAD_MODES = {
    "constant": cv2.BORDER_CONSTANT,
    "reflect": cv2.BORDER_REFLECT,
    "replicate": cv2.BORDER_REPLICATE,
}


def hex_to_bgr(value):
    """Parses the UI's `<input type="color">` value ("#rrggbb") into a
    cv2-ordered (B, G, R) tuple. Falls back to black for anything else
    (an [r, g, b] array, missing/malformed input, etc.)."""
    if isinstance(value, str) and len(value) == 7 and value.startswith("#"):
        r = int(value[1:3], 16)
        g = int(value[3:5], 16)
        b = int(value[5:7], 16)
        return (b, g, r)

    if isinstance(value, (list, tuple)) and len(value) == 3:
        return tuple(value)

    return (0, 0, 0)


def apply_pad(img, params):
    top = max(0, inum(params, "top", 0))
    bottom = max(0, inum(params, "bottom", 0))
    left = max(0, inum(params, "left", 0))
    right = max(0, inum(params, "right", 0))
    mode = PAD_MODES.get(params.get("mode"), cv2.BORDER_CONSTANT)
    color = hex_to_bgr(params.get("color"))

    return cv2.copyMakeBorder(img, top, bottom, left, right, mode, value=color)


def apply_noise(img, params):
    amount = num(params, "amount", 0.05)

    if params.get("type") == "salt_pepper":
        noisy = img.copy()
        num_pixels = int(amount * img.shape[0] * img.shape[1])

        ys = np.random.randint(0, img.shape[0], num_pixels // 2)
        xs = np.random.randint(0, img.shape[1], num_pixels // 2)
        noisy[ys, xs] = 255

        ys = np.random.randint(0, img.shape[0], num_pixels // 2)
        xs = np.random.randint(0, img.shape[1], num_pixels // 2)
        noisy[ys, xs] = 0

        return noisy

    sigma = amount * 255
    gauss = np.random.normal(0, sigma, img.shape).astype(np.float32)
    return np.clip(img.astype(np.float32) + gauss, 0, 255).astype(np.uint8)


BUILTIN_STEPS = {
    "illumination_normalization": apply_illumination_normalization,
    "resize": apply_resize,
    "rotate": apply_rotate,
    "crop": apply_crop,
    "pad": apply_pad,
    "noise": apply_noise,
}


def run_custom_script(script_path, img):
    spec = importlib.util.spec_from_file_location("custom_step", script_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.process(img)


WORKER_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "custom_step_worker.py")


class ExternalStepWorkers:
    """Keeps one custom_step_worker.py subprocess per (script, interpreter) pair.

    Images travel as lossless PNG temp files, so the worker's interpreter only
    needs cv2/numpy, never this process's modules. stderr goes to a file (not a
    pipe) so a chatty script can never block on a full buffer.
    """

    def __init__(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="njobvu-preprocess-")
        self.workers = {}

    def _worker(self, script_path, python_path):
        key = (script_path, python_path)
        entry = self.workers.get(key)
        if entry is None or entry["proc"].poll() is not None:
            err_path = os.path.join(self.tmp_dir, f"worker-{len(self.workers)}.err")
            err_file = open(err_path, "w")
            proc = subprocess.Popen(
                [python_path, WORKER_PATH, "--script", script_path],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=err_file,
                text=True,
            )
            entry = {"proc": proc, "err_path": err_path, "err_file": err_file}
            self.workers[key] = entry
        return entry

    def _error_tail(self, entry):
        entry["err_file"].flush()
        with open(entry["err_path"], "r") as f:
            return f.read()[-2000:]

    def run(self, script_path, python_path, img):
        entry = self._worker(script_path, python_path)
        proc = entry["proc"]
        in_path = os.path.join(self.tmp_dir, "in.png")
        out_path = os.path.join(self.tmp_dir, "out.png")
        cv2.imwrite(in_path, img)

        try:
            proc.stdin.write(json.dumps({"input": in_path, "output": out_path}) + "\n")
            proc.stdin.flush()
        except (BrokenPipeError, OSError):
            pass
        line = proc.stdout.readline()

        if not line:
            code = proc.wait()
            raise RuntimeError(
                f"custom script worker ({python_path}) exited with code {code}\n{self._error_tail(entry)}"
            )
        reply = json.loads(line)
        if not reply.get("ok"):
            raise RuntimeError(f"custom script failed: {reply.get('error')}\n{self._error_tail(entry)}")

        result = cv2.imread(out_path)
        if result is None:
            raise RuntimeError("custom script worker produced no readable output image")
        return result

    def close(self):
        for entry in self.workers.values():
            try:
                entry["proc"].stdin.close()
                entry["proc"].wait(timeout=10)
            except Exception:
                entry["proc"].kill()
                entry["proc"].wait()
            entry["proc"].stdout.close()
            entry["err_file"].close()
        self.workers = {}
        shutil.rmtree(self.tmp_dir, ignore_errors=True)


def step_transform(step, params, before_shape, after_shape):
    """3x3 affine mapping the step's input pixel coordinates to its output's.

    Steps that do not move pixels return the identity. A custom step is assumed
    not to move content either, apart from a plain rescale if it changed the
    image size.
    """
    bh, bw = before_shape[:2]
    ah, aw = after_shape[:2]
    step_type = step.get("type")
    m = np.eye(3)

    if step_type == "crop":
        x0, y0, _, _ = crop_box(bh, bw, params)
        m[0, 2], m[1, 2] = -x0, -y0
    elif step_type == "pad":
        m[0, 2], m[1, 2] = max(0, inum(params, "left", 0)), max(0, inum(params, "top", 0))
    elif step_type == "rotate":
        m[:2, :] = rotation_matrix(bh, bw, params)[0]
    elif (bh, bw) != (ah, aw):  # resize, or a custom step that rescaled
        m[0, 0], m[1, 1] = aw / bw, ah / bh

    return m


def process_image(img, steps, external=None):
    """Runs every step; returns (image, 3x3 affine from original to final pixel coordinates)."""
    transform = np.eye(3)
    for step in steps:
        step_type = step.get("type")
        before = img.shape

        if step_type == "custom":
            script_path = step.get("scriptPath")
            if script_path:
                python_path = step.get("pythonPath")
                if python_path and external is not None:
                    img = external.run(script_path, python_path, img)
                else:
                    img = run_custom_script(script_path, img)
                transform = step_transform(step, {}, before, img.shape) @ transform
            continue

        handler = BUILTIN_STEPS.get(step_type)
        if handler:
            params = step.get("params") or {}
            img = handler(img, params)
            transform = step_transform(step, params, before, img.shape) @ transform

    return img, transform


TRANSFORMS_FILE = "transforms.json"


IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"}


def list_images(images_dir):
    """Image files in the directory (not label .txt files or macOS "._" files).

    Ones cv2 still cannot decode count as skipped."""
    return [
        name
        for name in sorted(os.listdir(images_dir))
        if not name.startswith(".")
        and os.path.splitext(name)[1].lower() in IMAGE_EXTENSIONS
        and os.path.isfile(os.path.join(images_dir, name))
    ]


def write_status(status_path, **fields):
    """Atomically replaces the job status file the web UI polls for its progress bar."""
    if not status_path:
        return
    tmp_path = status_path + ".tmp"
    with open(tmp_path, "w") as f:
        json.dump(fields, f)
    os.replace(tmp_path, status_path)


def main():
    parser = argparse.ArgumentParser(description="Apply a pre-processing pipeline to a project's images.")
    parser.add_argument("--images", required=True, help="Directory of source images")
    parser.add_argument("--manifest", required=True, help="Pipeline manifest JSON path")
    parser.add_argument("--output", required=True, help="Directory to write processed images to")
    parser.add_argument("--status", help="Optional path of a JSON file updated with job progress")
    args = parser.parse_args()

    with open(args.manifest, "r") as manifest_file:
        manifest = json.load(manifest_file)

    steps = sorted(manifest.get("steps", []), key=lambda step: step.get("order", 0))

    os.makedirs(args.output, exist_ok=True)

    names = list_images(args.images)
    total = len(names)
    processed = 0
    skipped = 0
    write_status(args.status, state="running", total=total, processed=0, skipped=0)

    # Where each original pixel landed, so labels can be remapped at training time.
    transforms = {}

    external = ExternalStepWorkers()
    try:
        for name in names:
            img = cv2.imread(os.path.join(args.images, name))
            if img is None:
                skipped += 1
            else:
                src_h, src_w = img.shape[:2]
                img, transform = process_image(img, steps, external)
                cv2.imwrite(os.path.join(args.output, name), img)
                transforms[name] = {
                    "matrix": transform[:2, :].flatten().tolist(),
                    "srcWidth": src_w,
                    "srcHeight": src_h,
                    "width": img.shape[1],
                    "height": img.shape[0],
                }
                processed += 1
            write_status(args.status, state="running", total=total, processed=processed, skipped=skipped)
    finally:
        external.close()

    with open(os.path.join(args.output, TRANSFORMS_FILE), "w") as f:
        json.dump(transforms, f)

    write_status(args.status, state="completed", total=total, processed=processed, skipped=skipped)
    print(f"Processed {processed} image(s)")


if __name__ == "__main__":
    main()
