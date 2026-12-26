"""csv2json —— 零依赖 CSV → JSON 小工具。

公开 API 只有三项：Options 配置对象、convert_text、convert_file。
命令行入口见 ``python -m csv2json``（cli.py）。
"""

from .errors import Csv2JsonError, CsvParseError, Csv2JsonUsageError
from .model import Record, Options, VERSION
from .convert import convert_file, convert_text, load_records

__version__ = VERSION

__all__ = [
    "Csv2JsonError",
    "CsvParseError",
    "Csv2JsonUsageError",
    "Options",
    "Record",
    "convert_file",
    "convert_text",
    "load_records",
    "__version__",
]
