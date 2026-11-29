# -*- coding: utf-8 -*-
"""csv2json 的行为测试（仅标准库 unittest）。

运行：
    python -m unittest discover -s 05-impl/tests -v
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import csv2json  # noqa: E402


def convert_text(text, **kwargs):
    """把 CSV 文本喂给 convert，返回 (解析后的 JSON, 记录条数, 原始输出文本)。"""
    sink = io.StringIO()
    count = csv2json.convert(io.StringIO(text), sink, **kwargs)
    raw = sink.getvalue()
    return json.loads(raw), count, raw


class ParseTests(unittest.TestCase):
    def test_basic_two_columns(self):
        data, count, raw = convert_text("a,b\n1,2\n3,4\n")
        self.assertEqual(data, [{"a": "1", "b": "2"}, {"a": "3", "b": "4"}])
        self.assertEqual(count, 2)
        self.assertTrue(raw.endswith("]\n"))

    def test_values_are_strings_by_default(self):
        data, _, _ = convert_text("n\n007\n")
        self.assertEqual(data, [{"n": "007"}])

    def test_quoted_comma_and_multiline(self):
        data, _, _ = convert_text('"a,b",c\n"1\n2",3\n')
        self.assertEqual(data, [{"a,b": "1\n2", "c": "3"}])

    def test_crlf_line_endings(self):
        data, _, _ = convert_text("a,b\r\n1,2\r\n")
        self.assertEqual(data, [{"a": "1", "b": "2"}])

    def test_empty_input_is_empty_array(self):
        for text in ("", "\n", "\n\n"):
            data, count, _ = convert_text(text)
            self.assertEqual(data, [])
            self.assertEqual(count, 0)

    def test_header_only(self):
        data, count, _ = convert_text("a,b\n")
        self.assertEqual(data, [])
        self.assertEqual(count, 0)

    def test_blank_lines_are_skipped(self):
        data, count, _ = convert_text("a,b\n\n1,2\n\n")
        self.assertEqual(data, [{"a": "1", "b": "2"}])
        self.assertEqual(count, 1)

    def test_header_is_trimmed(self):
        data, _, _ = convert_text(" a , b \n1,2\n")
        self.assertEqual(data, [{"a": "1", "b": "2"}])

    def test_duplicate_header_raises(self):
        with self.assertRaises(csv2json.DataError):
            convert_text("a,a\n1,2\n")

    def test_blank_header_raises(self):
        with self.assertRaises(csv2json.DataError):
            convert_text("a,\n1,2\n")

    def test_no_header_generates_keys(self):
        data, _, _ = convert_text("1,2\n3,4\n", has_header=False)
        self.assertEqual(data, [{"col1": "1", "col2": "2"}, {"col1": "3", "col2": "4"}])

    def test_tab_delimiter(self):
        data, _, _ = convert_text("a\tb\n1\t2\n", delimiter=r"\t")
        self.assertEqual(data, [{"a": "1", "b": "2"}])

    def test_non_ascii_is_not_escaped(self):
        data, _, raw = convert_text("名称\n中东\n")
        self.assertEqual(data, [{"名称": "中东"}])
        self.assertIn("中东", raw)


class TypedTests(unittest.TestCase):
    def test_typed_numbers_bools_null(self):
        data, _, _ = convert_text(
            "i,f,t,n,e\n42,1.5,TRUE,null,\n", typed=True
        )
        self.assertEqual(data, [{"i": 42, "f": 1.5, "t": True, "n": None, "e": None}])

    def test_typed_keeps_leading_zero(self):
        data, _, _ = convert_text("zip\n007\n", typed=True)
        self.assertEqual(data, [{"zip": "007"}])

    def test_typed_keeps_arbitrary_text(self):
        data, _, _ = convert_text("x\nnan\n12abc\n", typed=True)
        self.assertEqual(data, [{"x": "nan"}, {"x": "12abc"}])


class RaggedTests(unittest.TestCase):
    def test_error_policy_is_default(self):
        with self.assertRaises(csv2json.DataError):
            convert_text("a,b\n1\n")

    def test_error_policy_on_extra_fields(self):
        with self.assertRaises(csv2json.DataError):
            convert_text("a,b\n1,2,3\n")

    def test_pad_policy(self):
        data, _, _ = convert_text("a,b\n1\n", on_ragged="pad", typed=True)
        self.assertEqual(data, [{"a": 1, "b": None}])

    def test_truncate_policy(self):
        data, _, _ = convert_text("a,b\n1,2,3\n", on_ragged="truncate")
        self.assertEqual(data, [{"a": "1", "b": "2"}])

    def test_pad_without_typed_gives_empty_string(self):
        data, _, _ = convert_text("a,b\n1\n", on_ragged="pad")
        self.assertEqual(data, [{"a": "1", "b": ""}])


class IndentTests(unittest.TestCase):
    def test_indent_output_is_valid_and_multiline(self):
        data, _, raw = convert_text("a,b\n1,2\n", indent=2)
        self.assertEqual(data, [{"a": "1", "b": "2"}])
        self.assertIn("\n", raw)
        self.assertIn('"a": "1"', raw)


class CliTests(unittest.TestCase):
    def test_main_writes_file_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "in.csv")
            dst = os.path.join(tmp, "out.json")
            with open(src, "w", encoding="utf-8", newline="") as handle:
                handle.write("a,b\n1,2\n")
            code = csv2json.main([src, "-o", dst, "--typed"])
            self.assertEqual(code, csv2json.EXIT_OK)
            with open(dst, "r", encoding="utf-8") as handle:
                self.assertEqual(json.load(handle), [{"a": 1, "b": 2}])
            self.assertFalse(os.path.exists(dst + ".tmp"))

    def test_main_reads_bom_from_excel_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "bom.csv")
            with open(src, "wb") as handle:
                handle.write(b"\xef\xbb\xbfa,b\r\n1,2\r\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = csv2json.main([src])
            self.assertEqual(code, csv2json.EXIT_OK)
            self.assertEqual(json.loads(out.getvalue()), [{"a": "1", "b": "2"}])

    def test_main_bad_delimiter_is_usage_error(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as ctx:
                csv2json.main(["-", "-d", "ab"])
        self.assertEqual(ctx.exception.code, csv2json.EXIT_USAGE)

    def test_main_ragged_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "bad.csv")
            with open(src, "w", encoding="utf-8", newline="") as handle:
                handle.write("a,b\n1\n")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = csv2json.main([src])
            self.assertEqual(code, csv2json.EXIT_DATA)
            self.assertIn("csv2json:", err.getvalue())

    def test_main_missing_file_is_io_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            with contextlib.redirect_stderr(io.StringIO()):
                code = csv2json.main([os.path.join(tmp, "nope.csv")])
            self.assertEqual(code, csv2json.EXIT_IO)

    def test_main_failed_run_leaves_no_temp_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "bad.csv")
            dst = os.path.join(tmp, "out.json")
            with open(src, "w", encoding="utf-8", newline="") as handle:
                handle.write("a,a\n1,2\n")
            with contextlib.redirect_stderr(io.StringIO()):
                code = csv2json.main([src, "-o", dst])
            self.assertEqual(code, csv2json.EXIT_DATA)
            self.assertFalse(os.path.exists(dst))
            self.assertFalse(os.path.exists(dst + ".tmp"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
