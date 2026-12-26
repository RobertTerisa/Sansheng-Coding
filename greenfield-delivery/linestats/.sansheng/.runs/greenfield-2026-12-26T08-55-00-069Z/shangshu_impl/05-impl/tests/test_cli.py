"""Tests for CLI rendering, orchestration, injected streams, and defaults."""

from __future__ import annotations

import argparse
from contextlib import redirect_stderr, redirect_stdout
import io
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from line_stats import InputReadError, LineStats
from line_stats.cli import main, render_json, run


class _NoStdin:
    @property
    def buffer(self) -> object:
        raise AssertionError("stdin must not be accessed while parsing arguments")


class CliTests(unittest.TestCase):
    def test_render_json_is_compact_and_ordered(self) -> None:
        self.assertEqual(
            render_json(LineStats(lines=2, nonempty=1, longest=3)),
            '{"lines":2,"nonempty":1,"longest":3}\n',
        )

    def test_success_from_injected_stdin(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()

        code = main(
            [],
            stdin=io.BytesIO(b"alpha\n\nbeta\n"),
            stdout=stdout,
            stderr=stderr,
        )

        self.assertEqual(code, 0)
        self.assertEqual(stdout.getvalue(), '{"lines":3,"nonempty":2,"longest":5}\n')
        self.assertEqual(stderr.getvalue(), "")

    def test_success_from_explicit_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "notes.txt"
            path.write_bytes("A\r\n\r\nB".encode("utf-8"))
            stdout = io.StringIO()
            stderr = io.StringIO()

            code = main(
                ["--input", str(path)],
                stdin=io.BytesIO(b"ignored"),
                stdout=stdout,
                stderr=stderr,
            )

        self.assertEqual(code, 0)
        self.assertEqual(stdout.getvalue(), '{"lines":3,"nonempty":2,"longest":1}\n')
        self.assertEqual(stderr.getvalue(), "")

    def test_dash_is_forwarded_as_a_literal_file_path(self) -> None:
        stdin = io.BytesIO(b"must not be read")
        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch(
            "line_stats.cli.read_utf8",
            side_effect=InputReadError("-", "missing"),
        ) as reader:
            code = main(["--input", "-"], stdin=stdin, stdout=stdout, stderr=stderr)

        reader.assert_called_once_with("-", stdin=stdin)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "linestats: error: -: missing\n")

    def test_help_uses_injected_stdout_and_preserves_system_exit(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        global_stdout = io.StringIO()
        global_stderr = io.StringIO()

        with redirect_stdout(global_stdout), redirect_stderr(global_stderr):
            with self.assertRaises(SystemExit) as caught:
                main(["--help"], stdin=_NoStdin(), stdout=stdout, stderr=stderr)

        self.assertEqual(caught.exception.code, 0)
        self.assertTrue(stdout.getvalue().startswith("usage: linestats"))
        self.assertEqual(stderr.getvalue(), "")
        self.assertEqual(global_stdout.getvalue(), "")
        self.assertEqual(global_stderr.getvalue(), "")

    def test_usage_errors_use_injected_stderr_and_exit_two(self) -> None:
        cases = [
            (["--bad"], "unrecognized arguments"),
            (["--input"], "expected one argument"),
            (["--in", "notes.txt"], "unrecognized arguments"),
            (["extra"], "unrecognized arguments"),
        ]
        for argv, expected_fragment in cases:
            with self.subTest(argv=argv):
                stdout = io.StringIO()
                stderr = io.StringIO()
                global_stdout = io.StringIO()
                global_stderr = io.StringIO()

                with redirect_stdout(global_stdout), redirect_stderr(global_stderr):
                    with self.assertRaises(SystemExit) as caught:
                        main(argv, stdin=_NoStdin(), stdout=stdout, stderr=stderr)

                self.assertEqual(caught.exception.code, 2)
                self.assertEqual(stdout.getvalue(), "")
                self.assertTrue(stderr.getvalue().startswith("usage: linestats"))
                self.assertIn(expected_fragment, stderr.getvalue())
                self.assertEqual(global_stdout.getvalue(), "")
                self.assertEqual(global_stderr.getvalue(), "")

    def test_file_read_error_returns_one_without_partial_output(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing.txt"
            stdout = io.StringIO()
            stderr = io.StringIO()

            code = main(["--input", str(path)], stdout=stdout, stderr=stderr)

        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertTrue(stderr.getvalue().startswith("linestats: error: "))
        self.assertTrue(stderr.getvalue().endswith("\n"))
        self.assertIn(str(path), stderr.getvalue())
        self.assertNotIn("Traceback", stderr.getvalue())

    def test_invalid_utf8_returns_one_with_source_and_offset(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()

        code = main([], stdin=io.BytesIO(b"ok\xff"), stdout=stdout, stderr=stderr)

        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(
            stderr.getvalue(),
            "linestats: error: standard input: invalid UTF-8 at byte offset 2\n",
        )
        self.assertNotIn("Traceback", stderr.getvalue())

    def test_stdin_oserror_returns_one_with_standard_input_source(self) -> None:
        class FailingReader:
            def read(self) -> bytes:
                raise OSError("read failed")

        stdout = io.StringIO()
        stderr = io.StringIO()

        code = main([], stdin=FailingReader(), stdout=stdout, stderr=stderr)

        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(
            stderr.getvalue(),
            "linestats: error: standard input: read failed\n",
        )

    def test_run_does_not_mask_programming_errors(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        args = argparse.Namespace(input=None)
        with patch("line_stats.cli.read_utf8", side_effect=RuntimeError("bug")):
            with self.assertRaisesRegex(RuntimeError, "bug"):
                run(args, stdin=io.BytesIO(), stdout=stdout, stderr=stderr)

        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "")

    def test_default_streams_cover_success(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        fake_stdin = SimpleNamespace(buffer=io.BytesIO(b"x\n"))

        with patch.object(sys, "stdin", fake_stdin), redirect_stdout(stdout), redirect_stderr(stderr):
            code = main([])

        self.assertEqual(code, 0)
        self.assertEqual(stdout.getvalue(), '{"lines":1,"nonempty":1,"longest":1}\n')
        self.assertEqual(stderr.getvalue(), "")

    def test_default_streams_cover_help_and_usage_error(self) -> None:
        with patch.object(sys, "stdin", _NoStdin()):
            help_stdout = io.StringIO()
            help_stderr = io.StringIO()
            with redirect_stdout(help_stdout), redirect_stderr(help_stderr):
                with self.assertRaises(SystemExit) as caught_help:
                    main(["--help"])
            self.assertEqual(caught_help.exception.code, 0)
            self.assertTrue(help_stdout.getvalue().startswith("usage: linestats"))
            self.assertEqual(help_stderr.getvalue(), "")

            error_stdout = io.StringIO()
            error_stderr = io.StringIO()
            with redirect_stdout(error_stdout), redirect_stderr(error_stderr):
                with self.assertRaises(SystemExit) as caught_error:
                    main(["--bad"])
            self.assertEqual(caught_error.exception.code, 2)
            self.assertEqual(error_stdout.getvalue(), "")
            self.assertIn("usage: linestats", error_stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
