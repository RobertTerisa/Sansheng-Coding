"""Immutable result types shared by the library and CLI."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class LineStats:
    """Counts for one already-decoded text."""

    lines: int
    nonempty: int
    longest: int

    def as_dict(self) -> dict[str, int]:
        """Return keys in the public JSON order: lines, nonempty, longest."""
        raise NotImplementedError("result serialization belongs to the implementation phase")
