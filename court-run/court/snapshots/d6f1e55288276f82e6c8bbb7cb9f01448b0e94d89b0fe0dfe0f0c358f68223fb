"""CSV 文本流 → (行号, 表头, 单元格序列)。生成器形态，便于将来流式写出。"""

import csv
from typing import Iterator, List, TextIO, Tuple

from .errors import CsvParseError
from .model import Options

#: (数据行行号, 表头, 该行单元格)
Row = Tuple[int, List[str], List[str]]


def clean_header(raw: List[str]) -> List[str]:
    """表头规整：去空白、空名补 column_N、重名加 _2/_3 后缀。"""
    header: List[str] = []
    seen: dict = {}
    for index, name in enumerate(raw):
        key = (name or "").strip() or "column_%d" % (index + 1)
        if key in seen:
            seen[key] += 1
            key = "%s_%d" % (key, seen[key] + 1)
        else:
            seen[key] = 0
        header.append(key)
    return header


def _is_blank(cells: List[str]) -> bool:
    return all(not (cell or "").strip() for cell in cells)


def read_rows(stream: TextIO, options: Options) -> Iterator[Row]:
    """逐行产出数据行。

    options.header 为 None 时，耗掉首行当表头；否则首行即数据。
    """
    reader = csv.reader(stream, delimiter=options.delimiter, quotechar=options.quotechar)

    if options.header is not None:
        header = clean_header(list(options.header))
        start = 1
    else:
        try:
            first = next(reader)
        except StopIteration:
            raise CsvParseError("CSV 输入为空：至少需要一行表头")
        header = clean_header(first)
        start = 2

    for lineno, cells in enumerate(reader, start=start):
        if options.skip_blank_rows and _is_blank(cells):
            continue
        if len(cells) != len(header):
            raise CsvParseError(
                "第 %d 行有 %d 列，表头有 %d 列" % (lineno, len(cells), len(header)),
                lineno=lineno,
            )
        yield lineno, header, cells
