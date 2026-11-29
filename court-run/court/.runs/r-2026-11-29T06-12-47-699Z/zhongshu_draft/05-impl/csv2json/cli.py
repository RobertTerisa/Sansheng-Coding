"""cli：参数解析 + 错误翻译 + 退出码。除了 print 到 stderr，这里不做别的副作用决策。

入口：``python -m csv2json [source] [-o out.json]``
"""

from __future__ import annotations

import argparse
import sys
from typing import Iterable, List, Optional, Sequence, TextIO

from .errors import EXIT_IO, EXIT_USAGE, CsvToJsonError
from .mapper import iter_records
from .reader import DEFAULT_DELIMITER, DEFAULT_ENCODING, iter_rows, iter_rows_from_stream
from .writer import DEFAULT_INDENT, write_records

PROG = "csv2json"
STDIO = "-"
DELIMITER_ALIASES = {"\\t": "\t", "tab": "\t", "comma": ",", "semicolon": ";"}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog=PROG,
        description="Convert a .csv file into a JSON array of objects.",
    )
    parser.add_argument(
        "source", nargs="?", default=STDIO, help="input .csv path, '-' reads stdin"
    )
    parser.add_argument(
        "-o", "--output", default=STDIO, help="output .json path, '-' writes stdout"
    )
    parser.add_argument(
        "--encoding", default=DEFAULT_ENCODING, help="input encoding (default: utf-8-sig)"
    )
    parser.add_argument(
        "--delimiter", default=None, help="field delimiter; sniffed when omitted"
    )
    parser.add_argument(
        "--no-header", action="store_true", help="first row is data; keys become column_N"
    )
    parser.add_argument(
        "--allow-ragged",
        action="store_true",
        help="pad/truncate rows whose field count differs from the header",
    )
    parser.add_argument(
        "--types",
        action="store_true",
        help="coerce int/float/true/false/null instead of keeping strings",
    )
    parser.add_argument(
        "--indent", type=int, default=DEFAULT_INDENT, help="indent width (default: 2)"
    )
    parser.add_argument(
        "--compact", action="store_true", help="single-line output, implies --indent 0"
    )
    parser.add_argument(
        "--ensure-ascii", action="store_true", help="escape non-ASCII characters"
    )
    return parser


def resolve_delimiter(raw: Optional[str]) -> Optional[str]:
    """接受 ``\\t`` / ``tab`` 这类别名；非法值转为用法错误退出码。"""
    if raw is None:
        return None
    value = DELIMITER_ALIASES.get(raw.lower(), raw)
    if len(value) != 1:
        raise CsvToJsonError(
            "delimiter must be a single character, got %r" % (raw,), exit_code=EXIT_USAGE
        )
    return value


def resolve_rows(args: argparse.Namespace) -> Iterable[List[str]]:
    """按 ``source`` 决定走文件还是 stdin。返回惰性迭代器。"""
    delimiter = resolve_delimiter(args.delimiter)
    if args.source == STDIO:
        return iter_rows_from_stream(
            sys.stdin, delimiter=delimiter or DEFAULT_DELIMITER
        )
    return iter_rows(args.source, encoding=args.encoding, delimiter=delimiter)


def run(args: argparse.Namespace, stdout: TextIO) -> int:
    """执行一次转换；异常由 ``main`` 统一翻译。"""
    records = iter_records(
        resolve_rows(args),
        has_header=not args.no_header,
        strict=not args.allow_ragged,
        coerce_types=args.types,
    )
    indent = 0 if args.compact else args.indent
    converted = write_records(
        records,
        stdout,
        indent=indent,
        ensure_ascii=args.ensure_ascii,
    )
    if converted == 0:
        print("%s: warning: no data rows converted" % (PROG,), file=sys.stderr)
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.output == STDIO:
            return run(args, sys.stdout)
        with open(args.output, "w", encoding="utf-8", newline="\n") as handle:
            return run(args, handle)
    except CsvToJsonError as exc:
        print("%s: error: %s" % (PROG, exc.message), file=sys.stderr)
        return exc.exit_code
    except OSError as exc:
        print("%s: error: %s" % (PROG, exc), file=sys.stderr)
        return EXIT_IO
    except BrokenPipeError:
        return 0
    except KeyboardInterrupt:
        return 130
