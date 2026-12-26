"""冒烟单测：只用标准库 unittest，不需要装 pytest。

    python -m unittest discover -s tests -t .
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from csv2json.cli import main  # noqa: E402
from csv2json.coerce import coerce_value  # noqa: E402
from csv2json.errors import CsvToJsonError  # noqa: E402
from csv2json.mapper import iter_records  # noqa: E402
from csv2json.writer import iter_json_array, write_records  # noqa: E402


class MapperTest(unittest.TestCase):
    def test_header_becomes_keys(self):
        rows = [["name", "age"], ["ada", "36"]]
        self.assertEqual(list(iter_records(rows)), [{"name": "ada", "age": "36"}])

    def test_no_header_generates_column_keys(self):
        rows = [["a", "b"]]
        self.assertEqual(
            list(iter_records(rows, has_header=False)),
            [{"column_1": "a", "column_2": "b"}],
        )

    def test_ragged_row_raises(self):
        with self.assertRaises(CsvToJsonError):
            list(iter_records([["a", "b"], ["1"]]))

    def test_ragged_row_padded_when_allowed(self):
        rows = [["a", "b"], ["1"]]
        self.assertEqual(list(iter_records(rows, strict=False)), [{"a": "1", "b": ""}])

    def test_empty_input_is_empty(self):
        self.assertEqual(list(iter_records([])), [])


class CoerceTest(unittest.TestCase):
    def test_disabled_keeps_strings(self):
        self.assertEqual(coerce_value("007"), "007")

    def test_enabled_converts(self):
        self.assertEqual(coerce_value("007", enabled=True), 7)
        self.assertEqual(coerce_value("1.5", enabled=True), 1.5)
        self.assertIs(coerce_value("true", enabled=True), True)
        self.assertIsNone(coerce_value("", enabled=True))

    def test_non_finite_stays_string(self):
        self.assertEqual(coerce_value("nan", enabled=True), "nan")


class WriterTest(unittest.TestCase):
    def test_array_shape_without_indent(self):
        chunks = list(iter_json_array([{"a": "1"}, {"a": "2"}], indent=0))
        self.assertEqual("".join(chunks), '[{"a": "1"},{"a": "2"}]')

    def test_empty_array(self):
        self.assertEqual("".join(iter_json_array([], indent=2)), "[]")

    def test_write_returns_count(self):
        out = io.StringIO()
        self.assertEqual(write_records([{"a": "1"}], out, indent=0), 1)
        self.assertIn('"a"', out.getvalue())


class CliTest(unittest.TestCase):
    def test_csv_file_to_json_file(self):
        with tempfile.TemporaryDirectory() as workdir:
            source = os.path.join(workdir, "in.csv")
            target = os.path.join(workdir, "out.json")
            with open(source, "w", encoding="utf-8", newline="") as handle:
                handle.write("name,age\nada,36\n")
            self.assertEqual(main([source, "-o", target]), 0)
            with open(target, "r", encoding="utf-8") as handle:
                self.assertIn('"name": "ada"', handle.read())

    def test_missing_file_exits_io(self):
        self.assertEqual(main(["does-not-exist.csv"]), 3)


if __name__ == "__main__":
    unittest.main()
