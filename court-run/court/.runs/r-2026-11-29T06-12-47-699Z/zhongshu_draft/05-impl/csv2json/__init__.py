"""csv2json —— 极简 .csv → .json 转换工具（仅标准库，零依赖）。

用法：
    python -m csv2json data.csv
    python -m csv2json data.csv -o data.json --types
"""

from __future__ import annotations

from .coerce import coerce_value
from .errors import CsvToJsonError
from .mapper import iter_records
from .reader import iter_rows, iter_rows_from_stream
from .writer import write_records

__version__ = "0.1.0"
__all__ = [
    "CsvToJsonError",
    "__version__",
    "coerce_value",
    "iter_records",
    "iter_rows",
    "iter_rows_from_stream",
    "write_records",
]
