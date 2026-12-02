"""Read or set the speed on the official client's visible battle HUD."""
from functools import lru_cache
from pathlib import Path
from time import monotonic

import numpy as np
from PIL import Image


_ASSETS = Path(__file__).resolve().parent / "mumu-resources" / "image"
_CENTERS = (974, 1042, 1109, 1176)


@lru_cache(maxsize=None)
def _reference(name):
    with Image.open(_ASSETS / f"battle-speed-{name}.png") as im:
        data = np.array(im.convert("L"), dtype=np.float32)
    height, width = data.shape
    mask = np.ones_like(data, dtype=bool)
    if name in ("single", "double"):
        y, x = np.ogrid[:height, :width]
        mask = np.abs(x - width // 2) + np.abs(y - height // 2) <= 22
    values = data[mask]
    values -= values.mean()
    return height, width, mask, values / np.linalg.norm(values)


def _score(frame, name, x, y):
    height, width, mask, reference = _reference(name)
    area = frame[y-2:y+height+2, x-2:x+width+2]
    windows = np.lib.stride_tricks.sliding_window_view(area, (height, width))
    samples = windows[..., mask].astype(np.float32)
    samples -= samples.mean(axis=-1, keepdims=True)
    norms = np.linalg.norm(samples, axis=-1)
    # A flat or nearly black transition can have the same shape after
    # normalization. Require a readable foreground/background contrast.
    scores = (samples @ reference) / np.maximum(norms, 1)
    return float(np.max(np.where(norms >= 6 * np.sqrt(reference.size), scores, -1)))


def _inspect(frame):
    if frame is None:
        return "unknown", None
    if isinstance(frame, Image.Image):
        image = frame
    else:
        array = np.asarray(frame)
        if array.ndim != 3 or array.shape[2] not in (3, 4) or array.dtype != np.uint8:
            return "unknown", None
        # Maa supplies interleaved BGR(A).
        image = Image.fromarray(array[:, :, 2::-1])
    width, height = image.size
    if height < 450 or abs(width / height - 16 / 9) > 0.015:
        return "unknown", None
    pixels = np.asarray(image.convert("L").resize((1280, 720), Image.Resampling.LANCZOS))
    if (_score(pixels, "enemy", 33, 74) < 0.80 or _score(pixels, "round", 33, 38) < 0.75
            or _score(pixels, "pause", 1235, 29) < 0.80 or _score(pixels, "rules", 584, 207) > 0.83):
        return "unknown", None
    hits = []
    for center in _CENTERS:
        single = _score(pixels, "single", center-17, 30)
        double = _score(pixels, "double", center-17, 30)
        if max(single, double) >= 0.85 and abs(single-double) >= 0.09:
            hits.append(("single" if single > double else "double", center))
    if len(hits) != 1:
        return "unknown", None
    state, center = hits[0]
    return state, (round(center * width / 1280), round(42 * height / 720))


class BattleSpeedGuard:
    """One guard per battle. Leave the account's auto-play setting alone."""
    def __init__(self, clock=monotonic):
        self.clock = clock
        self.previous = None
        self.stable_since = 0
        self.attempts = 0
        self.last_tap = None

    @staticmethod
    def observe(frame):
        return _inspect(frame)[0]

    def step(self, frame, tap):
        """Keep reading after a tap; retry an ignored click on sustained 1×."""
        state, point = _inspect(frame)
        now = self.clock()
        previous = self.previous
        self.previous = (state, point)
        if previous != self.previous:
            self.stable_since = now
            return "single" if state == "single" else "unknown"
        if state == "double":
            self.attempts = 0
            self.last_tap = None
            return "double"
        retry_due = self.last_tap is None or (now - self.last_tap >= 8 and now - self.stable_since >= 4)
        if state == "single" and self.attempts < 2 and retry_due:
            self.attempts += 1
            self.last_tap = now
            tap(*point)
            return "switched"
        return state

    def poll(self, controller):
        """Read a new Maa controller screenshot. Coordinates use its size."""
        job = controller.post_screencap().wait()
        frame = job.get() if job.succeeded else None
        return self.step(frame, lambda x, y: controller.post_click(x, y).wait())
