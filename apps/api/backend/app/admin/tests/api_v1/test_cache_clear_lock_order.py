"""#472：改角色 / 菜单时，「清哪些人的缓存」那条查询不能排在写角色 / 菜单那一行之后。

那条查询按**成员列**扫关联表（`sys_user_role.role_id`、`sys_role_menu.menu_id`，这一侧没有领头的索引）。SQL Server
（RCSI 关着，读也加共享锁）上扫描会排在别的事务没提交的行后面。原来的顺序是先 UPDATE 角色 / 菜单行
（排他锁拿到提交）再扫：

- 改角色 × 编辑用户：用户那边刚写完他的角色行（没提交），接着要读这个角色；角色这边攥着角色行去扫关联表 —— 互等，1205
- 改菜单 × 存权限矩阵：矩阵那边写完角色 ↔ 菜单的行，审计提交前要读菜单标题；菜单这边攥着菜单行去扫 —— 同一个环

测法不靠赛跑：A 事务写一行关联表不提交（= 对面写到一半）；B 走真实的 `role_service.update` / `menu_service.update`，
扫到 A 那一行就等着。等确认 B 已经被 A 挡住（`sys.dm_exec_requests` 里 B 的 `blocking_session_id` 是 A）之后，
A 去读那个角色 / 菜单 —— 修之前 B 已经攥着它的排他锁，A 读不到（`LOCK_TIMEOUT` → 1222，真实场景里就是 1205）；
修之后 B 还没写，A 直接读到，A 回滚之后 B 照常提交。

只在 SQL Server 上跑：PostgreSQL 读不加锁，恒绿、证明不了任何事。
"""

import asyncio
import contextlib
import functools
import uuid

from collections.abc import AsyncIterator
from typing import Any

import pytest

from sqlalchemy import delete, event, insert, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from starlette.background import BackgroundTasks

from backend.app.admin.model import Menu, Role, User, role_menu, user_role
from backend.app.admin.schema.menu import UpdateMenuParam
from backend.app.admin.schema.role import UpdateRoleParam
from backend.app.admin.service.menu_service import menu_service
from backend.app.admin.service.role_service import role_service
from backend.core.conf import settings
from backend.database.db import create_database_async_session, get_database_url, register_mssql_datetimeoffset
from backend.tests.utils.db import async_test_db_session

sqlserver_only = pytest.mark.skipif(
    settings.DATABASE_TYPE != 'sqlserver', reason='只有 SQL Server（RCSI 关）读加锁，别的库上恒绿'
)

PREFIX = 'pytest_cachelock_'
#: A 读角色 / 菜单最多等这么久。修之前一定等满（B 攥着排他锁、又在等 A）
HOLDER_WAIT_MS = 1500
#: B 等 A 的行最多等这么久 —— 要比「A 读完、回滚」长，修之后 B 才能等到并提交
WRITER_WAIT_MS = 15000


def _call(client: Any, fn: Any, *args: Any, **kwargs: Any) -> Any:
    return client.portal.call(functools.partial(fn, *args, **kwargs))


@contextlib.asynccontextmanager
async def _session(lock_ms: int) -> AsyncIterator[AsyncSession]:
    """自己的引擎（`NullPool`），每条连接一建好就 `SET LOCK_TIMEOUT`。
    不在共享池的连接上设了再还原 —— 原因见 `backend/tests` 分册「连接级的 SET」那条"""
    engine = create_async_engine(get_database_url(unittest=True), poolclass=NullPool)
    register_mssql_datetimeoffset(engine)

    def _set_lock_timeout(dbapi_connection: Any, _record: Any) -> None:
        dbapi_connection._connection._conn.execute(f'SET LOCK_TIMEOUT {lock_ms}')

    event.listen(engine.sync_engine, 'connect', _set_lock_timeout)
    try:
        async with create_database_async_session(engine)() as db:
            yield db
    finally:
        await engine.dispose()


async def _wait_until_blocked_by(spid: int, timeout: float = 10.0) -> None:
    """等到有请求被 `spid` 挡住 —— 确认 B 已经走到「等 A 的行」那一步，不靠 sleep 猜"""
    async with _session(1000) as probe:
        # 看别人的会话要 VIEW SERVER STATE（CI 用 sa，有）。没有这个权限时只看得见自己 ——
        # 那就不是「B 没被挡住」，直接跳过
        visible = await probe.scalar(
            text('SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE session_id = :spid'), {'spid': spid}
        )
        if not visible:
            pytest.skip('看不到别的会话（缺 VIEW SERVER STATE 权限），判断不了 B 有没有被 A 挡住')
        for _ in range(int(timeout / 0.05)):
            blocked = await probe.scalar(
                text('SELECT COUNT(*) FROM sys.dm_exec_requests WHERE blocking_session_id = :spid'), {'spid': spid}
            )
            if blocked:
                return
            await asyncio.sleep(0.05)
    raise AssertionError('B 一直没被 A 挡住 —— 前提不成立（它没扫到 A 那一行？）')


