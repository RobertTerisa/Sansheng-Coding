"""mapper：行迭代器 → dict 记录迭代器（纯函数，无 I/O）。

规则：
* 首行默认是表头；``has_header=False`` 时生成 ``column_1..column_N``。
* 字段数与表头不齐：``strict=True`` 抛错（带行号），否则补空串/截断。
* 重复表头保持最小实现：后出现的列覆盖前一个同名列。
"""

from __future__ import annotations

from itertools import chain
from typing import Any, Dict, Iterable, Iterator, List, Sequence

from .coerce import coerce_value
from .errors import EXIT_DATA, CsvToJsonError


def synthesised_header(width: int) -> List[str]:
    """``--no-header`` 时用到的列名生成器。"""
    return ["column_%d" % (index + 1,) for index in range(width)]


def normalise_row(
    row: Sequence[str], width: int, *, strict: bool, line: int
) -> List[str]:
    """把一行对齐到 ``width`` 列：等长原样返回，补齐/截断或按 ``strict`` 抛错。"""
    values = list(row)
    if len(values) == width:
        return values
    if strict:
        raise CsvToJsonError(
            "row %d has %d field(s) but the header has %d "
            "(pass --allow-ragged to pad or truncate)"
            % (line, len(values), width),
            exit_code=EXIT_DATA,
        )
    if len(values) < width:
        values.extend([""] * (width - len(values)))
    return values[:width]


def iter_records(
    rows: Iterable[Sequence[str]],
    *,
    has_header: bool = True,
    strict: bool = True,
    coerce_types: bool = False,
) -> Iterator[Dict[str, Any]]:
    """把行流变成记录流。空输入产出空迭代器，不抛错。"""
    stream = iter(rows)
    try:
        first = next(stream)
    except StopIteration:
        return

    if has_header:
        header: List[str] = list(first)
        body: Iterable[Sequence[str]] = stream
        first_line = 2
    else:
        header = synthesised_header(len(first))
        body = chain([first], stream)
        first_line = 1

    if not header:
        raise CsvToJsonError("header row is empty", exit_code=EXIT_DATA)

    width = len(header)
    for offset, row in enumerate(body):
        values = normalise_row(row, width, strict=strict, line=first_line + offset)
        yield {
            key: coerce_value(value, enabled=coerce_types)
            for key, value in zip(header, values)
        }
