"""Business-rule tests for pure text counting."""

from __future__ import annotations

from dataclasses import FrozenInstanceError
import unittest

from line_stats import LineStats, analyze_text


class AnalyzeTextTests(unittest.TestCase):
    def test_table_driven_line_cases(self) -> None:
        cases = [
            ("empty", "", (0, 0, 0)),
            ("plain text", "alpha", (1, 1, 5)),
            ("LF", "a\nbb", (2, 2, 2)),
            ("CRLF", "a\r\nbb\r\n", (2, 2, 2)),
            ("CR", "a\rbb", (2, 2, 2)),
            ("single trailing newline", "abc\n", (1, 1, 3)),
            ("one empty line", "\n", (1, 0, 0)),
            ("trailing consecutive empty lines", "a\n\n", (2, 1, 1)),
            ("whitespace-only line", " \t\n", (1, 1, 2)),
            ("BOM counts as a character", "\ufeff\n", (1, 1, 1)),
            ("NUL is a character", "\x00\n", (1, 1, 1)),
            ("supplementary code points", "😀😀\n😀", (2, 2, 2)),
            ("combining code point", "A\u0301\nA", (2, 2, 2)),
            ("surrogate code point", "\ud800\nxx", (2, 2, 2)),
        ]
        for name, text, expected in cases:
            with self.subTest(name=name):
                self.assertEqual(
                    analyze_text(text),
                    LineStats(lines=expected[0], nonempty=expected[1], longest=expected[2]),
                )

    def test_other_splitlines_boundaries(self) -> None:
        separators = ["\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]
        for separator in separators:
            with self.subTest(separator=ascii(separator)):
                self.assertEqual(
                    analyze_text(f"a{separator}bb"),
                    LineStats(lines=2, nonempty=2, longest=2),
                )

    def test_as_dict_has_fixed_key_order_and_returns_a_new_dict(self) -> None:
        stats = LineStats(lines=3, nonempty=2, longest=7)
        result = stats.as_dict()

        self.assertEqual(result, {"lines": 3, "nonempty": 2, "longest": 7})
        self.assertEqual(list(result), ["lines", "nonempty", "longest"])

        result["lines"] = 99
        self.assertEqual(stats.lines, 3)
        self.assertIsNot(result, stats.as_dict())

    def test_result_is_immutable(self) -> None:
        stats = LineStats(lines=1, nonempty=1, longest=1)
        with self.assertRaises(FrozenInstanceError):
            stats.lines = 2  # type: ignore[misc]


if __name__ == "__main__":
    unittest.main()
