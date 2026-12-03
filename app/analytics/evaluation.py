from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import math
from typing import Mapping, Sequence
from urllib.parse import parse_qsl, urlsplit


@dataclass(frozen=True, slots=True)
class PredictionRecord:
    event_id: str
    market_key: str
    outcome_key: str
    kickoff_at: datetime
    predicted_at: datetime
    settled_at: datetime
    collected_at: datetime
    probability: float
    market_probability: float
    won: bool
    model_version: str
    source_provider: str
    source_url: str
    outcome_source_provider: str
    outcome_source_url: str

    @classmethod
    def from_mapping(cls, row: Mapping[str, object]) -> PredictionRecord:
        def required_text(key: str) -> str:
            value = row.get(key)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{key} must be a non-empty string.")
            return value.strip()

        def required_time(key: str) -> datetime:
            value = row.get(key)
            if not isinstance(value, str):
                raise ValueError(f"{key} must be an ISO-8601 timestamp.")
            try:
                parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
            except ValueError:
                raise ValueError(f"{key} must be an ISO-8601 timestamp.") from None
            if parsed.tzinfo is None or parsed.utcoffset() is None:
                raise ValueError(f"{key} must include a timezone.")
            return parsed.astimezone(timezone.utc)

        def probability_value(key: str) -> float:
            value = row.get(key)
            if isinstance(value, bool) or not isinstance(value, (int, float, str)):
                raise ValueError(f"{key} must be a finite probability from 0 to 1.")
            try:
                result = float(value)
            except (TypeError, ValueError, OverflowError):
                raise ValueError(
                    f"{key} must be a finite probability from 0 to 1."
                ) from None
            if not math.isfinite(result) or not 0 <= result <= 1:
                raise ValueError(f"{key} must be a finite probability from 0 to 1.")
            return result

        event_id = required_text("event_id")
        market_key = required_text("market_key")
        outcome_key = required_text("outcome_key")
        kickoff_at = required_time("kickoff_at")
        predicted_at = required_time("predicted_at")
        settled_at = required_time("settled_at")
        collected_at = required_time("collected_at")
        probability = probability_value("probability")
        market_probability = probability_value("market_probability")
        won = row.get("won")
        if not isinstance(won, bool):
            raise ValueError("won must be a boolean settled outcome.")

        model_version = required_text("model_version")
        source_provider = required_text("source_provider")
        source_url = required_text("source_url")
        outcome_source_provider = required_text("outcome_source_provider")
        outcome_source_url = required_text("outcome_source_url")

        def validate_source_url(value: str, key: str) -> None:
            try:
                parsed_url = urlsplit(value)
                if (
                    parsed_url.scheme.lower() not in {"http", "https"}
                    or not parsed_url.hostname
                    or parsed_url.username
                    or parsed_url.password
                ):
                    raise ValueError
                _ = parsed_url.port
                if any(
                    parameter.lower()
                    in {"apikey", "api_key", "token", "key", "access_token"}
                    for parameter, _ in parse_qsl(parsed_url.query)
                ):
                    raise ValueError
            except ValueError:
                raise ValueError(
                    f"{key} must be a safe absolute HTTP(S) URL without credentials."
                ) from None

        validate_source_url(source_url, "source_url")
        validate_source_url(outcome_source_url, "outcome_source_url")

        if predicted_at >= kickoff_at:
            raise ValueError("predicted_at must be before kickoff_at.")
        if collected_at > predicted_at:
            raise ValueError("collected_at cannot be after predicted_at.")
        if settled_at < kickoff_at:
            raise ValueError("settled_at cannot be before kickoff_at.")

        return cls(
            event_id=event_id,
            market_key=market_key,
            outcome_key=outcome_key,
            kickoff_at=kickoff_at,
            predicted_at=predicted_at,
            settled_at=settled_at,
            collected_at=collected_at,
            probability=probability,
            market_probability=market_probability,
            won=won,
            model_version=model_version,
            source_provider=source_provider,
            source_url=source_url,
            outcome_source_provider=outcome_source_provider,
            outcome_source_url=outcome_source_url,
        )


@dataclass(frozen=True, slots=True)
class TemporalSplit:
    train: tuple[PredictionRecord, ...]
    validation: tuple[PredictionRecord, ...]
    test: tuple[PredictionRecord, ...]
    purged_events: int
    validation_start: datetime
    test_start: datetime


def chronological_split(
    records: Sequence[PredictionRecord],
    *,
    train_fraction: float = 0.6,
    validation_fraction: float = 0.2,
) -> TemporalSplit:
    if not records:
        raise ValueError(
            "At least three distinct events are required for temporal splits."
        )
    if (
        not math.isfinite(train_fraction)
        or not math.isfinite(validation_fraction)
        or not 0 < train_fraction < 1
        or not 0 < validation_fraction < 1
        or train_fraction + validation_fraction >= 1
    ):
        raise ValueError(
            "Train and validation fractions must be positive and sum to less than 1."
        )

    events: dict[str, PredictionRecord] = {}
    versions = {record.model_version for record in records}
    if len(versions) != 1:
        raise ValueError("Evaluate one model_version at a time.")
    targets = {(record.market_key, record.outcome_key) for record in records}
    if len(targets) != 1:
        raise ValueError("Evaluate one market_key and outcome_key at a time.")
    for record in records:
        if record.event_id in events:
            raise ValueError(
                "Only one prediction per event is allowed in a single-target evaluation."
            )
        events[record.event_id] = record

    ordered = sorted(
        events.items(),
        key=lambda item: (item[1].predicted_at, item[0]),
    )
    count = len(ordered)
    if count < 3:
        raise ValueError(
            "At least three distinct events are required for temporal splits."
        )

    train_end = max(1, int(count * train_fraction))
    validation_end = max(
        train_end + 1,
        int(count * (train_fraction + validation_fraction)),
    )
    validation_end = min(validation_end, count - 1)
    train_events = [record for _, record in ordered[:train_end]]
    validation_events = [record for _, record in ordered[train_end:validation_end]]
    test_events = [record for _, record in ordered[validation_end:]]
    validation_start = min(row.predicted_at for row in validation_events)
    test_start = min(row.predicted_at for row in test_events)

    train_kept = [row for row in train_events if row.settled_at < validation_start]
    validation_kept = [row for row in validation_events if row.settled_at < test_start]
    if not train_kept or not validation_kept or not test_events:
        raise ValueError(
            "Temporal purging left an empty split. Provide more events with reliable prediction and settlement timestamps."
        )

    return TemporalSplit(
        train=tuple(train_kept),
        validation=tuple(validation_kept),
        test=tuple(test_events),
        purged_events=(len(train_events) - len(train_kept))
        + (len(validation_events) - len(validation_kept)),
        validation_start=validation_start,
        test_start=test_start,
    )


