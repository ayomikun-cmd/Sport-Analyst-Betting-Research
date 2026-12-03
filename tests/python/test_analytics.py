import json
from dataclasses import asdict
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from app.analytics.evaluation import (
    PredictionRecord,
    chronological_split,
    evaluate_dataset,
    evaluate_predictions,
)


def record(
    index: int,
    *,
    probability: float = 0.6,
    market_probability: float = 0.5,
    won: bool | None = None,
    settled_after: timedelta = timedelta(hours=2),
    event_id: str | None = None,
    market_key: str = "match-result",
    outcome_key: str = "home",
) -> PredictionRecord:
    kickoff = datetime(2030, 1, 1, tzinfo=timezone.utc) + timedelta(days=index)
    predicted = kickoff - timedelta(hours=1)
    return PredictionRecord.from_mapping(
        {
            "event_id": event_id or f"event-{index}",
            "market_key": market_key,
            "outcome_key": outcome_key,
            "kickoff_at": kickoff.isoformat(),
            "predicted_at": predicted.isoformat(),
            "settled_at": (kickoff + settled_after).isoformat(),
            "collected_at": (predicted - timedelta(minutes=5)).isoformat(),
            "probability": probability,
            "market_probability": market_probability,
            "won": index % 2 == 0 if won is None else won,
            "model_version": "goals-v1",
            "source_provider": "Example odds archive",
            "source_url": "https://data.example/odds",
            "outcome_source_provider": "Example results archive",
            "outcome_source_url": "https://data.example/results",
        }
    )


class PredictionSchemaTests(unittest.TestCase):
    def test_rejects_bad_probabilities_and_time_order(self):
        valid = {
            "event_id": "event-1",
            "market_key": "match-result",
            "outcome_key": "home",
            "kickoff_at": "2030-01-01T12:00:00Z",
            "predicted_at": "2030-01-01T11:00:00Z",
            "settled_at": "2030-01-01T14:00:00Z",
            "collected_at": "2030-01-01T10:55:00Z",
            "probability": 0.5,
            "market_probability": 0.45,
            "won": True,
            "model_version": "v1",
            "source_provider": "odds",
            "source_url": "https://data.example/odds",
            "outcome_source_provider": "results",
            "outcome_source_url": "https://data.example/results",
        }
        for key, value in [
            ("probability", float("nan")),
            ("market_probability", 1.01),
            ("kickoff_at", "2030-01-01T12:00:00"),
            ("predicted_at", "2030-01-01T12:00:00Z"),
            ("collected_at", "2030-01-01T11:01:00Z"),
            ("outcome_source_url", "javascript:alert(1)"),
            ("source_url", "https://data.example/odds?apiKey=secret"),
        ]:
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    PredictionRecord.from_mapping({**valid, key: value})

    def test_temporal_split_purges_labels_unavailable_at_next_cutoff(self):
        records = [
            record(
                index,
                settled_after=timedelta(days=6) if index == 2 else timedelta(hours=2),
            )
            for index in range(10)
        ]
        split = chronological_split(records)
        train_events = {row.event_id for row in split.train}
        validation_events = {row.event_id for row in split.validation}
        test_events = {row.event_id for row in split.test}

        self.assertFalse(train_events & validation_events)
        self.assertFalse(train_events & test_events)
        self.assertFalse(validation_events & test_events)
        self.assertGreaterEqual(split.purged_events, 1)
        self.assertTrue(
            all(row.settled_at < split.validation_start for row in split.train)
        )
        self.assertTrue(
            all(row.settled_at < split.test_start for row in split.validation)
        )
        self.assertEqual(len(split.train), len(train_events))

    def test_temporal_split_rejects_mixed_targets_and_duplicate_event_rows(self):
        with self.assertRaisesRegex(ValueError, "one market_key"):
            chronological_split(
                [
                    record(0),
                    record(1),
                    record(2, market_key="totals", outcome_key="over-2.5"),
                ]
            )
        with self.assertRaisesRegex(ValueError, "one prediction per event"):
            chronological_split([record(0), record(0), record(1), record(2)])

    def test_metrics_compare_market_and_report_calibration_uncertainty(self):
        records = [
            record(0, probability=0.9, market_probability=0.6, won=True),
            record(1, probability=0.8, market_probability=0.6, won=True),
            record(2, probability=0.1, market_probability=0.4, won=False),
            record(3, probability=0.2, market_probability=0.4, won=False),
        ]
        metrics = evaluate_predictions(records, calibration_bins=5)

        self.assertEqual(metrics["count"], 4)
        self.assertLess(metrics["model"]["brier"], metrics["market_baseline"]["brier"])
        self.assertEqual(len(metrics["calibration"]["bins"]), 3)
        interval = metrics["calibration"]["bins"][0]
        self.assertLessEqual(
            interval["observed_rate_ci95_low"], interval["observed_rate"]
        )
        self.assertGreaterEqual(
            interval["observed_rate_ci95_high"], interval["observed_rate"]
        )
        self.assertEqual(
            metrics["calibration"]["interval"],
            "95% Wilson interval for observed binary outcome rate",
        )

    def test_report_contains_separate_train_validation_and_test_metrics(self):
        report = evaluate_dataset([record(index) for index in range(10)])

        self.assertEqual(
            set(report["splits"]),
            {"train", "validation", "test"},
        )
        self.assertEqual(report["dataset"]["model_version"], "goals-v1")
        self.assertEqual(report["dataset"]["market_key"], "match-result")
        self.assertGreater(report["counts"]["test"], 0)

    def test_cli_reads_json_and_emits_report(self):
        repository_root = Path(__file__).resolve().parents[2]
        payload = []
        for index in range(10):
            item = asdict(record(index))
            for key in ("kickoff_at", "predicted_at", "settled_at", "collected_at"):
                item[key] = item[key].isoformat()
            payload.append(item)
        with tempfile.TemporaryDirectory() as directory:
            dataset = Path(directory) / "predictions.json"
            dataset.write_text(json.dumps(payload), encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "scripts.evaluate_predictions",
                    str(dataset),
                ],
                cwd=repository_root,
                capture_output=True,
                text=True,
                check=False,
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertIn("test", report["splits"])


if __name__ == "__main__":
    unittest.main()
