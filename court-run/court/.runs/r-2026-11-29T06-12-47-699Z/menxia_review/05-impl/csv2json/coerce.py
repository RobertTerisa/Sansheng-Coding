"""coerce：单个字段的类型转换。默认恒等（不转换）。

设计要点：默认返回字符串，因为任何自动推断都可能静默篡改数据
（``007`` → ``7``、``1.10`` → ``1.1``、长数字变科学计数法）。
"""

from __future__ import annotations

import math
from typing import Any

NULL_TOKENS = frozenset({"null", "none", ""})
TRUE_TOKENS = frozenset({"true"})
FALSE_TOKENS = frozenset({"false"})


def coerce_value(raw: str, *, enabled: bool = False) -> Any:
    """``enabled=True`` 时做保守推断：null → None，true/false → bool，再试 int、float。

    非有限浮点（``inf`` / ``nan``）回落到原字符串，避免产出非法 JSON。
    """
    if not enabled:
        return raw

    token = raw.strip()
    lowered = token.lower()

    if lowered in NULL_TOKENS:
        return None
    if lowered in TRUE_TOKENS:
        return True
    if lowered in FALSE_TOKENS:
        return False

    try:
        return int(token)
    except ValueError:
        pass

    try:
        number = float(token)
    except ValueError:
        return raw
    if not math.isfinite(number):
        return raw
    return number
