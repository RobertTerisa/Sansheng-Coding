"""writer：记录流 → JSON 数组文本，流式写出（不整体拼接字符串）。

``write_records`` 返回实际写出的记录条数，便于 CLI 打印统计/告警。
"""

from __future__ import annotations

import json
from typing import IO, Any, Iterable, Iterator, Mapping

DEFAULT_INDENT = 2


class _CountingIterable:
    """包一层计数，让 writer 在不缓存结果的前提下知道写了几条。"""

    def __init__(self, source: Iterable[Mapping[str, Any]]) -> None:
        self._source = iter(source)
        self.count = 0

    def __iter__(self) -> Iterator[Mapping[str, Any]]:
        for item in self._source:
            self.count += 1
            yield item


def _dumps(value: Any, *, ensure_ascii: bool) -> str:
    """``allow_nan=False``：宁可报错，也不产出 ``NaN`` / ``Infinity`` 这类非法 JSON。"""
    return json.dumps(value, ensure_ascii=ensure_ascii, allow_nan=False)


def iter_json_array(
    records: Iterable[Mapping[str, Any]],
    *,
    indent: int = DEFAULT_INDENT,
    ensure_ascii: bool = False,
) -> Iterator[str]:
    """流式产出 JSON 数组的文本片段，语义等价于 ``json.dumps(list(records), indent=n)``。"""
    pad = " " * indent if indent > 0 else ""
    composed = pad != ""

    yield "["
    first = True
    for record in records:
        chunk = _dumps(record, ensure_ascii=ensure_ascii)
        if first:
            yield ("\n" + pad if composed else "") + chunk
            first = False
        else:
            yield (",\n" + pad if composed else ",") + chunk
    yield ("\n]" if composed and not first else "]")


def write_records(
    records: Iterable[Mapping[str, Any]],
    out: IO[str],
    *,
    indent: int = DEFAULT_INDENT,
    ensure_ascii: bool = False,
) -> int:
    """把记录流写进 ``out``，返回记录条数。"""
    counter = _CountingIterable(records)
    for chunk in iter_json_array(counter, indent=indent, ensure_ascii=ensure_ascii):
        out.write(chunk)
    out.write("\n")
    return counter.count
