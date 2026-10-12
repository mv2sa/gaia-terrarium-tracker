"""Shared test fixtures and synthetic image generators for stabilization tests."""

from __future__ import annotations

import cv2
import numpy as np


def make_textured_image(
    width: int = 640,
    height: int = 480,
    seed: int = 42,
) -> np.ndarray:
    """Generate high-entropy synthetic image with features distributed across grid and quadrants."""
    rng = np.random.default_rng(seed)
    img = (rng.uniform(60, 190, (height, width, 3))).astype(np.uint8)
    img = cv2.GaussianBlur(img, (3, 3), 0)
    for _ in range(150):
        x = int(rng.integers(25, width - 25))
        y = int(rng.integers(25, height - 25))
        r = int(rng.integers(4, 14))
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        cv2.circle(img, (x, y), r, c, -1)
    for _ in range(150):
        x = int(rng.integers(25, width - 25))
        y = int(rng.integers(25, height - 25))
        r = int(rng.integers(5, 18))
        c = tuple(int(v) for v in rng.integers(0, 255, 3))
        cv2.rectangle(img, (x - r, y - r), (x + r, y + r), c, 2)
    # OpenCV drawing builds BGR pixels; the qualification API consumes RGB.
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
