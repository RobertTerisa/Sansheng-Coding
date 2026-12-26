#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""csv2json —— 把单个 CSV 文件（或标准输入）转换成 JSON 数组。

对应 02-arch.md 的"方案 A"：单文件、零第三方依赖、单趟流式转换。

分层（同文件内以函数边界隔离）：
    open_input / open_output        I/O 层
    parse_csv                       解析层  CSV 文本流 -> 记录流
    normalize_header / infer_value  语义层  键规范化、值类型推断
    write_json_array                序列化层 记录流 -> 增量 JSON 数组
    convert                         组合层  唯一对外主函数
    build_parser / main             入口层  CLI 与退出码

用法：
    python csv2json.py data.csv -o data.json --typed --indent 2
    type data.csv | python csv2json.py > data.json
"""
from __future__ import annotations

import argparse
import contextlib
import csv
import io
import json
import os
import re
import sys
from typing import IO, ContextManager, Iterable, Iterator, Mapping, Sequence

__version__ = "0.1.0"

# --------------------------------------------------------------------------- #
# 退出码与异常
# --------------------------------------------------------------------------- #

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_DATA = 3
EXIT_IO = 4

RAGGED_POLICIES = ("error", "pad", "truncate")


class Csv2JsonError(Exception):
    """本工具所有可预期错误的基类；exit_code 决定进程退出码。"""

    exit_code = EXIT_USAGE


class DataError(Csv2JsonError):
    """数据不合法：表头重复/为空、字段数不齐、CSV 语法错误。"""

    exit_code = EXIT_DATA


class IoFailure(Csv2JsonError):
    """输入输出失败：文件打不开、编码错误、写盘失败。"""

    exit_code = EXIT_IO


# --------------------------------------------------------------------------- #
# 值类型推断（仅在 --typed 下使用）
# --------------------------------------------------------------------------- #

# 注意：不接受前导零（"007"）与 "+1"，避免把编号类字段改写成数字。
_INT_RE = re.compile(r"-?(?:0|[1-9][0-9]*)\Z")
# 不接受 nan / inf / 前导零 / 裸小数点，避免浮点精度与特殊值意外。
_FLOAT_RE = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?\Z")


def infer_value(text: str) -> object:
    """把一个 CSV 字段文本推断成 JSON 原生类型；无法安全推断时原样返回字符串。

    规则：空串 / "null" -> None；true/false（忽略大小写）-> bool；
    匹配整数或浮点语法 -> int / float；其余 -> 去掉首尾空白后的字符串。
    """
    stripped = text.strip()
    if not stripped:
        return None
    lowered = stripped.lower()
    if lowered == "null":
        return None
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    if _INT_RE.match(stripped):
        return int(stripped)
    if _FLOAT_RE.match(stripped):
        return float(stripped)
    return stripped


def apply_typing(
    records: Iterable[Mapping[str, str]],
    *,
    infer=infer_value,
) -> Iterator[dict]:
    """策略注入口：把记录流逐条做类型推断，infer 可替换（见 02-arch §4）。"""
    for record in records:
        yield {key: infer(value) for key, value in record.items()}


# --------------------------------------------------------------------------- #
# 解析层：CSV 文本流 -> 记录流
# --------------------------------------------------------------------------- #


def _split_delimiter(raw: str) -> str:
    """把 CLI 传入的分隔符规整成单字符（允许写字面量 '\\t'）。"""
    if raw == r"\t":
        return "\t"
    if len(raw) != 1:
        raise ValueError("分隔符必须是单个字符，收到 %r" % (raw,))
    return raw


def normalize_header(raw: Sequence[str], *, has_header: bool) -> list:
    """把原始首行规整成 JSON 键名列表。

    has_header=False 时自动生成 col1..colN（列数由首行决定）。
    has_header=True 时：键名去首尾空白；空名或有重名均抛 DataError。
    """
    if not has_header:
        return ["col%d" % (index + 1) for index in range(len(raw))]

    names: list = []
    seen: dict = {}
    for position, cell in enumerate(raw, start=1):
        name = cell.strip()
        if not name:
            raise DataError(
                "表头第 %d 列是空字符串，无法作为 JSON 的键" % position
            )
        if name in seen:
            raise DataError(
                "表头第 %d 列与第 %d 列同名 %r，请先去重或改名"
                % (seen[name], position, name)
            )
        seen[name] = position
        names.append(name)
    return names


def _row_to_record(
    row: Sequence[str],
    fields: Sequence[str],
    line_no: int,
    on_ragged: str,
) -> dict:
    """把一行字段按表头拼成记录，并执行 ragged 策略。"""
    if len(row) != len(fields):
        if on_ragged == "error":
            raise DataError(
                "第 %d 行有 %d 个字段，表头是 %d 个"
                "（可用 --on-ragged pad 或 truncate 放行）"
                % (line_no, len(row), len(fields))
            )
        if on_ragged == "truncate":
            row = list(row)[: len(fields)]
        else:  # pad：补空字符串，--typed 时统一变成 null
            row = list(row) + [""] * (len(fields) - len(row))
    return dict(zip(fields, row))


def parse_csv(
    stream: IO[str],
    *,
    delimiter: str = ",",
    has_header: bool = True,
    on_ragged: str = "error",
) -> Iterator[dict]:
    """CSV 文本流 -> 记录流（生成器，逐行推进，内存与文件大小无关）。

    空白行被跳过；空输入不产生任何记录（由序列化层输出 []）。
    数据错误在迭代过程中抛出，因此文件输出必须走 open_output(atomic=True)。
    """
    delimiter = _split_delimiter(delimiter)
    if on_ragged not in RAGGED_POLICIES:
        raise ValueError("on_ragged 必须是 %r 之一" % (RAGGED_POLICIES,))

    reader = csv.reader(stream, delimiter=delimiter)
    fields = None
    for row in reader:
        if not row:  # 完全空白的行
            continue
        line_no = reader.line_num
        if fields is None:
            if has_header:
                fields = normalize_header(row, has_header=True)
                continue
            fields = normalize_header(row, has_header=False)
        yield _row_to_record(row, fields, line_no, on_ragged)


# --------------------------------------------------------------------------- #
# 序列化层：记录流 -> 增量 JSON 数组
# --------------------------------------------------------------------------- #


def write_json_array(
    records: Iterable[Mapping[str, object]],
    sink: IO[str],
    *,
    indent: int | None = None,
) -> int:
    """把记录流写成 JSON 数组，边写边完成，不缓存整份输出；返回记录条数。"""
    count = 0
    sink.write("[")
    for record in records:
        if indent is None:
            if count:
                sink.write(",")
            sink.write(
                json.dumps(record, ensure_ascii=False, separators=(",", ":"))
            )
        else:
            pad = " " * indent
            body = json.dumps(record, ensure_ascii=False, indent=indent)
            body = body.replace("\n", "\n" + pad)  # 让嵌套行跟随外层缩进
            if count:
                sink.write(",")
            sink.write("\n" + pad + body)
        count += 1
    if count and indent is not None:
        sink.write("\n")
    sink.write("]\n")
    return count


# --------------------------------------------------------------------------- #
# 组合层：唯一对外主函数
# --------------------------------------------------------------------------- #


def convert(
    source: IO[str],
    sink: IO[str],
    *,
    delimiter: str = ",",
    has_header: bool = True,
    on_ragged: str = "error",
    typed: bool = False,
    indent: int | None = None,
) -> int:
    """CSV 文本流 -> JSON 文本流，返回记录的条数。"""
    records: Iterable[Mapping[str, object]] = parse_csv(
        source,
        delimiter=delimiter,
        has_header=has_header,
        on_ragged=on_ragged,
    )
    if typed:
        records = apply_typing(records)
    return write_json_array(records, sink, indent=indent)


# --------------------------------------------------------------------------- #
# I/O 层
# --------------------------------------------------------------------------- #


def _stdin_with_encoding(encoding: str) -> IO[str]:
    """按指定编码取标准输入；优先原地 reconfigure，其次包一层 TextIOWrapper。"""
    reconfigure = getattr(sys.stdin, "reconfigure", None)
    if reconfigure is not None:
        # newline="" 让 csv 模块自己处理 CRLF/LF
        reconfigure(encoding=encoding, newline="")
        return sys.stdin
    return io.TextIOWrapper(sys.stdin.buffer, encoding=encoding, newline="")


@contextlib.contextmanager
def open_input(path: str, encoding: str) -> Iterator[IO[str]]:
    """打开输入文本流；path == "-" 表示标准输入（不关闭它）。"""
    if path == "-":
        yield _stdin_with_encoding(encoding)
        return

    try:
        handle = open(path, "r", encoding=encoding, newline="")
    except OSError as exc:
        raise IoFailure("无法打开输入文件 %s：%s" % (path, exc)) from exc
    try:
        yield handle
    finally:
        handle.close()


@contextlib.contextmanager
def open_output(path: str, *, atomic: bool = True) -> Iterator[IO[str]]:
    """打开输出文本流；path == "-" 表示标准输出（不关闭它）。

    atomic=True 时先写 <path>.tmp，全部成功后才 os.replace 覆盖目标，
    保证中途失败不会留下半截 JSON。输出固定 UTF-8、无 BOM、LF 换行。
    """
    if path == "-":
        yield sys.stdout
        return

    if not atomic:
        try:
            handle = open(path, "w", encoding="utf-8", newline="\n")
        except OSError as exc:
            raise IoFailure("无法创建输出文件 %s：%s" % (path, exc)) from exc
        try:
            yield handle
        finally:
            handle.close()
        return

    tmp_path = path + ".tmp"
    try:
        handle = open(tmp_path, "w", encoding="utf-8", newline="\n")
    except OSError as exc:
        raise IoFailure("无法创建临时输出文件 %s：%s" % (tmp_path, exc)) from exc

    try:
        yield handle
        handle.flush()
        os.fsync(handle.fileno())
        handle.close()
    except BaseException:
        with contextlib.suppress(Exception):
            handle.close()
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise

    try:
        os.replace(tmp_path, path)
    except OSError as exc:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise IoFailure("无法写入输出文件 %s：%s" % (path, exc)) from exc


# --------------------------------------------------------------------------- #
# 入口层
# --------------------------------------------------------------------------- #


def _delimiter_arg(text: str) -> str:
    """argparse 用的分隔符校验器：单字符，或字面量 '\\t'。"""
    if text == r"\t":
        return "\t"
    if len(text) != 1:
        raise argparse.ArgumentTypeError(
            "分隔符必须是单个字符（制表符请写 \\t）"
        )
    return text


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="csv2json",
        description="把 CSV 文件（或标准输入）转换成 JSON 数组。",
        epilog="示例：csv2json data.csv -o data.json --typed --indent 2",
    )
    parser.add_argument(
        "source",
        nargs="?",
        default="-",
        metavar="CSV",
        help="输入 CSV 路径，默认 - 表示标准输入",
    )
    parser.add_argument(
        "-o",
        "--output",
        default="-",
        metavar="JSON",
        help="输出 JSON 路径，默认 - 表示标准输出",
    )
    parser.add_argument(
        "-d",
        "--delimiter",
        default=",",
        type=_delimiter_arg,
        metavar="CHAR",
        help="字段分隔符，默认 ','（制表符写 \\t）",
    )
    parser.add_argument(
        "-e",
        "--encoding",
        default="utf-8-sig",
        metavar="ENC",
        help="输入编码，默认 utf-8-sig（自动去掉 BOM）",
    )
    parser.add_argument(
        "--no-header",
        action="store_true",
        help="首行不是表头，键名自动生成为 col1..colN",
    )
    parser.add_argument(
        "--typed",
        action="store_true",
        help="把整数/浮点/true/false/null/空串转换成 JSON 原生类型",
    )
    parser.add_argument(
        "--on-ragged",
        choices=RAGGED_POLICIES,
        default="error",
        help="字段数与表头不一致时的策略，默认 error（报错退出）",
    )
    parser.add_argument(
        "--indent",
        type=int,
        default=None,
        metavar="N",
        help="美化输出的缩进空格数，默认紧凑单行",
    )
    parser.add_argument(
        "--no-atomic",
        action="store_true",
        help="直接写目标文件，不先写 .tmp 再改名",
    )
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="把转换统计打印到 stderr",
    )
    parser.add_argument(
        "--version",
        action="version",
        version="csv2json " + __version__,
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.indent is not None and args.indent < 0:
        parser.error("--indent 不能为负数")

    try:
        with open_input(args.source, args.encoding) as source:
            with open_output(args.output, atomic=not args.no_atomic) as sink:
                count = convert(
                    source,
                    sink,
                    delimiter=args.delimiter,
                    has_header=not args.no_header,
                    on_ragged=args.on_ragged,
                    typed=args.typed,
                    indent=args.indent,
                )
    except Csv2JsonError as exc:
        print("csv2json: %s" % (exc,), file=sys.stderr)
        return exc.exit_code
    except UnicodeDecodeError as exc:
        # 注意：UnicodeDecodeError 是 ValueError 的子类，必须排在前面
        print("csv2json: 输入编码错误（%s）：%s" % (args.encoding, exc), file=sys.stderr)
        return EXIT_IO
    except csv.Error as exc:
        print("csv2json: CSV 解析失败：%s" % (exc,), file=sys.stderr)
        return EXIT_DATA
    except OSError as exc:
        print("csv2json: I/O 错误：%s" % (exc,), file=sys.stderr)
        return EXIT_IO
    except ValueError as exc:
        print("csv2json: 参数错误：%s" % (exc,), file=sys.stderr)
        return EXIT_USAGE

    if args.verbose:
        target = "stdout" if args.output == "-" else args.output
        print("csv2json: %d 条记录 -> %s" % (count, target), file=sys.stderr)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
