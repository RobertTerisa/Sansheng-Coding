"""记录序列 → JSON 文本 / 文本流。"""

import json
from typing import List, TextIO

from .errors import Csv2JsonError
from .model import Options, Record


def dumps(records: List[Record], options: Options) -> str:
    """把记录序列化成 JSON 字符串（数组形态或 JSONL 形态）。"""
    if options.output == "jsonl":
        parts = [json.dumps(record, ensure_ascii=False) + "\n" for record in records]
        return "".join(parts)
    if options.output == "array":
        return json.dumps(
            records,
            ensure_ascii=False,
            indent=options.indent,
            sort_keys=options.sort_keys,
        )
    raise Csv2JsonError("未知的输出模式: %r" % (options.output,))


def dump(records: List[Record], stream: TextIO, options: Options) -> None:
    """写出到文本流；将来改流式时只需在此逐个 record 写出。"""
    stream.write(dumps(records, options))
