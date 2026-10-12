"""Shared fixtures for TS-00 qualification runner tests."""

from __future__ import annotations

import os

import numpy as np

from scripts.ts00_io import DIR_MODE
from scripts.ts00_video import save_rgb_image


def make_dummy_rgb_frames(count: int = 3, h: int = 64, w: int = 64) -> list[np.ndarray]:
    """Generates synthetic RGB frames with distinctive color and corner markings."""
    frames = []
    for i in range(count):
        img = np.zeros((h, w, 3), dtype=np.uint8)
        img[:, :, 0] = 50 + i * 10
        img[:, :, 1] = 100 + i * 5
        img[:, :, 2] = 150
        img[5 + i * 2 : 25 + i * 2, 5 + i * 2 : 25 + i * 2] = [220, 180, 40]
        frames.append(img)
    return frames


def make_case(case_id: str, expected: str, frame_count: int = 1) -> dict:
    """Builds a minimal synthetic qualification case dictionary."""
    return {
        "id": case_id,
        "split": "tuning",
        "family": "synthetic",
        "expected": expected,
        "frames": make_dummy_rgb_frames(frame_count, 32, 32),
        "timestamps": [float(i) for i in range(frame_count)],
        "source_ids": [f"f{i}" for i in range(frame_count)],
        "width": 32,
        "height": 32,
        "truth": [np.eye(3).tolist() for _ in range(frame_count)],
        "landmarks": [[10.0, 10.0]],
    }


def stage_frames(staging_dir: str, count: int) -> list[str]:
    """Writes count staged frames into a private staging dir and returns their paths."""
    os.makedirs(staging_dir, mode=DIR_MODE, exist_ok=True)
    staged = []
    for idx in range(count):
        p = os.path.join(staging_dir, f"staged_{idx:04d}.png")
        save_rgb_image(p, np.zeros((32, 32, 3), dtype=np.uint8))
        staged.append(p)
    return staged
