"""reader：CSV 字节 → 一行一行的字段列表。

只负责 I/O 与 RFC4180 解析，不做任何语义映射（映射在 mapper.py）。
"""

from __future__ import annotations

import csv
import os
from typing import IO, Iterator, List, Optional

from .errors import EXIT_IO, CsvToJsonError

DEFAULT_ENCODING = "utf-8-sig"  # 吃掉 Excel 导出的 BOM
DEFAULT_DELIMITER = ","
SNIFF_CANDIDATES = ",;\t|"
SNIFF_SAMPLE_SIZE = 8192


def detect_delimiter(path: str, *, encoding: str = DEFAULT_ENCODING) -> str:
    """在 ``,`` `;`` tab ``|`` 之间嗅探分隔符；嗅探失败回落到 ``,``。

    注意：这里会把文件头部再读一遍，属于可接受的代价（只读 8192 字节）。
    """
    with open(path, "r", encoding=encoding, newline="") as handle:
        sample = handle.read(SNIFF_SAMPLE_SIZE)
    if not sample:
        return DEFAULT_DELIMITER
    try:
        return csv.Sniffer().sniff(sample, delimiters=SNIFF_CANDIDATES).delimiter
    except csv.Error:
        return DEFAULT_DELIMITER


def iter_rows(
    path: str,
    *,
    encoding: str = DEFAULT_ENCODING,
    delimiter: Optional[str] = None,
    quotechar: str = '"',
) -> Iterator[List[str]]:
    """逐行产出字段列表。空行（csv 给出的 ``[]``）直接跳过。

    ``delimiter=None`` 时自动嗅探。
    """
    if not os.path.isfile(path):
        raise CsvToJsonError("input file not found: %s" % (path,), exit_code=EXIT_IO)

    try:
        if delimiter is None:
            delimiter = detect_delimiter(path, encoding=encoding)
        with open(path, "r", encoding=encoding, newline="") as handle:
            for row in csv.reader(handle, delimiter=delimiter, quotechar=quotechar):
                if not row:
                    continue
                yield row
    except UnicodeDecodeError as exc:
        raise CsvToJsonError(
            "cannot decode %s as %s: %s" % (path, encoding, exc), exit_code=EXIT_IO
        ) from exc
    except OSError as exc:
        raise CsvToJsonError(
            "cannot read %s: %s" % (path, exc), exit_code=EXIT_IO
        ) from exc


def iter_rows_from_stream(
    stream: IO[str],
    *,
    delimiter: str = DEFAULT_DELIMITER,
    quotechar: str = '"',
) -> Iterator[List[str]]:
    """从已打开的文本流（通常是 stdin）逐行解析。"""
    try:
        for row in csv.reader(stream, delimiter=delimiter, quotechar=quotechar):
            if not row:
                continue
            yield row
    except UnicodeDecodeError as exc:
        raise CsvToJsonError("cannot decode stdin as text: %s" % (exc,), exit_code=EXIT_IO) from exc
