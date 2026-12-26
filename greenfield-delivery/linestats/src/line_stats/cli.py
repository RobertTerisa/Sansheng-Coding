"""Command-line parsing and the thin input-to-output adapter."""

from __future__ import annotations

import argparse
import io
import json
from collections.abc import Sequence
from contextlib import redirect_stderr, redirect_stdout
from typing import BinaryIO, TextIO

from .counter import analyze_text
from .errors import InputReadError, InvalidUtf8Error
from .model import LineStats
from .reader import read_utf8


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
    return json.dumps(stats.as_dict(), separators=(",", ":")) + "\n"


def _render_error(error: InputReadError | InvalidUtf8Error) -> str:
    if isinstance(error, InvalidUtf8Error):
        detail = f"{error.source}: invalid UTF-8 at byte offset {error.byte_offset}"
    else:
        detail = f"{error.source}: {error.reason}"
    return f"linestats: error: {detail}\n"


def _preserve_lf(stream: TextIO) -> None:
    """Keep the documented LF terminator when production stdout/stderr is a Windows text stream."""
    if isinstance(stream, io.TextIOWrapper):
        stream.reconfigure(newline="\n")


def run(
    args: argparse.Namespace,
    *,
    stdin: BinaryIO,
    stdout: TextIO,
    stderr: TextIO,
) -> int:
    """Implement read -> analyze -> render -> write, mapping only modeled input errors."""
    try:
        text = read_utf8(args.input, stdin=stdin)
    except (InputReadError, InvalidUtf8Error) as error:
        stderr.write(_render_error(error))
        return 1

    stats = analyze_text(text)
    rendered = render_json(stats)
    stdout.write(rendered)
    return 0


def main(
    argv: Sequence[str] | None = None,
    *,
    stdin: BinaryIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Console-script entry point; help and usage errors follow argparse behavior."""
    import sys

    if stdout is None:
        output = sys.stdout
        _preserve_lf(output)
    else:
        output = stdout
    if stderr is None:
        diagnostics = sys.stderr
        _preserve_lf(diagnostics)
    else:
        diagnostics = stderr
    with redirect_stdout(output), redirect_stderr(diagnostics):
        args = build_parser().parse_args(argv)
    return run(
        args,
        stdin=sys.stdin.buffer if stdin is None else stdin,
        stdout=output,
        stderr=diagnostics,
    )
