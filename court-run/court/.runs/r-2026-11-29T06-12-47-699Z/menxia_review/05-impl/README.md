# csv2json —— .csv → .json 小工具（骨架）

方案见上级目录 `02-arch.md`。仅用 Python 标准库，零依赖、零安装。

## 用法

```bash
# 文件 → stdout
python -m csv2json data.csv

# 文件 → 文件，并做类型转换
python -m csv2json data.csv -o data.json --types

# 管道
cat data.csv | python -m csv2json - --compact

# 分号分隔的表（不传则自动嗅探）
python -m csv2json data.csv --delimiter ";"
```

```jsonc
// data.csv
name,age
ada,36
```
```jsonc
// python -m csv2json data.csv
[
  {
    "name": "ada",
    "age": "36"
  }
]
```

## 选项

| 选项 | 说明 |
| --- | --- |
| `source` | 输入 `.csv` 路径；`-` 或不传 = stdin |
| `-o, --output` | 输出路径；`-` 或不传 = stdout |
| `--encoding` | 输入编码，默认 `utf-8-sig`（自动吃掉 BOM） |
| `--delimiter` | 分隔符；省略则自动嗅探 `, ; \t \|` |
| `--no-header` | 首行是数据，键名为 `column_1..N` |
| `--allow-ragged` | 字段数不齐的行补空串/截断，而不是报错 |
| `--types` | 转 int/float/true/false/null；默认全部保留字符串 |
| `--indent` | 缩进宽度，默认 2 |
| `--compact` | 单行输出（等价 `--indent 0`） |
| `--ensure-ascii` | 非 ASCII 转义 |

## 退出码

`0` 成功 / `1` 数据错误 / `2` 参数错误 / `3` 读写错误 / `130` 中断。

## 测试

```bash
python -m unittest discover -s tests -t .
```

## 目录

```
csv2json/__init__.py   包门面
csv2json/__main__.py   python -m 入口
csv2json/errors.py     CsvToJsonError + 退出码
csv2json/reader.py     CSV → 行（编码/嗅探/空行）
csv2json/coerce.py     单值类型转换（默认恒等）
csv2json/mapper.py     行 → 记录（表头/ragged）
csv2json/writer.py     记录 → JSON（流式）
csv2json/cli.py        argparse + 退出码
tests/test_smoke.py    冒烟单测
```
