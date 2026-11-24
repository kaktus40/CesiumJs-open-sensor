#!/usr/bin/env python3
"""Localise spatialement la divergence entre deux captures G4.

Outil de diagnostic en lecture seule : il ne modifie ni la production, ni le
protocole G4, ni les rapports de campagne. Il produit un rapport JSON avec des
profiles ligne/colonne, une grille de régions et les bandes les plus touchées.

Usage :
  python3 scripts/analyze-g4-pixel-diff.py \
    --set officiel REF.png CAND.png \
    --set complementaire REF2.png CAND2.png \
    --output docs/performance/runs/g4-pixel-diff-localization.json
"""

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

CHANGED_CHANNEL_THRESHOLD = 10


def load_rgb(path):
    with Image.open(path) as image:
        return np.asarray(image.convert("RGB"), dtype=np.int16)


def contiguous_runs(mask):
    runs = []
    start = None
    for index, value in enumerate(mask):
        if value and start is None:
            start = index
        elif not value and start is not None:
            runs.append((start, index - 1))
            start = None
    if start is not None:
        runs.append((start, len(mask) - 1))
    return runs


def describe(changed, diff):
    height, width = changed.shape
    row_fraction = changed.mean(axis=1) * 100.0
    column_fraction = changed.mean(axis=0) * 100.0
    band_runs = contiguous_runs(row_fraction > 50.0)
    bands = []
    for start, end in band_runs:
        band = changed[start : end + 1, :]
        bands.append(
            {
                "startY": start,
                "endY": end,
                "height": end - start + 1,
                "changedPercentInBand": round(float(band.mean() * 100.0), 4),
                "shareOfAllChangedPixelsPercent": round(
                    float(band.sum() / changed.sum() * 100.0), 4
                )
                if changed.sum()
                else 0.0,
            }
        )
    bands.sort(key=lambda item: item["height"], reverse=True)

    grid = []
    for row_index, (row_start, row_end) in enumerate(
        ((0, height // 3), (height // 3, 2 * height // 3), (2 * height // 3, height))
    ):
        for column_index, (column_start, column_end) in enumerate(
            ((0, width // 3), (width // 3, 2 * width // 3), (2 * width // 3, width))
        ):
            region = changed[row_start:row_end, column_start:column_end]
            region_diff = diff[row_start:row_end, column_start:column_end]
            grid.append(
                {
                    "row": row_index,
                    "column": column_index,
                    "changedPercent": round(float(region.mean() * 100.0), 4),
                    "meanAbsoluteDifference": round(float(region_diff.mean()), 4),
                }
            )

    coordinates = np.argwhere(changed)
    bounding_box = None
    if coordinates.size:
        bounding_box = {
            "minX": int(coordinates[:, 1].min()),
            "minY": int(coordinates[:, 0].min()),
            "maxX": int(coordinates[:, 1].max()),
            "maxY": int(coordinates[:, 0].max()),
        }

    mse = float(np.square(diff.astype(np.float64)).mean())
    psnr_db = 10.0 * np.log10(255.0 * 255.0 / mse) if mse > 0 else None

    return {
        "width": width,
        "height": height,
        "changedPixelThreshold": CHANGED_CHANNEL_THRESHOLD,
        "changedPixels": int(changed.sum()),
        "changedPercent": round(float(changed.mean() * 100.0), 4),
        "meanAbsoluteDifference": round(float(diff.mean()), 4),
        "maximumChannelDifference": int(diff.max()),
        "psnrDb": round(float(psnr_db), 6) if psnr_db is not None else None,
        "boundingBox": bounding_box,
        "rowProfile": {
            "sampledRows": height,
            "changedPercentPerRow": [round(float(value), 4) for value in row_fraction],
            "maximumChangedPercent": round(float(row_fraction.max()), 4),
            "maximumChangedRow": int(row_fraction.argmax()),
        },
        "columnProfile": {
            "sampledColumns": width,
            "changedPercentPerColumn": [
                round(float(value), 4) for value in column_fraction
            ],
            "maximumChangedPercent": round(float(column_fraction.max()), 4),
            "maximumChangedColumn": int(column_fraction.argmax()),
        },
        "bandsWithMoreThanHalfRowChanged": bands[:10],
        "grid3x3": grid,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--set",
        action="append",
        nargs=3,
        metavar=("LABEL", "REFERENCE", "CANDIDATE"),
        required=True,
        help="jeu d'images à comparer, répétable",
    )
    parser.add_argument("--output", required=True, help="rapport JSON à écrire")
    arguments = parser.parse_args()

    report = {
        "recordedAt": datetime.now(timezone.utc).isoformat(),
        "source": "scripts/analyze-g4-pixel-diff.py",
        "scope": "diagnostic en lecture seule — non décisionnel",
        "method": "différence canal par canal sur RGB ; pixel éloigné si au moins un canal dépasse 10/255",
        "sets": {},
    }

    for label, reference_path, candidate_path in arguments.set:
        reference = load_rgb(Path(reference_path))
        candidate = load_rgb(Path(candidate_path))
        if reference.shape != candidate.shape:
            raise ValueError(
                f"Dimensions différentes pour {label} : "
                f"{reference.shape} contre {candidate.shape}"
            )
        diff = np.abs(reference - candidate)
        changed = np.any(diff > CHANGED_CHANNEL_THRESHOLD, axis=2)
        report["sets"][label] = {
            "reference": str(reference_path),
            "candidate": str(candidate_path),
            **describe(changed, diff),
        }

    output = Path(arguments.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(f"Rapport : {output}")
    for label, content in report["sets"].items():
        print(
            f"{label} : {content['changedPercent']} % éloignés, "
            f"PSNR {content['psnrDb']} dB, "
            f"bandes >50 % de ligne : {len(content['bandsWithMoreThanHalfRowChanged'])}"
        )


if __name__ == "__main__":
    main()
