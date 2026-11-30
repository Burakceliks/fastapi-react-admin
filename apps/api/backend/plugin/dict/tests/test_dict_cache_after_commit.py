"""#394 ②：`@cache_invalidate` 要在**提交之后**再清一次。

装饰器在被装饰的函数一返回就清，提交在依赖收尾时。空档里别人的读拿到的还是旧行，会把它写回 L1 和 Redis，
之后没人再清（字典的 Redis TTL 两小时）。这里把那次「并发读」模拟成：第一次清完、提交之前，往命名空间里写一个旧值。
"""

import asyncio
import uuid

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field

import pytest
import sqlalchemy as sa

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session
from starlette.testclient import TestClient

from backend.common import after_commit
from backend.common.cache import decorator
from backend.core.conf import settings
from backend.database.redis import redis_client
from backend.plugin.dict.model import DictData, DictType
from backend.tests.utils.data_change import engine

_RUN = uuid.uuid4().hex[:8]
TYPES = '/sys/dict-types'
DATAS = '/sys/dict-datas'
STALE = f'{settings.CACHE_DICT_REDIS_PREFIX}:pytest-stale-{_RUN}'


@pytest.fixture(autouse=True)
def _purge(client: TestClient) -> Iterator[None]:
    yield
    client.portal.call(redis_client.delete, STALE)
    with engine().begin() as conn:
        conn.execute(sa.delete(DictData.__table__).where(DictData.__table__.c.type_code == f'ca{_RUN}'))
        conn.execute(sa.delete(DictType.__table__).where(DictType.__table__.c.code == f'ca{_RUN}'))


@dataclass
class _Race:
    #: 每次清缓存时，被测请求那个会话提交了没有
    calls: list[bool] = field(default_factory=list)
    committed: bool = False
    #: 被测写操作所在的会话（装饰器往它上面登记了提交后的那次清理）
    sessions: list[Session] = field(default_factory=list)


@contextmanager
def _race() -> Iterator[_Race]:
    """
    把「第一次清完、提交之前」那个空档模拟出来：空档里往命名空间写一个旧值（= 并发的读把旧行写回缓存）。
    只包住被测的那一次写：造前置数据的请求不该记进来。

    🔴 「提交了没有」只认**被测请求那个会话**。原来监听的是 `Session` 类、谁提交都算：进程里别的会话随时会提交
    （操作日志消费者攒满 100 条或每 60 秒写一批，`core/registrar.py` 启动时就挂上了），恰好落在请求中途时
    「第一次清发生在提交之前」这个前提被别人的提交打破 —— CI 上 SQL Server 那个 job 偶发
    `assert ([True, True] and True is False)`（run 46342385572，PR 改的是别的模块）。
    认会话靠装饰器登记提交后清理时传的那个 `db`：它在第一次清**之后**才登记，所以第一次清时一定还没认出谁 ——
    只有那个会话之后的提交才算数
    """
    race = _Race()
    real_invalidate = decorator.invalidate_cache
    real_register = decorator.run_after_commit

    async def racing_invalidate(key: str, *, prefix: bool) -> None:
        await real_invalidate(key, prefix=prefix)
        race.calls.append(race.committed)
        if not race.committed:
            # 并发请求在这个空档里读到旧行、写回缓存
            await redis_client.set(STALE, 'old', ex=600)

    def register(db: AsyncSession, key: str, factory: Callable[[], Awaitable[None]]) -> None:
        race.sessions.append(db.sync_session)
        real_register(db, key, factory)

    def on_commit(session: Session) -> None:
        # 保存点释放也会派发 after_commit（同 `common/after_commit.py`），只认最外层那次
        if not session.in_nested_transaction() and any(session is s for s in race.sessions):
            race.committed = True

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(decorator, 'invalidate_cache', racing_invalidate)
        mp.setattr(decorator, 'run_after_commit', register)
        event.listen(Session, 'after_commit', on_commit)
        try:
            yield race
        finally:
            event.remove(Session, 'after_commit', on_commit)


