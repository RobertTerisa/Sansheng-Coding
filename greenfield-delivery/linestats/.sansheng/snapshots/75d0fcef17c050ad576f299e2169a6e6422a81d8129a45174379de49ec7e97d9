"""Pure text analysis; this module performs no I/O."""

from __future__ import annotations

from .model import LineStats


def analyze_text(text: str) -> LineStats:
    """Count lines using ``str.splitlines`` semantics, nonempty lines, and longest length.

    The implementation must follow the edge cases fixed in ``02-arch.md`` and must
    not read files, decode bytes, print output, or normalize Unicode.
    """
    lines = text.splitlines()
    return LineStats(
        lines=len(lines),
        nonempty=sum(1 for line in lines if line),
        longest=max((len(line) for line in lines), default=0),
    )
