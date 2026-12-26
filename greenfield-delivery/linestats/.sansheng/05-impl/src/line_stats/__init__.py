"""Public, import-safe surface of the line_stats toolkit."""

from .counter import analyze_text
from .errors import InputReadError, InvalidUtf8Error, LineStatsError
from .model import LineStats
from .reader import read_utf8

__all__ = [
    "InputReadError",
    "InvalidUtf8Error",
    "LineStats",
    "LineStatsError",
    "analyze_text",
    "read_utf8",
]
