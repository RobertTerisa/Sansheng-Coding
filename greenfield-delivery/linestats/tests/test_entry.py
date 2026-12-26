"""Packaging metadata and real module-entry subprocess tests."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tomllib
import unittest


PROJECT_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = PROJECT_ROOT / "src"


def run_module(*arguments: str, input_bytes: bytes | None = None) -> subprocess.CompletedProcess[bytes]:
    environment = os.environ.copy()
    existing_path = environment.get("PYTHONPATH")
    environment["PYTHONPATH"] = (
        str(SOURCE_ROOT)
        if not existing_path
        else str(SOURCE_ROOT) + os.pathsep + existing_path
    )
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    return subprocess.run(
        [sys.executable, "-B", "-m", "line_stats", *arguments],
        cwd=PROJECT_ROOT,
        env=environment,
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )


class PackagingTests(unittest.TestCase):
    def test_pyproject_declares_package_and_console_entry(self) -> None:
        metadata = tomllib.loads((PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8"))

        self.assertEqual(metadata["project"]["name"], "linestats")
        self.assertEqual(metadata["project"]["dependencies"], [])
        self.assertEqual(metadata["project"]["scripts"], {"linestats": "line_stats.cli:main"})
        self.assertEqual(metadata["build-system"]["build-backend"], "setuptools.build_meta")
        self.assertEqual(metadata["tool"]["setuptools"]["package-dir"], {"": "src"})


class ModuleEntryTests(unittest.TestCase):
    def test_python_m_help_reaches_the_parser(self) -> None:
        result = run_module("--help")

        self.assertEqual(result.returncode, 0)
        self.assertTrue(result.stdout.startswith(b"usage: linestats"))
        self.assertEqual(result.stderr, b"")

    def test_python_m_runs_the_complete_data_path(self) -> None:
        result = run_module(input_bytes=b"alpha\n\nbeta\n")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b'{"lines":3,"nonempty":2,"longest":5}\n')
        self.assertEqual(result.stderr, b"")

    def test_python_m_presents_modeled_errors_without_traceback(self) -> None:
        result = run_module(input_bytes=b"ok\xff")

        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(
            result.stderr,
            b"linestats: error: standard input: invalid UTF-8 at byte offset 2\n",
        )
        self.assertNotIn(b"Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()
