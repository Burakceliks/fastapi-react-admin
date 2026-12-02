import asyncio

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from datetime import timezone as dt_timezone

import pytest

from backend.plugin.open.service import webhook_delivery
from backend.plugin.open.service.sync_service import SYNC_LOOKBACK_FLOOR, _apply_sync_lookback


def test_apply_sync_lookback_clamps_to_utc_epoch_and_survives_negative_offset() -> None:
    utc_min = datetime(1, 1, 1, 0, 0, 0, tzinfo=UTC)
    clamped = _apply_sync_lookback(utc_min, 300)
    assert clamped == SYNC_LOOKBACK_FLOOR
    neg_tz = dt_timezone(timedelta(hours=-5))
    assert clamped.astimezone(neg_tz).tzinfo == neg_tz

    naive_min = datetime(1, 1, 1, 0, 0, 0)  # ruff: ignore[call-datetime-without-tzinfo]
    assert _apply_sync_lookback(naive_min, 300) == SYNC_LOOKBACK_FLOOR.replace(tzinfo=None)


def test_apply_sync_lookback_subtracts_normally_away_from_floor() -> None:
    ts = datetime(2026, 1, 1, 0, 10, 0, tzinfo=UTC)
    assert _apply_sync_lookback(ts, 300) == datetime(2026, 1, 1, 0, 5, 0, tzinfo=UTC)


def test_interleave_by_webhook_round_robins_endpoints() -> None:
    rows = [(1, 10), (2, 10), (3, 10), (4, 20), (5, 20)]
    assert webhook_delivery._interleave_by_webhook(rows) == [(1, 10), (4, 20), (2, 10), (5, 20), (3, 10)]


def test_deliver_pending_stops_after_time_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    @asynccontextmanager
    async def fake_session():
        yield object()

    class FakeSessionFactory:
        def __call__(self) -> object:
            return fake_session()

        def begin(self) -> object:
            return fake_session()

    async def fake_reclaim(*_a, **_kw):
        await asyncio.sleep(0)
        return 0

    batches = [[(1, 10), (2, 10), (3, 10), (4, 10)], []]

    async def fake_due_targets(*_a, **_kw):
        await asyncio.sleep(0)
        return batches.pop(0) if batches else []

    delivered: list[int] = []

    async def fake_deliver_one(pk: int, *, timeout_cap: float | None = None):
        _ = timeout_cap
        delivered.append(pk)
        await asyncio.sleep(0.06)
        return 'succeeded'

    monkeypatch.setattr(webhook_delivery, 'async_db_session', FakeSessionFactory())
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', fake_reclaim)
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', fake_due_targets)
    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)

    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=0.1))
    assert len(delivered) < 4
    assert stats.get('succeeded') == len(delivered)


def test_deliver_pending_skips_blackhole_endpoint_for_healthy_ones(monkeypatch: pytest.MonkeyPatch) -> None:
    @asynccontextmanager
    async def fake_session():
        yield object()

    class FakeSessionFactory:
        def __call__(self) -> object:
            return fake_session()

        def begin(self) -> object:
            return fake_session()

    async def fake_reclaim(*_a, **_kw):
        await asyncio.sleep(0)
        return 0

    batches = [[(1, 10), (2, 10), (3, 10), (4, 10), (5, 20), (6, 20)], []]

    async def fake_due_targets(*_a, **_kw):
        await asyncio.sleep(0)
        return batches.pop(0) if batches else []

    attempted: list[int] = []

    async def fake_deliver_one(pk: int, *, timeout_cap: float | None = None):
        _ = timeout_cap
        await asyncio.sleep(0)
        attempted.append(pk)
        return 'failed' if pk <= 4 else 'succeeded'

    monkeypatch.setattr(webhook_delivery, 'async_db_session', FakeSessionFactory())
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', fake_reclaim)
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', fake_due_targets)
    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)

    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=5.0))
    assert 5 in attempted
    assert 6 in attempted
    assert stats.get('succeeded') == 2
    assert stats.get('failed') == 2
    assert stats.get('skipped_unhealthy_endpoint') == 2
