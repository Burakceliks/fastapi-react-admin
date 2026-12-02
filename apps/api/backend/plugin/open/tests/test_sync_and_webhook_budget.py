import asyncio
import time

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

    started_with: list[float] = []

    async def fake_deliver_one(pk: int):
        started_with.append(deadline_box[0] - time.monotonic())
        delivered.append(pk)
        await asyncio.sleep(0.35)
        return 'success'

    monkeypatch.setattr(webhook_delivery, 'async_db_session', FakeSessionFactory())
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', fake_reclaim)
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', fake_due_targets)
    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)

    # 单次投递最长 0.4 秒；预算 1 秒：0 秒、0.35 秒各开始一行，0.7 秒时只剩 0.3 秒、不够一次完整超时 → 停
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 0.4)
    real_monotonic = time.monotonic
    deadline_box = [real_monotonic() + 1.0]
    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=1.0))
    assert delivered == [1, 2]
    assert stats.get('success') == 2
    # 开始的每一行都还有一次完整超时的余量 —— 没有哪一行是带着被截短的超时发出去的
    assert all(left >= 0.4 - 0.05 for left in started_with)


def test_deliver_pending_always_starts_the_first_row(monkeypatch: pytest.MonkeyPatch) -> None:
    """超时配得比整轮预算还长时，也至少发一行，不能一行都发不出去"""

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

    batches = [[(1, 10), (2, 20)], []]

    async def fake_due_targets(*_a, **_kw):
        await asyncio.sleep(0)
        return batches.pop(0) if batches else []

    delivered: list[int] = []

    async def fake_deliver_one(pk: int):
        await asyncio.sleep(0)
        delivered.append(pk)
        return 'success'

    monkeypatch.setattr(webhook_delivery, 'async_db_session', FakeSessionFactory())
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', fake_reclaim)
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', fake_due_targets)
    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 15)

    asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=1.0))
    assert delivered == [1]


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

    async def fake_deliver_one(pk: int):
        await asyncio.sleep(0)
        attempted.append(pk)
        return 'failed' if pk <= 4 else 'success'

    monkeypatch.setattr(webhook_delivery, 'async_db_session', FakeSessionFactory())
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', fake_reclaim)
    monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', fake_due_targets)
    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)

    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 0.1)
    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=5.0))
    assert 5 in attempted
    assert 6 in attempted
    assert stats.get('success') == 2
    assert stats.get('failed') == 2
    assert stats.get('skipped_unhealthy_endpoint') == 2
