"""所有可预期失败共用这一个异常，由 CLI 单点翻译成退出码。

约定：模块内部只抛 CsvToJsonError（或让它自然冒泡），不要 ``sys.exit``。
"""

from __future__ import annotations

EXIT_OK = 0
EXIT_DATA = 1
EXIT_USAGE = 2
EXIT_IO = 3


class CsvToJsonError(Exception):
    """可预期的转换失败。``exit_code`` 决定进程退出码。"""

    def __init__(self, message: str, *, exit_code: int = EXIT_DATA) -> None:
        super().__init__(message)
        self.message = message
        self.exit_code = exit_code
