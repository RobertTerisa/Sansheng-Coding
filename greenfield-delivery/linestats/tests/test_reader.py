"""Tests for binary I/O and strict UTF-8 decoding."""

from __future__ import annotations

import io
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import mock_open, patch

from line_stats import InputReadError, InvalidUtf8Error, LineStatsError, read_utf8


class _ExplodingReader:
    def read(self) -> bytes:
        raise AssertionError("injected stdin must not be read when a path is supplied")


class _FailingReader:
    def __init__(self, error: OSError) -> None:
        self.error = error

    def read(self) -> bytes:
        raise self.error


class ReadUtf8Tests(unittest.TestCase):
    def test_file_and_stdin_preserve_bytes_as_text(self) -> None:
        raw_text = "\ufeffA\r\n\x00\rB\n"
        raw_bytes = raw_text.encode("utf-8")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sample.txt"
            path.write_bytes(raw_bytes)

            self.assertEqual(read_utf8(path), raw_text)
            self.assertEqual(read_utf8(str(path)), raw_text)
            self.assertEqual(read_utf8(path, stdin=_ExplodingReader()), raw_text)

        self.assertEqual(read_utf8(stdin=io.BytesIO(raw_bytes)), raw_text)

    def test_default_stdin_uses_binary_buffer(self) -> None:
        fake_stdin = SimpleNamespace(buffer=io.BytesIO(b"alpha\r\n"))
        with patch.object(sys, "stdin", fake_stdin):
            self.assertEqual(read_utf8(), "alpha\r\n")

    def test_dash_is_opened_as_a_literal_path(self) -> None:
        with patch("builtins.open", mock_open(read_data=b"from dash file")) as opened:
            self.assertEqual(read_utf8("-"), "from dash file")

        opened.assert_called_once_with("-", "rb")

    def test_invalid_utf8_from_stdin_reports_exact_offset(self) -> None:
        with self.assertRaises(InvalidUtf8Error) as caught:
            read_utf8(stdin=io.BytesIO(b"ok\xfftail"))

        error = caught.exception
        self.assertIsInstance(error, LineStatsError)
        self.assertEqual(error.source, "standard input")
        self.assertEqual(error.byte_offset, 2)
        self.assertIsInstance(error.__cause__, UnicodeDecodeError)
        self.assertIn("standard input", str(error))
        self.assertIn("2", str(error))

    def test_invalid_utf8_from_file_uses_path_as_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "broken.txt"
            path.write_bytes(b"A\xc3")

            with self.assertRaises(InvalidUtf8Error) as caught:
                read_utf8(path)

        self.assertEqual(caught.exception.source, str(path))
        self.assertEqual(caught.exception.byte_offset, 1)

    def test_missing_file_is_mapped_to_input_read_error(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing.txt"
            with self.assertRaises(InputReadError) as caught:
                read_utf8(path)

        error = caught.exception
        self.assertIsInstance(error, LineStatsError)
        self.assertEqual(error.source, str(path))
        self.assertTrue(error.reason)
        self.assertIsInstance(error.__cause__, OSError)
        self.assertIn(str(path), str(error))

    def test_stdin_read_error_is_mapped_without_truncation(self) -> None:
        reason = "virtual disk failure " + ("x" * 300)
        with self.assertRaises(InputReadError) as caught:
            read_utf8(stdin=_FailingReader(OSError(reason)))

        error = caught.exception
        self.assertEqual(error.source, "standard input")
        self.assertEqual(error.reason, reason)
        self.assertIsInstance(error.__cause__, OSError)


if __name__ == "__main__":
    unittest.main()
