"""单元格 → JSON 值。默认恒等（保留字符串），--types 才做推断。

这是方案 B「类型推断」能力的预留接缝：CLI 默认走恒等分支。
"""

from typing import Any, Dict, List

TRUE_WORDS = {"true", "yes", "y"}
FALSE_WORDS = {"false", "no", "n"}


def coerce_value(raw: str) -> Any:
    """尽最大努力把字符串转成 int/float/bool；都失败则原样返回。"""
    text = raw.strip()
    if text == "":
        return raw  # 空串保持空串，不猜 null

    try:
        return int(text)
    except ValueError:
        pass

    try:
        return float(text)
    except ValueError:
        pass

    lowered = text.lower()
    if lowered in TRUE_WORDS:
        return True
    if lowered in FALSE_WORDS:
        return False
    return raw


def coerce_row(header: List[str], cells: List[str], infer_types: bool) -> Dict[str, Any]:
    """一行单元格 → 一条记录。"""
    if not infer_types:
        return dict(zip(header, cells))
    return {name: coerce_value(cell) for name, cell in zip(header, cells)}
