#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""csv2json 的验收骨架（标准库 unittest，零依赖）。

骨架阶段的纪律：
  * 用例清单已按 02-arch.md §7「验证计划」1:1 列全，实现阶段**只填断言，不增删用例**；
  * `IMPLEMENTED` 为 False 时全员 skip，因此骨架本身 `python -m unittest` 必绿；
  * 实现完成后把 `IMPLEMENTED` 改为 True，此时任何红用例即为未达标。

运行：cd 05-impl && python -m unittest -v test_csv2json
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import tracemalloc
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import csv2json  # noqa: E402  （骨架阶段可正常 import：模块必须能被导入/编译）

#: 实现完成后改为 True；保持 False 时全部用例 skip（骨架自我校验用）
IMPLEMENTED = False
SKIP = unittest.skipUnless(IMPLEMENTED, "骨架阶段：实现未完成（02-arch.md §7）")

HERE = Path(__file__).resolve().parent


class TestReadAndNormalize(unittest.TestCase):
    """用例 1/3/4：基础、BOM、CRLF —— 对应 §7 第 1、3、4 条。"""

    @SKIP
    def test_header_becomes_keys(self):
        stream = io.StringIO("id,name\n1,A\n2,B\n")
        rows = list(csv2json.read_records(stream, csv2json.Config()))
        self.assertEqual(rows, [{"id": "1", "name": "A"}, {"id": "2", "name": "B"}])

    @SKIP
    def test_bom_stripped_from_first_key(self):
        stream = io.StringIO("\ufeffid,name\n1,A\n")
        rows = list(csv2json.read_records(stream, csv2json.Config()))
        self.assertEqual(list(rows[0].keys())[0], "id")

    @SKIP
    def test_crlf_equals_lf(self):
        crlf = io.StringIO("id,name\r\n1,A\r\n")
        lf = io.StringIO("id,name\n1,A\n")
        self.assertEqual(
            list(csv2json.read_records(crlf, csv2json.Config())),
            list(csv2json.read_records(lf, csv2json.Config())),
        )

    @SKIP
    def test_quoted_comma_quote_newline(self):
        """用例 2：字段内含逗号、转义引号、字段内换行（RFC 4180）。"""
        stream = io.StringIO('id,note\n1,"a,b"\n2,"he said ""hi"""\n3,"line1\nline2"\n')
        rows = list(csv2json.read_records(stream, csv2json.Config()))
        self.assertEqual(rows[0]["note"], "a,b")
        self.assertEqual(rows[1]["note"], 'he said "hi"')
        self.assertEqual(rows[2]["note"], "line1\nline2")

    @SKIP
    def test_short_row_padded_long_row_collected(self):
        """用例 5：短行补 restval，长行入 _extra。"""
        cfg = csv2json.Config()
        self.assertEqual(csv2json.normalize_record({"id": "1", "name": None}, cfg, 2)["name"], "")
        out = csv2json.normalize_record({"id": "1", "name": "A", None: ["x", "y"]}, cfg, 3)
        self.assertEqual(out[cfg.restkey], ["x", "y"])
        self.assertNotIn(None, out)

    @SKIP
    def test_strict_mode_raises(self):
        cfg = csv2json.Config(strict=True)
        with self.assertRaises(csv2json.RowShapeError):
            csv2json.normalize_record({"id": "1", None: ["x"]}, cfg, 4)

    @SKIP
    def test_infer_types_off_keeps_strings(self):
        """A3：默认不推断，前导零必须原样保留。"""
        row = csv2json.coerce_record({"id": "007", "n": "1e5", "empty": ""}, csv2json.Config())
        self.assertEqual(row, {"id": "007", "n": "1e5", "empty": ""})


class TestDumpAndConvert(unittest.TestCase):
    """用例 6/9/10：空输入、ndjson、端到端 —— 对应 §7 第 6、9、10 条。"""

    @SKIP
    def test_empty_input_yields_empty_array(self):
        out = io.StringIO()
        written = csv2json.dump_records([], out, csv2json.Config())
        self.assertEqual(written, 0)
        self.assertEqual(json.loads(out.getvalue()), [])

    @SKIP
    def test_header_only_yields_empty_array(self):
        src = io.StringIO("id,name\n")
        rows = list(csv2json.read_records(src, csv2json.Config()))
        self.assertEqual(rows, [])

    @SKIP
    def test_ndjson(self):
        out = io.StringIO()
        csv2json.dump_records([{"id": "1"}, {"id": "2"}], out, csv2json.Config(number_format="ndjson"))
        lines = [ln for ln in out.getvalue().splitlines() if ln.strip()]
        self.assertEqual([json.loads(ln) for ln in lines], [{"id": "1"}, {"id": "2"}])

    @SKIP
    def test_end_to_end_file_and_stdin_agree(self):
        """用例 10：文件模式与管道模式输出一致。"""
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "in.csv"
            dst = Path(tmp) / "out.json"
            src.write_text("id,name\n1,A\n", encoding="utf-8")
            subprocess.run(
                [sys.executable, str(HERE / "csv2json.py"), str(src), "-o", str(dst)],
                check=True,
                capture_output=True,
            )
            file_mode = json.loads(dst.read_text(encoding="utf-8"))
            piped = subprocess.run(
                [sys.executable, str(HERE / "csv2json.py")],
                input=src.read_bytes(),
                check=True,
                capture_output=True,
            )
            self.assertEqual(json.loads(piped.stdout.decode("utf-8")), file_mode)


class TestStreamingAndEncoding(unittest.TestCase):
    """用例 7/8：流式内存、非 UTF-8 编码 —— 对应 §7 第 7、8 条。"""

    @SKIP
    def test_memory_does_not_grow_with_rows(self):
        """流式回归防线：峰值内存不随行数线性增长。"""
        def peak_for(n_rows: int) -> int:
            body = "id,name\n" + "".join(f"{i},row-{i}\n" for i in range(n_rows))
            stream = io.StringIO(body)
            sink = io.StringIO()
            tracemalloc.start()
            csv2json.dump_records(csv2json.read_records(stream, csv2json.Config()), sink, csv2json.Config())
            _, peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            return peak

        self.assertLess(peak_for(50_000), peak_for(5_000) * 3)

    @SKIP
    def test_gbk_input(self):
        """A4/用例 8：非 UTF-8 输入靠 --encoding 解码。"""
        cfg = csv2json.Config(encoding="gbk")
        data = "id,name\n1,中文\n".encode("gbk")
        rows = list(csv2json.read_records(io.StringIO(data.decode("gbk")), cfg))
        self.assertEqual(rows[0]["name"], "中文")


class TestCli(unittest.TestCase):
    """退出码与参数契约（§6）。"""

    def test_parser_contract(self):
        """骨架阶段也能跑：--help 与默认值必须符合 §6 契约。"""
        parser = csv2json.build_parser()
        args = parser.parse_args([])
        self.assertIsNone(args.infile)
        self.assertIsNone(args.output)
        self.assertEqual(args.format, "array")
        self.assertEqual(args.delimiter, ",")
        self.assertFalse(args.strict)
        self.assertFalse(args.infer_types)

    @SKIP
    def test_missing_input_returns_exit_1(self):
        proc = subprocess.run(
            [sys.executable, str(HERE / "csv2json.py"), "/nonexistent/nope.csv"],
            capture_output=True,
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn(b"error", proc.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
