"""Expected input failures with structured details for CLI rendering."""

from __future__ import annotations


class LineStatsError(Exception):
    """Base class for input failures that should produce a diagnostic, not a traceback."""


class InputReadError(LineStatsError):
    """A file or stdin could not be read."""

    source: str
    reason: str

    def __init__(self, source: str, reason: str) -> None:
        raise NotImplementedError("input error construction belongs to the implementation phase")


class InvalidUtf8Error(LineStatsError):
    """Input bytes failed strict UTF-8 decoding."""

    source: str
    byte_offset: int

    def __init__(self, source: str, byte_offset: int) -> None:
        raise NotImplementedError("decode error construction belongs to the implementation phase")
