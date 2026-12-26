# csv2json（骨架）

零依赖 CSV → JSON 小工具，仅使用 Python 标准库（`csv` / `json` / `argparse`）。
设计取舍与两个候选方案见上一级的 `02-arch.md`。

## 运行（无需安装）

```bash
cd 05-impl
python -m csv2json data.csv -o data.json
python -m csv2json - < data.csv > data.json      # 管道
python -m csv2json data.csv --jsonl --indent 2   # 报错：两者互斥
python -m csv2json data.csv --types             # 开启 int/float/bool 推断
python -m csv2json data.csv --header a,b,c      # 输入无表头
```

## Python API

```python
from csv2json import Options, convert_text

convert_text("a,b\n1,2\n")            # -> '[{"a": "1", "b": "2"}]'
convert_text("a,b\n1,2\n", Options(output="jsonl"))
```

## 默认行为（与 02-arch.md §5 假设表一致）

| 项 | 默认 |
| --- | --- |
| 输出形状 | 对象数组，值一律为字符串 |
| 类型推断 | 关闭（`--types` 才开） |
| 首行 | 视为表头；去空白、空名补 `column_N`、重名加 `_2` |
| 编码 | 读 `utf-8-sig`，写 `utf-8` |
| 全空行 | 跳过；列数与表头不符则报错退出码 1 |
| 嵌套键 | 不支持（`a.b` 原样作为键名） |

## 模块边界

```
cli.py      参数解析 + 退出码 + stderr 消息（唯一会 print 的模块）
convert.py  编排：读者 + 类型处理 + 写者
reader.py   CSV 文本 → (行号, 表头, 单元格)  生成器
coerce.py   单元格 → 值（默认恒等）
writer.py   记录 → JSON 文本 / 文本流
model.py    Options / Record / VERSION（叶子）
errors.py   异常层次（叶子）
```

依赖严格单向，无环；升级到「大文件流式 + 方言探测」时按 `reader`（生成器）与
`writer`（接受流对象）这两个接缝局部改造即可。

## 测试

`tests/test_convert.py` 是行为规格。本轮环境不允许装包，pytest 未安装因此未执行；
有 pytest 时可 `python -m pytest tests -q`。
