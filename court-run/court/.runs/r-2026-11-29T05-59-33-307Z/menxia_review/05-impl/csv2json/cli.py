"""命令行入口。main(argv) 返回退出码，便于测试直接调用而不触发 sys.exit。"""

import argparse
import sys
from typing import Optional, Sequence

from .convert import convert_file, convert_stdin
from .errors import Csv2JsonError, Csv2JsonUsageError
from .model import VERSION, Options, as_header_list

EXIT_OK = 0
EXIT_ERROR = 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="csv2json",
        description="把 CSV 转成 JSON（零依赖，标准库实现）",
    )
    parser.add_argument("src", nargs="?", default="-", help="CSV 路径；- 表示 stdin")
    parser.add_argument("-o", "--output", default=None, help="JSON 输出路径；省略则写 stdout")
    parser.add_argument("--delimiter", default=",", help="列分隔符，默认逗号")
    parser.add_argument("--encoding", default="utf-8-sig", help="读取 CSV 用的编码")
    parser.add_argument("--header", default=None, help="输入无表头时用 'a,b,c' 显式声明列名")
    parser.add_argument("--types", action="store_true", help="推断 int/float/bool（默认关闭）")
    parser.add_argument("--jsonl", action="store_true", help="输出每行一个 JSON 对象")
    parser.add_argument("--indent", type=int, default=None, help="美化输出缩进空格数")
    parser.add_argument("--sort-keys", action="store_true", help="对象键按字典序排列")
    parser.add_argument("--version", action="version", version="csv2json %s" % VERSION)
    return parser


def options_from_args(args: argparse.Namespace) -> Options:
    return Options(
        delimiter=args.delimiter,
        encoding=args.encoding,
        header=as_header_list(args.header),
        infer_types=bool(args.types),
        output="jsonl" if args.jsonl else "array",
        indent=args.indent,
        sort_keys=bool(args.sort_keys),
    ).validate()


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        options = options_from_args(args)
        if args.src == "-":
            convert_stdin(dst=args.output, options=options)
        else:
            text = convert_file(args.src, dst=args.output, options=options)
            if args.output is None:
                sys.stdout.write(text)
                if options.output != "jsonl" and not text.endswith("\n"):
                    sys.stdout.write("\n")
    except Csv2JsonUsageError as exc:
        print("csv2json: %s" % exc, file=sys.stderr)
        return EXIT_ERROR
    except Csv2JsonError as exc:
        print("csv2json: %s" % exc, file=sys.stderr)
        return EXIT_ERROR
    except OSError as exc:
        print("csv2json: %s" % exc, file=sys.stderr)
        return EXIT_ERROR
    return EXIT_OK


def main_cli() -> None:
    """console_scripts 入口（pyproject 的 csv2json 命令）。"""
    raise SystemExit(main())


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
