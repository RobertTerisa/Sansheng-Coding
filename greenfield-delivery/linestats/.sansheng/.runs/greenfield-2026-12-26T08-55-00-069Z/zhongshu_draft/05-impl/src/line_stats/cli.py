"""Command-line parsing and the thin input-to-output adapter."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from typing import BinaryIO, TextIO

from .model import LineStats


def build_parser() -> argparse.ArgumentParser:
    """Build the complete public CLI grammar without performing any I/O."""
    parser = argparse.ArgumentParser(
        prog="linestats",
        description="Report line, nonempty-line, and longest-line counts as JSON.",
        allow_abbrev=False,
    )
    parser.add_argument(
        "--input",
        metavar="PATH",
        default=None,
        help="UTF-8 file to analyze (omit to read standard input)",
    )
    return parser


def render_json(stats: LineStats) -> str:
    """Render one compact JSON object followed by one newline."""
    raise NotImplementedError("JSON rendering belongs to the implementation phase")


def run(
    args: argparse.Namespace,
    *,
    stdin: BinaryIO,
    stdout: TextIO,
    stderr: TextIO,
) -> int:
    """Implement read -> analyze -> render -> write, mapping only modeled input errors."""
    raise NotImplementedError("CLI orchestration belongs to the implementation phase")


def main(
    argv: Sequence[str] | None = None,
    *,
    stdin: BinaryIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Console-script entry point; help and usage errors follow argparse behavior."""
    import sys

    args = build_parser().parse_args(argv)
    return run(
        args,
        stdin=sys.stdin.buffer if stdin is None else stdin,
        stdout=sys.stdout if stdout is None else stdout,
        stderr=sys.stderr if stderr is None else stderr,
    )
