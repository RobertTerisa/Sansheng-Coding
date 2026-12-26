#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""csv2json —— CSV → JSON 转换器（方案 A：单文件流式管道 / 零依赖 / 流式）。

本文件是 02-arch.md §5 的**可编译骨架**：签名、分层、数据流已定稿，
函数体留薄（`raise NotImplementedError`），实现阶段只填体内，不得改动公开签名。

分层与依赖方向（严格单向，反向依赖为零）：
    main / build_parser         CLI 层：解析参数、构造 Config、映射退出码，无业务逻辑
        -> convert              编排层：全程序唯一接触 文件路径 / stdio 的地方
            -> read_records     CSV 层：只认 RFC 4180 + 表头，产出 dict[str, Any]
            -> normalize_record 规整层：空行、列名去空白、缺列/多列/重复列名
            -> coerce_record    策略层：默认恒等；infer_types=True 时无损推断
            -> dump_records    序列化层：流式写出 array / ndjson，返回条数

约定：
  * 层与层之间只交换 `dict[str, Any]` 与不可变 `Config`；
  * 任何一层都不读环境变量、不写 stdout（CLI 层仅向 stderr 写告警）；
  * 内存恒定 O(1 行)：read_records 是生成器，dump_records 边收边写。

用法：python csv2json.py [infile.csv] [-o outfile.json] [选项]   （见 --help）
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Iterator, Optional, Sequence, TextIO

__version__ = "0.1.0"
__all__ = [
    "Config",
    "Stats",
    "CsvToJsonError",
    "RowShapeError",
    "read_records",
    "normalize_record",
    "coerce_record",
    "dump_records",
    "convert",
    "build_parser",
    "main",
]

#: 退出码（02-arch.md §6 契约，不得更改语义）
EXIT_OK = 0
EXIT_IO = 1
EXIT_USAGE = 2

PLACEHOLDER = "TODO(实现): 见 04-todo.json 对应条目"


# ---------------------------------------------------------------------------
# 配置与异常
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Config:
    """唯一配置载体。frozen 保证层间不可暗改状态（策略只能靠入参分流）。"""

    delimiter: str = ","
    quotechar: str = '"'
    encoding: str = "utf-8-sig"       # A4：容忍 Excel 导出的 BOM
    has_header: bool = True
    fieldnames: Optional[Sequence[str]] = None  # 仅 has_header=False 时使用
    restval: str = ""                  # 缺列填充值（A6）
    restkey: str = "_extra"            # 多列收纳键（A6）
    strict: bool = False               # True：列数不齐直接报错
    number_format: str = "array"       # "array" | "ndjson"
    indent: Optional[int] = 2          # None = 紧凑单行；ndjson 强制视为 None
    infer_types: bool = False          # A3：默认关闭，全部保留字符串
    ensure_ascii: bool = False


class CsvToJsonError(Exception):
    """所有可预期失败的基类。message 面向人类，line_no 指向 1 基行号（未知为 0）。"""

    def __init__(self, message: str, line_no: int = 0) -> None:
        self.message = message
        self.line_no = line_no
        super().__init__(message if not line_no else f"line {line_no}: {message}")


class RowShapeError(CsvToJsonError):
    """strict 模式下列数与表头不一致。"""


@dataclass
class Stats:
    """convert() 的返回值；CLI 用它决定退出码与汇总日志。"""

    rows: int = 0
    warnings: int = 0


# ---------------------------------------------------------------------------
# CSV 层：只负责 RFC 4180 与表头，不做任何类型或格式决策
# ---------------------------------------------------------------------------
def read_records(stream: TextIO, cfg: Config) -> Iterator[dict[str, Any]]:
    """从已打开的文本流逐条产出记录，**不预读整文件**（生成器）。

    - 依托 stdlib `csv.reader` 处理引号、转义引号、字段内换行；
    - has_header=True 时首行作键；否则用 cfg.fieldnames（缺失则位置键 "0","1",...）；
    - 严格不做类型转换 —— 那是 coerce_record 的职责；
    - 原样透传 csv.reader 的行序，保证 dump_records 能算出 1 基行号用于告警。
    """
    raise NotImplementedError(PLACEHOLDER)


# ---------------------------------------------------------------------------
# 规整层：缺列 / 多列 / 空行 / 列名去空白 / 重复列名
# ---------------------------------------------------------------------------
def normalize_record(row: dict[str, Any], cfg: Config, line_no: int) -> dict[str, Any]:
    """把一行规整成「列名 → 字符串」的干净字典。

    规则（02-arch.md §8 风险 3/4 的当前裁决）：
      * 表头两侧空白剥离；空表头列名按位置补 "column_N"；
      * 重复列名：后者覆盖前者，并让调用方计一次 warning；
      * 缺列：填 cfg.restval；
      * 多列：以 cfg.restkey 收纳为 list；若与用户列撞名则退到 "_extra_2"；
      * 空行（全字段为空）：调用方跳过，不进本函数。
    """
    raise NotImplementedError(PLACEHOLDER)


