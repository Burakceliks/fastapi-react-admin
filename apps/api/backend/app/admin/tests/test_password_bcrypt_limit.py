import asyncio

import pytest

from backend.app.admin.utils import password_security
from backend.common.exception import errors


def test_password_verify_rejects_over_72_utf8_bytes_without_raising() -> None:
    hashed = password_security.get_hash_password('ValidPass1!', None)
    assert password_security.password_verify('a' * 73, hashed) is False
    assert password_security.password_verify('密' * 25 + '1a', hashed) is False


def test_validate_password_strength_rejects_over_72_utf8_bytes(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _noop(_db: object) -> None:
        await asyncio.sleep(0)

    monkeypatch.setattr(password_security, 'load_user_security_config', _noop)
    # 27 个字符没超过默认的 32 个字符上限，是 77 字节超了：提示要按字节说，不能是「最多 32 个字符」
    with pytest.raises(errors.RequestError) as exc:
        asyncio.run(password_security.validate_password_strength(None, '密' * 25 + '1a'))
    msg = str(exc.value.msg)
    assert '72' in msg
    assert '32' not in msg
    assert 'error.password' not in msg  # 文案键必须真的有翻译，不能原样漏出来
