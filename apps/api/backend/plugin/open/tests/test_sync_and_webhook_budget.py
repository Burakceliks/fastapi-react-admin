from datetime import UTC, datetime

from backend.plugin.open.service.sync_service import _apply_sync_lookback


def test_apply_sync_lookback_clamps_near_datetime_min() -> None:
    utc_min = datetime(1, 1, 1, 0, 0, 0, tzinfo=UTC)
    assert _apply_sync_lookback(utc_min, 300) == utc_min

    near_min = datetime(1, 1, 1, 0, 2, 0, tzinfo=UTC)
    assert _apply_sync_lookback(near_min, 300) == utc_min

    naive_min = datetime(1, 1, 1, 0, 0, 0)  # ruff: ignore[call-datetime-without-tzinfo]
    assert _apply_sync_lookback(naive_min, 300) == datetime.min  # ruff: ignore[datetime-min-max]


def test_apply_sync_lookback_subtracts_normally_away_from_min() -> None:
    ts = datetime(2026, 1, 1, 0, 10, 0, tzinfo=UTC)
    assert _apply_sync_lookback(ts, 300) == datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC)
