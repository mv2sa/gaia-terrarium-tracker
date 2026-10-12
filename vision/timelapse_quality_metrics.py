"""Timelapse frame-quality measurements on the canonical raster.

Computes focus variance, detail score (mean absolute Laplacian for global edge
energy/acuity), HSV saturation mean (0-255), mean brightness (0-255),
underexposed pixel percentage, and condensation percentage. The full analyzer is
retired separately; its focus expression should use this leaf if image_quality
is retained during integration. Classification uses the unrounded variance,
not the display metric.
"""

import cv2
import numpy as np


def focus_variance(gray):
    """Raw focus primitive, also suitable for the legacy analyzer's shared leaf."""
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def measure_raster(pixels):
    """Return only the retained timelapse measurements and raw focus decision."""
    gray = cv2.cvtColor(pixels, cv2.COLOR_BGR2GRAY)
    lap = cv2.Laplacian(gray, cv2.CV_64F)
    focus = float(lap.var())
    detail = float(np.abs(lap).mean())
    hsv = cv2.cvtColor(pixels, cv2.COLOR_BGR2HSV)
    saturation = float(hsv[:, :, 1].mean())
    brightness = float(gray.mean())
    h, w = gray.shape
    whole = float(np.mean(gray >= 245) * 100)
    if h >= 4 and w >= 4:
        bottom_third = float(np.mean(gray[2 * h // 3:, :] >= 245) * 100)
        corners = float(max(
            np.mean(gray[3 * h // 4:, :w // 4] >= 245),
            np.mean(gray[3 * h // 4:, 3 * w // 4:] >= 245)
        ) * 100)
    else:
        bottom_third = whole
        corners = whole
    condensation = min(100.0, max(whole, bottom_third * 1.8, corners * 2.5))
    return {
        "brightness_mean": round(brightness, 4),
        "condensation_pct": round(condensation, 4),
        "detail_score": round(detail, 4),
        "focus_score": round(focus, 4),
        "saturation_mean": round(saturation, 4),
        "underexposed_pixel_pct": round(float(np.mean(gray < 40) * 100), 4),
    }, focus < 25.0
