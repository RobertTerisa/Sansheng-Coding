"""Executable placeholders for the thin command-line contract.

The adapter has no independent formatting or name validation rules to test.
"""

import unittest


@unittest.skip("Skeleton only: enable and complete these cases with cli.py.")
class CliContractTests(unittest.TestCase):
    def test_one_name_prints_greeting_and_exits_zero(self) -> None:
        """Observe a successful subprocess through stdout, stderr, and exit code."""

    def test_missing_or_extra_arguments_are_usage_errors(self) -> None:
        """Wrong arity exits 2 without calling the greeting rule."""

    def test_empty_argument_is_reported_as_domain_error(self) -> None:
        """The adapter maps ValueError to exit 2 without a traceback."""

    def test_help_prints_usage_without_greeting(self) -> None:
        """Help exits 0 and documents the real options."""

    def test_double_dash_allows_a_name_starting_with_hyphen(self) -> None:
        """The separator is handled by the adapter, not by greet()."""

    def test_unknown_option_is_a_usage_error(self) -> None:
        """Option parsing stays outside the greeting rule."""


if __name__ == "__main__":
    unittest.main()
