"""密码策略的两个缺口（#471 第 2、3 条）。

- prod 下「密码最短 8 位」以前只有启动检查看 `.env`，运行时每次校验都先 `load_user_security_config`，
  种子里的 `USER_PASSWORD_MIN_LENGTH='6'` 把它改回 6；参数配置页还能写成 1
- 「不许复用最近 N 个密码」只查历史表，而当前在用的那个要等被换掉才进历史 ——
  新密码 = 当前密码时放行，还刷新了改密时间（等于给密码「续期」一次）

都只测函数和 service，不碰数据库：读配置表、读历史表、写库都打桩。
"""

import asyncio

from types import SimpleNamespace

import pytest

from backend.app.admin.schema.user import ResetPasswordParam
from backend.app.admin.service import user_service as user_service_module
from backend.app.admin.utils import password_security
from backend.common.exception import errors
from backend.core.conf import settings
from backend.utils import dynamic_config

# ---------- 第 2 条：prod 最短长度 ----------


def _load_with_seeded(monkeypatch: pytest.MonkeyPatch, *, env: str, seeded_min: int) -> int:
    """模拟种子里那一行（`USER_PASSWORD_MIN_LENGTH='6'`）被读进 settings，返回生效值"""

    async def fake_load_config(_db: object, *_a: object, **_kw: object) -> None:
        await asyncio.sleep(0)
        settings.USER_PASSWORD_MIN_LENGTH = seeded_min

    monkeypatch.setattr(settings, 'ENVIRONMENT', env)
    monkeypatch.setattr(settings, 'USER_PASSWORD_MIN_LENGTH', 8)
    monkeypatch.setattr(settings, 'USER_PASSWORD_MAX_LENGTH', 32)
    monkeypatch.setattr(dynamic_config, 'load_config', fake_load_config)
    asyncio.run(dynamic_config.load_user_security_config(None))
    return settings.USER_PASSWORD_MIN_LENGTH


