"""密码过期检查只对有密码的账号生效（#470）。

账号密码 / 手机验证码 / 通行密钥三条登录路径共用 `check_password_expiry_status(db, user)`。通行密钥那条的接口级回归在
`api_v1/test_passkey.py`；这里直接测函数，手机验证码登录（测试夹具用的是 admin，不好清掉它的密码）也就一并守住了。
"""

import asyncio

from datetime import timedelta
from types import SimpleNamespace

import pytest

from backend.app.admin.service import user_password_history_service as module
from backend.common.exception import errors
from backend.core.conf import settings
from backend.utils.timezone import timezone


@pytest.fixture(autouse=True)
def _expiry_on(monkeypatch: pytest.MonkeyPatch) -> None:
    async def keep_settings(_db: object) -> None:
        """不读参数配置表：这里只看函数本身的判断"""

    monkeypatch.setattr(module, 'load_user_security_config', keep_settings)
    monkeypatch.setattr(settings, 'USER_PASSWORD_EXPIRY_DAYS', 365)


def _check(password: str | None, changed_days_ago: int | None) -> int | None:
    changed = None if changed_days_ago is None else timezone.now() - timedelta(days=changed_days_ago)
    user = SimpleNamespace(password=password, last_password_changed_time=changed)
    return asyncio.run(module.password_security_service.check_password_expiry_status(None, user))


@pytest.mark.parametrize('changed_days_ago', [400, None], ids=['created-long-ago', 'no-timestamp'])
def test_an_account_without_a_password_never_expires(changed_days_ago: int | None) -> None:
    """第三方登录建的号：改密时间是建号时刻（或为空），都不该被判过期"""
    assert _check(None, changed_days_ago) is None


def test_an_account_with_a_password_still_expires() -> None:
    """对照：只测「放得过」的话，一个从不检查过期的实现也是绿的"""
    with pytest.raises(errors.AuthorizationError):
        _check('hashed', 400)
