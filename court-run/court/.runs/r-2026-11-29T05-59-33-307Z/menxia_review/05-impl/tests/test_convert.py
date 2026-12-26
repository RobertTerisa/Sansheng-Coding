"""契约测试：固定 cli/convert 的对外行为。

本轮环境不允许装包，pytest 不可用；这些用例是**行为规格**，门下一轮落地时可执行。
运行方式（有 pytest 时）: ``python -m pytest 05-impl/tests -q``
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from csv2json import Options, convert_text  # noqa: E402
from csv2json.cli import main  # noqa: E402
from csv2json.errors import CsvParseError  # noqa: E402

SAMPLE = "name,age\nAlice,30\nBob,25\n"


def test_array_output_is_string_values_by_default():
    assert json.loads(convert_text(SAMPLE)) == [
        {"name": "Alice", "age": "30"},
        {"name": "Bob", "age": "25"},
    ]


def test_infer_types_is_opt_in():
    records = json.loads(convert_text(SAMPLE, Options(infer_types=True)))
    assert records[0]["age"] == 30


def test_jsonl_output_has_one_object_per_line():
    text = convert_text(SAMPLE, Options(output="jsonl"))
    lines = [line for line in text.splitlines() if line]
    assert len(lines) == 2
    assert json.loads(lines[0])["name"] == "Alice"


def test_blank_rows_are_skipped():
    text = convert_text("a,b\n1,2\n,\n3,4\n")
    assert len(json.loads(text)) == 2


def test_quoted_comma_stays_in_one_cell():
    records = json.loads(convert_text('name,city\n"Li, Lei",Beijing\n'))
    assert records[0]["name"] == "Li, Lei"


def test_ragged_row_raises():
    try:
        convert_text("a,b\n1,2,3\n")
    except CsvParseError as exc:
        assert exc.lineno == 2
    else:  # pragma: no cover
        raise AssertionError("列数不符应当抛 CsvParseError")


def test_empty_input_raises():
    try:
        convert_text("")
    except CsvParseError:
        pass
    else:  # pragma: no cover
        raise AssertionError("空输入应当抛 CsvParseError")


def test_cli_exit_codes(tmp_path=None):
    import tempfile

    workdir = tempfile.mkdtemp(prefix="csv2json-test-")
    src = os.path.join(workdir, "in.csv")
    dst = os.path.join(workdir, "out.json")
    with open(src, "w", encoding="utf-8", newline="") as handle:
        handle.write(SAMPLE)

    assert main([src, "-o", dst]) == 0
    with open(dst, "r", encoding="utf-8") as handle:
        assert json.load(handle)[0]["name"] == "Alice"

    assert main([os.path.join(workdir, "missing.csv")]) == 1
    assert main([src, "--jsonl", "--indent", "2"]) == 1


def test_duplicate_header_names_are_deduped():
    records = json.loads(convert_text("a,a\n1,2\n"))
    assert records[0]["a"] == "1"
    assert records[0]["a_2"] == "2"