def test_prod_runtime_min_length_never_drops_below_8(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _load_with_seeded(monkeypatch, env='prod', seeded_min=6) == 8
    assert _load_with_seeded(monkeypatch, env='prod', seeded_min=1) == 8
    # 配得比 8 严的照用
    assert _load_with_seeded(monkeypatch, env='prod', seeded_min=12) == 12


def test_dev_runtime_min_length_follows_config(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _load_with_seeded(monkeypatch, env='dev', seeded_min=6) == 6


def test_prod_rejects_writing_min_length_below_8(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, 'ENVIRONMENT', 'prod')
    assert dynamic_config.check_dynamic_int_bounds('USER_PASSWORD_MIN_LENGTH', '6', for_write=True)
    assert dynamic_config.check_dynamic_int_bounds('USER_PASSWORD_MIN_LENGTH', '8', for_write=True) is None
    # 只收紧这一个键，别的键的下界不动
    assert dynamic_config.check_dynamic_int_bounds('USER_PASSWORD_MAX_LENGTH', '6', for_write=True) is None
    # 读取侧不收紧：收紧了就是每次登录一条「越界」ERROR（评审抓到的）
    assert dynamic_config.check_dynamic_int_bounds('USER_PASSWORD_MIN_LENGTH', '6') is None


def test_the_config_schema_applies_the_prod_floor(monkeypatch: pytest.MonkeyPatch) -> None:
    """写入走的是 schema 校验，确认它真的带上了 `for_write`"""
    from pydantic import ValidationError

    from backend.plugin.config.schema.config import UpdateConfigParam

    monkeypatch.setattr(settings, 'ENVIRONMENT', 'prod')
    base = {'name': '密码最小长度', 'type': 'USER_SECURITY', 'key': 'USER_PASSWORD_MIN_LENGTH', 'is_frontend': False}
    with pytest.raises(ValidationError):
        UpdateConfigParam(**base, value='6')
    UpdateConfigParam(**base, value='8')


def test_prod_seeded_6_is_raised_silently_through_the_real_loader(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """不打桩 `load_config`，只打桩它取数的 `config_service.get_all`：种子那一行原样进来"""
    from backend.plugin.config.service.config_service import config_service

    async def seeded(*_a: object, **_kw: object) -> list[dict[str, str]]:
        await asyncio.sleep(0)
        return [{'key': 'USER_PASSWORD_MIN_LENGTH', 'value': '6'}, {'key': 'USER_PASSWORD_MAX_LENGTH', 'value': '32'}]

    monkeypatch.setattr(config_service, 'get_all', seeded)
    monkeypatch.setattr(settings, 'ENVIRONMENT', 'prod')
    monkeypatch.setattr(settings, 'USER_PASSWORD_MIN_LENGTH', 10)
    monkeypatch.setattr(settings, 'USER_PASSWORD_MAX_LENGTH', 32)
    errors_logged: list[str] = []
    monkeypatch.setattr(dynamic_config.log, 'error', lambda msg, *a, **kw: errors_logged.append(str(msg)))
    asyncio.run(dynamic_config.load_user_security_config(None))
    assert settings.USER_PASSWORD_MIN_LENGTH == 8
    assert errors_logged == []


def test_dev_still_allows_short_min_length(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, 'ENVIRONMENT', 'dev')
    assert dynamic_config.check_dynamic_int_bounds('USER_PASSWORD_MIN_LENGTH', '6', for_write=True) is None


# ---------- 第 3 条：新密码不能等于当前密码 ----------

CURRENT = 'Current1pass'
CURRENT_HASH = password_security.get_hash_password(CURRENT, None)


@pytest.fixture
def stub_user(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """一个密码是 CURRENT、历史表为空的用户；返回「真的写了库」的记录"""

    async def no_config(_db: object) -> None:
        await asyncio.sleep(0)

    async def empty_history(_db: object, _user_id: int) -> list[object]:
        await asyncio.sleep(0)
        return []

    async def get_user(_db: object, _pk: int) -> SimpleNamespace:
        await asyncio.sleep(0)
        return SimpleNamespace(id=1, password=CURRENT_HASH)

    written: list[str] = []

    async def reset(_db: object, _pk: int, password: str) -> int:
        await asyncio.sleep(0)
        written.append(password)
        raise RuntimeError('stop after write')  # 只关心走没走到写库这一步

    monkeypatch.setattr(password_security, 'load_user_security_config', no_config)
    monkeypatch.setattr(password_security.user_password_history_dao, 'get_by_user_id', empty_history)
    monkeypatch.setattr(user_service_module.user_dao, 'get', get_user)
    monkeypatch.setattr(user_service_module.user_dao, 'reset_password', reset)
    return written


def test_validate_new_password_rejects_current_password(stub_user: list[str]) -> None:
    with pytest.raises(errors.RequestError) as exc:
        asyncio.run(password_security.validate_new_password(None, 1, CURRENT, current_hash=CURRENT_HASH))
    assert 'error.password' not in str(exc.value.msg)  # 文案键要有翻译
    # 不同的密码照常放行
    asyncio.run(password_security.validate_new_password(None, 1, 'Another1pass', current_hash=CURRENT_HASH))


def test_update_password_rejects_same_as_current(stub_user: list[str]) -> None:
    """issue 里的实测路径：old = new = 当前密码、历史表为空，原来一路写到了库"""
    obj = ResetPasswordParam(old_password=CURRENT, new_password=CURRENT, confirm_password=CURRENT)
    with pytest.raises(errors.RequestError):
        asyncio.run(
            user_service_module.user_service.update_password(
                db=None, background_tasks=None, user_id=1, session_uuid='s', obj=obj
            )
        )
    assert stub_user == []


def test_reset_password_rejects_same_as_current(stub_user: list[str]) -> None:
    with pytest.raises(errors.RequestError):
        asyncio.run(
            user_service_module.user_service.reset_password(db=None, background_tasks=None, pk=1, password=CURRENT)
        )
    assert stub_user == []


def test_update_password_still_writes_a_new_password(stub_user: list[str]) -> None:
    """对照组：换一个新密码时确实走到了写库（桩在那里抛出来停住）"""
    obj = ResetPasswordParam(old_password=CURRENT, new_password='Another1pass', confirm_password='Another1pass')
    with pytest.raises(RuntimeError, match='stop after write'):
        asyncio.run(
            user_service_module.user_service.update_password(
                db=None, background_tasks=None, user_id=1, session_uuid='s', obj=obj
            )
        )
    assert stub_user == ['Another1pass']