# ---------------------------------------------------------------------------
# 策略层：默认恒等；infer_types=True 时走无损推断
# ---------------------------------------------------------------------------
def coerce_record(row: dict[str, Any], cfg: Config) -> dict[str, Any]:
    """按 cfg.infer_types 做可选类型推断。

    默认（False）返回同一对象，即所有值都是 str，绝不产生 null（02-arch.md §8 风险 8）。
    True 时的语义须先定义清楚再实现：空串、前导零、"1e5"、NaN、超 2^53 整数
    一律保守地保持字符串（宁可少推，不可改坏数据）。
    """
    raise NotImplementedError(PLACEHOLDER)


# ---------------------------------------------------------------------------
# 序列化层：流式写出，返回写出条数
# ---------------------------------------------------------------------------
def dump_records(records: Iterable[dict[str, Any]], out: TextIO, cfg: Config) -> int:
    """把记录流写进 out，返回实际写出的条数。

    array 模式：手工拼 `[` / `,` / `]`，逐个 json.dumps 后立即写出 —— 禁止先
    组装 list 再 json.dump，否则内存退化为 O(全文件)（本轮最容易写错处，见 §8 风险 6）。
    ndjson 模式：每条一行，忽略 cfg.indent。
    空输入：array 模式必须输出 "[]"，不得输出空文件。
    """
    raise NotImplementedError(PLACEHOLDER)


# ---------------------------------------------------------------------------
# 编排层：全程序唯一接触文件路径 / stdio 的地方
# ---------------------------------------------------------------------------
@contextmanager
def open_text_source(infile: Optional[Path], cfg: Config) -> Iterator[TextIO]:
    """打开输入：infile 为 None 时用 sys.stdin（按 cfg.encoding 重包解码）。"""
    raise NotImplementedError(PLACEHOLDER)


@contextmanager
def open_text_sink(outfile: Optional[Path], cfg: Config) -> Iterator[TextIO]:
    """打开输出：outfile 为 None 时用 sys.stdout；文件模式须保证异常时也不留半截文件。"""
    raise NotImplementedError(PLACEHOLDER)


def convert(infile: Optional[Path], outfile: Optional[Path], cfg: Config) -> Stats:
    """把 infile（None=stdin）转成 outfile（None=stdout），返回统计。

    本函数是 read_records → normalize_record → coerce_record → dump_records 的唯一拼装点；
    可容忍问题（列数不齐等）在此累加 Stats.warnings 并写 stderr，不抛出。
    """
    raise NotImplementedError(PLACEHOLDER)


# ---------------------------------------------------------------------------
# CLI 层：只解析参数、构造 Config、映射退出码，不含业务逻辑
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    """构造 02-arch.md §6 约定的命令行解析器（参数名与帮助文案须与契约一致）。"""
    parser = argparse.ArgumentParser(
        prog="csv2json",
        description="把 CSV 转成 JSON（默认 JSON 数组；首行当表头；流式处理）。",
    )
    parser.add_argument("infile", nargs="?", default=None, help="输入 CSV；缺省读 stdin")
    parser.add_argument("-o", "--output", default=None, help="输出 JSON 文件；缺省写 stdout")
    parser.add_argument("--delimiter", default=",", help='字段分隔符，缺省 ","')
    parser.add_argument("--quotechar", default='"', help='引号字符，缺省 \'"\'')
    parser.add_argument("--encoding", default="utf-8-sig", help="输入编码，缺省 utf-8-sig（去 BOM）")
    parser.add_argument("--no-header", action="store_true", help="首行不是表头（需配 --fieldnames）")
    parser.add_argument("--fieldnames", default=None, help="--no-header 时的列名，逗号分隔")
    parser.add_argument("--format", choices=("array", "ndjson"), default="array", help="输出格式，缺省 array")
    parser.add_argument("--indent", default=2, help="缩进，缺省 2；none 表示紧凑单行（ndjson 忽略）")
    parser.add_argument("--infer-types", action="store_true", help="开启无损类型推断（默认关闭）")
    parser.add_argument("--strict", action="store_true", help="列数不齐即报错退出，而非补空/收纳")
    parser.add_argument("--version", action="version", version=f"csv2json {__version__}")
    return parser


def config_from_args(args: argparse.Namespace) -> Config:
    """把 Namespace 折算成 Config（纯函数，便于单测；不做 IO）。"""
    raise NotImplementedError(PLACEHOLDER)


def main(argv: Optional[Sequence[str]] = None) -> int:
    """CLI 入口：解析 → Config → convert → 退出码。任何异常都不得以 traceback 冲给用户。"""
    parser = build_parser()
    args = parser.parse_args(argv)  # 用法错误时 argparse 自行以 2 退出
    try:
        cfg = config_from_args(args)
        stats = convert(
            None if args.infile is None else Path(args.infile),
            None if args.output is None else Path(args.output),
            cfg,
        )
    except CsvToJsonError as exc:
        print(f"csv2json: error: {exc}", file=sys.stderr)
        return EXIT_IO
    except (OSError, UnicodeError) as exc:
        print(f"csv2json: error: {exc}", file=sys.stderr)
        return EXIT_IO
    except csv.Error as exc:
        print(f"csv2json: error: malformed csv: {exc}", file=sys.stderr)
        return EXIT_IO
    print(f"csv2json: {stats.rows} rows, {stats.warnings} warnings", file=sys.stderr)
    return EXIT_OK


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
