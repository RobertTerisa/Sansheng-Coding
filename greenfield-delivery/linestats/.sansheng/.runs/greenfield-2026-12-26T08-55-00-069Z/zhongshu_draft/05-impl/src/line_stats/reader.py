"""Binary input and strict UTF-8 decoding boundary."""

from __future__ import annotations

import os
from typing import BinaryIO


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
    raise NotImplementedError("UTF-8 reading and error mapping belong to the implementation phase")
