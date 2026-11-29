"""异常层次。叶子模块：不导入本包其它模块，避免循环依赖。"""

from typing import Any


class Csv2JsonError(Exception):
    """本工具所有可预期错误的基类。

    命令行层捕获它并转成 ``csv2json: <原因>`` 的 stderr 消息 + 退出码 1。
    """


class Csv2JsonUsageError(Csv2JsonError):
    """参数组合非法（例如 --jsonl 与 --indent 同时使用）。"""


class CsvParseError(Csv2JsonError):
    """CSV 结构错误：空输入、列数与表头不符等。

    Attributes:
        lineno: 出错的数据行号（1 基）；无法定位时为 None。
    """

    def __init__(self, message: str, lineno: Any = None) -> None:
        super().__init__(message)
        self.lineno = lineno