@pytest.fixture
def ctx(client: Any) -> Any:
    """一个角色 · 一个目录菜单 · 一个用户，全是现建的；收尾硬删（审计记录不删，删了就在防篡改链上挖出缺口）"""
    tag = uuid.uuid4().hex[:8]
    state: dict[str, int] = {}

    async def setup() -> None:
        async with async_test_db_session.begin() as db:
            role = Role(code=f'PYLOCK_{tag.upper()}', name=f'{PREFIX}{tag}')
            menu = Menu(title=f'{PREFIX}{tag}', name=f'PyLock{tag}', path=f'/pytest-lock-{tag}')
            user = User(username=f'{PREFIX}{tag}', nickname='lock', password=None, salt=None)
            db.add_all([role, menu, user])
            await db.flush()
            state.update(role=role.id, menu=menu.id, user=user.id)

    async def teardown() -> None:
        async with async_test_db_session.begin() as db:
            await db.execute(delete(user_role).where(user_role.c.user_id == state['user']))
            await db.execute(delete(role_menu).where(role_menu.c.role_id == state['role']))
            await db.execute(delete(User).where(User.id == state['user']))
            await db.execute(delete(Role).where(Role.id == state['role']))
            await db.execute(delete(Menu).where(Menu.id == state['menu']))

    _call(client, setup)
    try:
        yield state
    finally:
        _call(client, teardown)


async def _race(pending_row: Any, write: Any, read_back: Any) -> tuple[Any, Any]:
    """A 写 `pending_row` 不提交 → B 跑 `write` 并被挡住 → A 跑 `read_back`。返回（A 读到的, B 的返回值）"""
    async with _session(HOLDER_WAIT_MS) as holder:
        spid = await holder.scalar(text('SELECT @@SPID'))
        await holder.execute(pending_row)

        async def writer() -> Any:
            async with _session(WRITER_WAIT_MS) as db:
                result = await write(db)
                await db.commit()
                return result

        task = asyncio.create_task(writer())
        try:
            await _wait_until_blocked_by(spid)
            try:
                seen = await holder.scalar(read_back)
            except DBAPIError as e:
                raise AssertionError(
                    f'B 攥着那一行的排他锁在等 A —— 真实场景里两边互等就是 1205（#472）。原始错误：{e.orig}'
                ) from e
        finally:
            await holder.rollback()
        return seen, await task


@sqlserver_only
def test_updating_a_role_does_not_hold_the_role_row_while_waiting_on_user_roles(client: Any, ctx: Any) -> None:
    """A = 编辑用户写到一半（给他挂了这个角色、没提交，接着要读这个角色）；B = 改这个角色"""
    obj = UpdateRoleParam(name=f'{PREFIX}{uuid.uuid4().hex[:8]}', status=1)

    seen, count = _call(
        client,
        _race,
        insert(user_role).values(user_id=ctx['user'], role_id=ctx['role']),
        lambda db: role_service.update(db=db, background_tasks=BackgroundTasks(), pk=ctx['role'], obj=obj),
        select(Role.name).where(Role.id == ctx['role']),
    )
    assert seen.startswith(PREFIX), '读到的是 B 改之前的角色（B 还没写）'
    assert count == 1, '之后 B 照常提交'


@sqlserver_only
def test_updating_a_menu_does_not_hold_the_menu_row_while_waiting_on_role_menus(client: Any, ctx: Any) -> None:
    """A = 存权限矩阵写到一半（这个角色挂上了这个菜单、没提交，审计提交前要读菜单标题）；B = 改这个菜单"""
    obj = UpdateMenuParam(
        title=f'{PREFIX}改',
        name=f'PyLock{uuid.uuid4().hex[:8]}',
        path='/pytest-lock-edited',
        type=0,
        status=1,
        display=1,
    )

    async def has_a_member() -> None:
        # 角色下面得有人：清缓存那条查询是从 `sys_user_role` 出发按角色去找 `sys_role_menu`，角色没人就碰不到 A 那一行
        # （真实场景里给有人的角色存权限矩阵才会撞上）
        async with async_test_db_session.begin() as db:
            await db.execute(insert(user_role).values(user_id=ctx['user'], role_id=ctx['role']))

    _call(client, has_a_member)
    seen, count = _call(
        client,
        _race,
        insert(role_menu).values(role_id=ctx['role'], menu_id=ctx['menu']),
        lambda db: menu_service.update(db=db, background_tasks=BackgroundTasks(), pk=ctx['menu'], obj=obj),
        select(Menu.title).where(Menu.id == ctx['menu']),
    )
    assert seen.startswith(PREFIX) and seen != f'{PREFIX}改', '读到的是 B 改之前的菜单（B 还没写）'
    assert count == 1, '之后 B 照常提交'
