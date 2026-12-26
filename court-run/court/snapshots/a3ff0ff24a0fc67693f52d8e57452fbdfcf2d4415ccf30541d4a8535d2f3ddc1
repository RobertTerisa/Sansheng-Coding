"""编排层：文本/文件 → 记录序列 → JSON 文本。不接触 argparse、不打印。"""

import io
import sys
from typing import List, Optional, TextIO

from .coerce import coerce_row
from .model import Options, Record, default_options
from .reader import read_rows
from .writer import dumps


def load_records(stream: TextIO, options: Optional[Options] = None) -> List[Record]:
    """把 CSV 文本流读成记录列表。"""
    opts = (options or default_options()).validate()
    records: List[Record] = []
    for _lineno, header, cells in read_rows(stream, opts):
        records.append(coerce_row(header, cells, opts.infer_types))
    return records


def convert_text(text: str, options: Optional[Options] = None) -> str:
    """字符串进、JSON 字符串出。"""
    opts = (options or default_options()).validate()
    records = load_records(io.StringIO(text), opts)
    return dumps(records, opts)


def convert_file(
    src: str,
    dst: Optional[str] = None,
    options: Optional[Options] = None,
) -> str:
    """文件进、JSON 出。dst 为 None 时只返回文本，不落盘。"""
    opts = (options or default_options()).validate()
    with open(src, "r", encoding=opts.encoding, newline="") as handle:
        records = load_records(handle, opts)
    text = dumps(records, opts)
    if dst is not None:
        with open(dst, "w", encoding="utf-8", newline="\n") as out:
            out.write(text)
    return text


def convert_stdin(dst: Optional[str] = None, options: Optional[Options] = None) -> str:
    """标准输入进、JSON 出。dst 为 None 时写 stdout。"""
    opts = (options or default_options()).validate()
    records = load_records(sys.stdin, opts)
    text = dumps(records, opts)
    if dst is None:
        sys.stdout.write(text + _trailing_newline(opts))
        return text
    with open(dst, "w", encoding="utf-8", newline="\n") as out:
        out.write(text)
    return text


def _trailing_newline(options: Options) -> str:
    """数组模式补一个换行，便于 shell 里接管道。"""
    return "" if options.output == "jsonl" else "\n"
