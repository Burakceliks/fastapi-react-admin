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


class FakeDb:
    """`deliver_pending` 用到的库访问全打桩：回收返回 `stale` 行，`due_targets` 按「正常 / 失败过」两遍给出各自的行"""

    def __init__(
        self, monkeypatch: pytest.MonkeyPatch, *, healthy: list[tuple[int, int]], failing=(), stale: int = 0
    ) -> None:
        self.pages = {False: [list(healthy), []], True: [list(failing), []]}
        self.stale = stale

        @asynccontextmanager
        async def session():
            yield object()

        class Factory:
            def __call__(self) -> object:
                return session()

            def begin(self) -> object:
                return session()

        async def reclaim(*_a, **_kw) -> int:
            await asyncio.sleep(0)
            return self.stale

        async def due_targets(*_a, failing: bool, **_kw) -> list[tuple[int, int]]:
            await asyncio.sleep(0)
            pages = self.pages[failing]
            return pages.pop(0) if pages else []

        monkeypatch.setattr(webhook_delivery, 'async_db_session', Factory())
        monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'reclaim_stale', reclaim)
        monkeypatch.setattr(webhook_delivery.open_webhook_delivery_dao, 'due_targets', due_targets)


def test_deliver_pending_never_starts_a_row_it_cannot_give_a_full_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    """单次投递最长 0.4 秒、整轮预算 1 秒：开始的每一行都还剩一次完整超时，剩下的留给下一轮"""
    FakeDb(monkeypatch, healthy=[(pk, 10 + pk) for pk in range(1, 11)])
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 0.4)
    left_at_start: list[float] = []
    deadline = [0.0]

    async def fake_deliver_one(_pk: int) -> str:
        left_at_start.append(deadline[0] - time.monotonic())
        await asyncio.sleep(0.1)
        return 'success'

    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)
    deadline[0] = time.monotonic() + 1.0
    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=1.0))
    # 不依赖具体发了几行（CI 负载会抖）：发了、没发完、而且没有哪一行是带着被截短的超时开始的
    assert 1 <= len(left_at_start) < 10
    assert stats.get('success') == len(left_at_start)
    assert all(left >= 0.4 - 0.05 for left in left_at_start), left_at_start


@pytest.mark.parametrize('stale', [0, 3])
def test_deliver_pending_always_starts_the_first_row(monkeypatch: pytest.MonkeyPatch, stale: int) -> None:
    """超时配得比整轮预算还长时也至少发一行；回收过停住的行（`stats` 里先有了 `stale`）不能算「已经发过」"""
    FakeDb(monkeypatch, healthy=[(1, 10), (2, 20)], stale=stale)
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 15)
    delivered: list[int] = []

    async def fake_deliver_one(pk: int) -> str:
        await asyncio.sleep(0)
        delivered.append(pk)
        return 'success'

    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)
    asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=1.0))
    assert delivered == [1]


@pytest.mark.parametrize('dead_status', ['failed', 'exhausted'])
def test_deliver_pending_skips_blackhole_endpoint_for_healthy_ones(
    monkeypatch: pytest.MonkeyPatch, dead_status: str
) -> None:
    """`exhausted` 也是一次真实的失败（用完次数的最后一次 / 410），同样计入本轮的连续失败"""
    FakeDb(monkeypatch, healthy=[(1, 10), (2, 10), (3, 10), (4, 10), (5, 20), (6, 20)])
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 0.1)
    attempted: list[int] = []

    async def fake_deliver_one(pk: int) -> str:
        await asyncio.sleep(0)
        attempted.append(pk)
        return dead_status if pk <= 4 else 'success'

    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)
    stats = asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=5.0))
    assert attempted == [1, 5, 2, 6]
    assert stats.get(dead_status) == 2
    assert stats.get('skipped_unhealthy_endpoint') == 2


def test_deliver_pending_sends_to_healthy_endpoints_before_failing_ones(monkeypatch: pytest.MonkeyPatch) -> None:
    """预算只够发一部分时，花在正常端点上：失败过的端点即使 id 更小也排在后面"""
    FakeDb(monkeypatch, healthy=[(7, 20), (8, 21)], failing=[(1, 10), (2, 11)])
    monkeypatch.setattr(webhook_delivery.settings, 'OPEN_WEBHOOK_TIMEOUT_SECONDS', 0.1)
    attempted: list[int] = []

    async def fake_deliver_one(pk: int) -> str:
        await asyncio.sleep(0)
        attempted.append(pk)
        return 'success'

    monkeypatch.setattr(webhook_delivery, 'deliver_one', fake_deliver_one)
    asyncio.run(webhook_delivery.deliver_pending(time_budget_seconds=5.0))
    assert attempted == [7, 8, 1, 2]
