"""Expected input failures with structured details for CLI rendering."""

from __future__ import annotations


class LineStatsError(Exception):
    """Base class for input failures that should produce a diagnostic, not a traceback."""


class InputReadError(LineStatsError):
    """A file or stdin could not be read."""

    source: str
    reason: str

    def __init__(self, source: str, reason: str) -> None:
        self.source = source
        self.reason = reason
        super().__init__(f"{source}: {reason}")


class InvalidUtf8Error(LineStatsError):
    """Input bytes failed strict UTF-8 decoding."""

    source: str
    byte_offset: int

    def __init__(self, source: str, byte_offset: int) -> None:
        self.source = source
        self.byte_offset = byte_offset
        super().__init__(f"{source}: invalid UTF-8 at byte offset {byte_offset}")
