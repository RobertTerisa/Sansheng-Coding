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
        return {
            "lines": self.lines,
            "nonempty": self.nonempty,
            "longest": self.longest,
        }
