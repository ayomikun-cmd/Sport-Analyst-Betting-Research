from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from app.analytics.evaluation import PredictionRecord, evaluate_dataset


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Evaluate timestamped, source-attributed prediction records."
    )
    parser.add_argument(
        "dataset",
        type=Path,
        help="UTF-8 JSON file containing an array of prediction records.",
    )
    parser.add_argument("--train-fraction", type=float, default=0.6)
    parser.add_argument("--validation-fraction", type=float, default=0.2)
    parser.add_argument("--calibration-bins", type=int, default=10)
    args = parser.parse_args()

    try:
        payload = json.loads(args.dataset.read_text(encoding="utf-8"))
        if not isinstance(payload, list):
            raise ValueError("Dataset JSON must contain a top-level array.")
        if not all(isinstance(row, dict) for row in payload):
            raise ValueError("Every dataset record must be a JSON object.")
        records = [PredictionRecord.from_mapping(row) for row in payload]
        report = evaluate_dataset(
            records,
            train_fraction=args.train_fraction,
            validation_fraction=args.validation_fraction,
            calibration_bins=args.calibration_bins,
        )
    except (OSError, json.JSONDecodeError, ValueError) as error:
        print(f"Evaluation failed: {error}", file=sys.stderr)
        return 2

    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