def _wilson_interval(successes: int, count: int) -> tuple[float, float]:
    z = 1.959963984540054
    rate = successes / count
    denominator = 1 + z * z / count
    center = (rate + z * z / (2 * count)) / denominator
    margin = (
        z
        * math.sqrt(rate * (1 - rate) / count + z * z / (4 * count * count))
        / denominator
    )
    return max(0.0, center - margin), min(1.0, center + margin)


def _scores(records: Sequence[PredictionRecord], key: str) -> tuple[float, float]:
    brier = 0.0
    log_loss = 0.0
    epsilon = 1e-15
    for row in records:
        probability = getattr(row, key)
        outcome = float(row.won)
        brier += (probability - outcome) ** 2
        bounded = min(1 - epsilon, max(epsilon, probability))
        log_loss -= outcome * math.log(bounded) + (1 - outcome) * math.log(1 - bounded)
    return brier / len(records), log_loss / len(records)


def evaluate_predictions(
    records: Sequence[PredictionRecord], *, calibration_bins: int = 10
) -> dict[str, object]:
    if not records:
        raise ValueError("Cannot evaluate an empty prediction split.")
    if not 2 <= calibration_bins <= 50:
        raise ValueError("calibration_bins must be between 2 and 50.")

    model_brier, model_log_loss = _scores(records, "probability")
    market_brier, market_log_loss = _scores(records, "market_probability")
    bins: list[dict[str, float | int]] = []
    for index in range(calibration_bins):
        lower = index / calibration_bins
        upper = (index + 1) / calibration_bins
        members = [
            row
            for row in records
            if lower <= row.probability < upper
            or (index == calibration_bins - 1 and row.probability == 1)
        ]
        if not members:
            continue
        successes = sum(row.won for row in members)
        interval_low, interval_high = _wilson_interval(successes, len(members))
        bins.append(
            {
                "lower": lower,
                "upper": upper,
                "count": len(members),
                "mean_probability": sum(row.probability for row in members)
                / len(members),
                "observed_rate": successes / len(members),
                "observed_rate_ci95_low": interval_low,
                "observed_rate_ci95_high": interval_high,
            }
        )
    return {
        "count": len(records),
        "positive_rate": sum(row.won for row in records) / len(records),
        "model": {"brier": model_brier, "log_loss": model_log_loss},
        "market_baseline": {
            "brier": market_brier,
            "log_loss": market_log_loss,
        },
        "model_minus_market": {
            "brier": model_brier - market_brier,
            "log_loss": model_log_loss - market_log_loss,
        },
        "calibration": {
            "method": "equal-width probability bins",
            "interval": "95% Wilson interval for observed binary outcome rate",
            "bins": bins,
        },
    }


def evaluate_dataset(
    records: Sequence[PredictionRecord],
    *,
    train_fraction: float = 0.6,
    validation_fraction: float = 0.2,
    calibration_bins: int = 10,
) -> dict[str, object]:
    split = chronological_split(
        records,
        train_fraction=train_fraction,
        validation_fraction=validation_fraction,
    )
    odds_sources = sorted({(row.source_provider, row.source_url) for row in records})
    outcome_sources = sorted(
        {(row.outcome_source_provider, row.outcome_source_url) for row in records}
    )
    return {
        "dataset": {
            "model_version": records[0].model_version,
            "market_key": records[0].market_key,
            "outcome_key": records[0].outcome_key,
            "odds_sources": [
                {"provider": provider, "url": url} for provider, url in odds_sources
            ],
            "outcome_sources": [
                {"provider": provider, "url": url} for provider, url in outcome_sources
            ],
        },
        "methodology": (
            "One model version and one market/outcome are evaluated, with one "
            "prediction per event. Events are split by prediction timestamp. "
            "Training and validation events are purged unless their settlement "
            "was available before the next split begins."
        ),
        "counts": {
            "train": len(split.train),
            "validation": len(split.validation),
            "test": len(split.test),
            "purged_events": split.purged_events,
        },
        "cutoffs": {
            "validation_start": split.validation_start.isoformat(),
            "test_start": split.test_start.isoformat(),
        },
        "splits": {
            "train": evaluate_predictions(
                split.train, calibration_bins=calibration_bins
            ),
            "validation": evaluate_predictions(
                split.validation, calibration_bins=calibration_bins
            ),
            "test": evaluate_predictions(split.test, calibration_bins=calibration_bins),
        },
    }
