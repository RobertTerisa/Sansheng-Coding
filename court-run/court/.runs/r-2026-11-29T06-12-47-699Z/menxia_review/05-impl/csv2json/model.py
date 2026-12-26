"""配置对象与公共类型。只依赖 errors，不依赖任何业务模块。"""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence

from .errors import Csv2JsonUsageError

VERSION = "0.1.0"

#: 一条输出记录：JSON 对象，键来自表头。
Record = Dict[str, Any]

#: 支持的输出模式。新增模式时只需扩展本集合与 writer.dumps 的分支。
OUTPUT_MODES = ("array", "jsonl")


@dataclass
class Options:
    """一次转换的全部可调项；CLI 参数只是它的一层薄封装。"""

    # --- 解析 ---
    delimiter: str = ","
    quotechar: str = '"'
    encoding: str = "utf-8-sig"          # 读文件用；utf-8-sig 顺手吃掉 BOM
    header: Optional[Sequence[str]] = None  # 非 None 表示输入无表头，用该序列当键
    skip_blank_rows: bool = True

    # --- 值处理 ---
    infer_types: bool = False            # 默认关闭：不做 007 -> 7 这类静默改写

    # --- 输出 ---
    output: str = "array"                # "array" | "jsonl"，见 OUTPUT_MODES
    indent: Optional[int] = None          # json.dumps 的 indent，None 表示紧凑输出
    sort_keys: bool = False

    extra: Dict[str, Any] = field(default_factory=dict)  # 方案 B 的预留位

    def validate(self) -> "Options":
        """做一次便宜的合法性检查，非法时抛 Csv2JsonUsageError。"""
        if self.output not in OUTPUT_MODES:
            raise Csv2JsonUsageError(
                "未知的输出模式: %r（可选: %s）" % (self.output, ", ".join(OUTPUT_MODES))
            )
        if len(self.delimiter) != 1:
            raise Csv2JsonUsageError("分隔符必须是单个字符，收到 %r" % (self.delimiter,))
        if self.output == "jsonl" and self.indent is not None:
            raise Csv2JsonUsageError("--jsonl 与 --indent 不能同时使用")
        return self


def default_options() -> Options:
    """返回一份校验过的默认配置。"""
    return Options().validate()


def as_header_list(value: Optional[str]) -> Optional[List[str]]:
    """把 ``--header a,b,c`` 这样的字符串切成列名序列。"""
    if value is None:
        return None
    return [part.strip() for part in value.split(",")]
