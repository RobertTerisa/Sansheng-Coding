"""Binary input and strict UTF-8 decoding boundary."""

from __future__ import annotations

import os
import sys
from typing import BinaryIO

from .errors import InputReadError, InvalidUtf8Error


def read_utf8(
    path: str | os.PathLike[str] | None = None,
    *,
    stdin: BinaryIO | None = None,
) -> str:
    """Read a file, or binary stdin when ``path`` is None, using strict UTF-8.

    The implementation must preserve newline bytes for the decoder, preserve a
    leading BOM as U+FEFF, and translate ``OSError`` and ``UnicodeDecodeError``
    into ``InputReadError`` and ``InvalidUtf8Error`` from ``line_stats.errors``.
    """
    source = "standard input" if path is None else os.fspath(path)

    try:
        if path is None:
            stream = sys.stdin.buffer if stdin is None else stdin
            data = stream.read()
        else:
            with open(path, "rb") as stream:
                data = stream.read()
    except OSError as exc:
        raise InputReadError(source, str(exc)) from exc

    try:
        return data.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise InvalidUtf8Error(source, exc.start) from exc
