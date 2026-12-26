"""Structural checks for the candidate interface; these are not feature tests."""

from __future__ import annotations

import unittest

import line_stats
from line_stats.cli import build_parser


class PublicSurfaceTests(unittest.TestCase):
    def test_public_exports_are_exact(self) -> None:
        self.assertEqual(
            line_stats.__all__,
            [
                "InputReadError",
                "InvalidUtf8Error",
                "LineStats",
                "LineStatsError",
                "analyze_text",
                "read_utf8",
            ],
        )
        for name in line_stats.__all__:
            self.assertTrue(hasattr(line_stats, name), name)

    def test_cli_exposes_only_the_documented_input_option(self) -> None:
        parser = build_parser()
        option_strings = [
            option
            for action in parser._actions
            for option in action.option_strings
        ]
        self.assertEqual(option_strings, ["-h", "--help", "--input"])
        self.assertFalse(parser.allow_abbrev)
        self.assertEqual(parser.prog, "linestats")
        args = parser.parse_args(["--input", "notes.txt"])
        self.assertEqual(args.input, "notes.txt")
        self.assertIsNone(parser.parse_args([]).input)