def _settle(client: TestClient) -> None:
    """等提交后派出去的那次清理跑完"""

    async def settle() -> None:
        if after_commit._background:
            await asyncio.gather(*list(after_commit._background))

    client.portal.call(settle)


def _new_type(client: TestClient, token_headers: dict[str, str]) -> str:
    code = f'ca{_RUN}'
    assert client.post(TYPES, headers=token_headers, json={'name': f'缓存{_RUN}', 'code': code}).json()['code'] == 200
    return client.get(TYPES, headers=token_headers, params={'code': code}).json()['data']['items'][0]['id']


def test_a_read_between_invalidation_and_commit_does_not_pin_the_old_value(
    client: TestClient, token_headers: dict[str, str]
) -> None:
    type_id = _new_type(client, token_headers)
    item = {'type_id': type_id, 'label': '缓存项', 'value': '1', 'sort': 0, 'status': 1}
    with _race() as race:
        assert client.post(DATAS, headers=token_headers, json=item).json()['code'] == 200
        _settle(client)

    assert race.calls and race.calls[0] is False, '前提：第一次清发生在提交之前（模拟的空档存在）'
    assert not client.portal.call(redis_client.exists, STALE), '提交之后没再清：空档里写回的旧值留到 TTL'


def _write_type(client: TestClient, token_headers: dict[str, str], type_id: str, action: str) -> None:
    if action == 'update':
        body = {'name': f'缓存改{_RUN}', 'code': f'ca{_RUN}'}
        response = client.put(f'{TYPES}/{type_id}', headers=token_headers, json=body)
    else:
        response = client.request('DELETE', TYPES, headers=token_headers, json={'pks': [type_id]})
    assert response.json()['code'] == 200, response.text


@pytest.mark.parametrize('action', ['update', 'delete'])
def test_dict_type_writes_also_clear_after_commit(
    client: TestClient, token_headers: dict[str, str], action: str
) -> None:
    """#395 给字典**类型**的 update / delete 挂了 `@cache_invalidate`：它们要同样吃到提交后那次清理"""
    type_id = _new_type(client, token_headers)
    with _race() as race:
        _write_type(client, token_headers, type_id, action)
        _settle(client)

    assert race.calls and race.calls[0] is False, '前提：第一次清发生在提交之前'
    assert True in race.calls, '提交之后没有再清一次'
    assert not client.portal.call(redis_client.exists, STALE), '提交之后没再清：空档里写回的旧值留到 TTL'


def test_a_commit_from_another_session_is_not_taken_for_the_request_committing(
    client: TestClient, token_headers: dict[str, str]
) -> None:
    """
    🔴 守上面 `_race` 自己：别的会话的提交不能算成被测请求提交了。
    这一次无关的提交就是 CI 上那次偶发失败的形状 —— 改回监听所有会话的话，这条每次都红（`calls == [True, True]`）
    """
    type_id = _new_type(client, token_headers)
    with _race() as race:
        with Session() as other:
            other.commit()
        _write_type(client, token_headers, type_id, 'update')
        _settle(client)

    assert race.calls and race.calls[0] is False, '别的会话的提交被当成了被测请求的提交'
    assert True in race.calls


def test_atomic_false_still_swallows_a_key_builder_error_when_a_session_is_passed() -> None:
    """`atomic=False` 的契约是「清不掉只记日志」。提交后那次登记要用 `invalidate_key`，
    key 都没算出来时不能再去读它（原来是 UnboundLocalError → 500，业务写入跟着回滚）"""
    from sqlalchemy.ext.asyncio import AsyncSession

    def broken(**_: object) -> str:
        raise RuntimeError('key builder broke')

    @decorator.cache_invalidate(namespace='pytest-ns', key_builder=broken, atomic=False)
    async def write(*, db: AsyncSession) -> str:
        await asyncio.sleep(0)
        return 'written'

    db = AsyncSession()
    assert asyncio.run(write(db=db)) == 'written'
    assert not db.sync_session.info.get(after_commit._PENDING), 'key 没算出来，不该登记提交后的清理'
