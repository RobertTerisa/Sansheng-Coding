# 02-arch — CSV → JSON 小工具架构方案（中书省草案）

对应需求：`01-spec.md` —— "给我编写一个 .csv 转 .json 的小工具"（全文只有这一句）。

---

## 0. 需求解读与已定假设（不再回头问人，实现严格照此执行）

需求只有一句话，缺省信息很多。为了让改动最小，采用下面的读法；每一条都在骨架里落地，不留"待定"。

| 编号 | 假设 | 理由 |
| --- | --- | --- |
| A1 | 语言 = **Python 3.8+，只用标准库** | 需求没指定语言。`csv` / `json` / `argparse` 都是标准库 ⇒ 零依赖、零安装、`python -m csv2json` 立刻可跑。符合"不装包"的硬约束。 |
| A2 | 输入 = 本地 `.csv` 路径，`-` 表示 stdin；输出 = stdout，或 `-o <路径>` | 命令行小工具最通用的形态，不做 daemon / 不做 GUI / 不做网络。 |
| A3 | 首行默认视为表头；`--no-header` 时自动生成 `column_1..column_N` 键 | CSV 惯例。不加 `--no-header` 就该"能用"，不是"能配置"。 |
| A4 | **默认所有值保持字符串，不做类型推断**；`--types` 才转 int/float/bool/null | 无损优先。`007`→`7`、`1.10`→`1.1`、手机号变科学计数法这类静默篡改，比"多写一个 flag"代价高得多。默认行为必须可预测。 |
| A5 | 默认编码 `utf-8-sig`（吃掉 Excel 导出的 BOM），`--encoding` 可覆盖 | BOM 是 CSV 场景第一大坑，让它默认就对。 |
| A6 | 输出形态固定为**对象数组** `[{...}, {...}]` | 最常用形态。JSONL / 行式 / 列式输出不在本轮范围（见 §8）。 |
| A7 | 空行跳过；字段数与表头不齐时默认**报错并终止**（带行号），`--allow-ragged` 才放宽为补空串/截断 | 宁可炸在错数据上，也不要静默产出一份看起来正常的错 JSON。 |
| A8 | 不联网、不装包、不碰 git；单进程、同步、**流式**逐行处理 | 硬约束 + 大文件不爆内存。 |

---

## 1. 方案 A：单文件脚本

一个 `csv2json.py`：`argparse` + `csv.reader` + `json.dump`，约 100~130 行，全部逻辑挤在 `main()` 里。

**优点**

- 改动面最小：新增 1 个文件即可，评审一次看完。
- 部署成本最低：拷走单个 `.py` 就能跑，不需要包结构、不需要 `__init__.py`。
- 对"一次性转换一批 CSV"这种真实用法完全够用。

**缺点**

- 四件不同的事（读文件、行→记录映射、写 JSON、解析命令行）挤在同一个作用域里。想测"字段数不齐应该报错"这条规则，必须拉起整个 CLI 才能测。
- 后续每个小需求（`--types`、分隔符嗅探、JSONL 输出）都只能往 `main()` 里继续加 `if`，分支数线性增长。
- 流式处理与 `--output` 文件句柄的生命周期混在参数解析里，容易写出"报错时文件已被截断"之类的问题。

---

## 2. 方案 B：薄包分层（本次推荐落地的形态）

`csv2json/` 包，六个职责单一的模块 + 一个 `python -m` 入口：

```
csv2json/
  __init__.py    包门面，导出公开符号与 __version__
  __main__.py    python -m csv2json 的入口（SystemExit(main())）
  errors.py      CsvToJsonError + 退出码常量（唯一错误类型）
  reader.py      CSV 字节 → 行（delimiter 嗅探、编码、空行过滤）
  coerce.py      单值类型转换（默认恒等）
  mapper.py      行 → dict 记录（表头处理、ragged 策略）
  writer.py      记录 → JSON 文本（流式，不整体拼接）
  cli.py         argparse、错误翻译、退出码、文件句柄
```

**优点**

- 模块边界 = 测试边界。`mapper.iter_records` 是纯函数，单测不需要任何文件 I/O；`writer.iter_json_array` 也是纯字符串生成器。
- 签名稳定后，加功能是"改一个文件"而不是"改一堆 if"：加 JSONL 只动 `writer`，加分隔符嗅探策略只动 `reader`。
- 流式管线天然：`reader.iter_rows` → `mapper.iter_records` → `writer.write_records`，任何一环都是生成器，GB 级 CSV 也不会整体进内存。
- 错误处理集中：所有可预期失败都抛 `CsvToJsonError(exit_code=...)`，CLI 单点翻译成退出码，调用方（脚本/CI）能可靠判断成败。

**缺点**

- 文件数从 1 变成 8，评审面变大；对一个转换小工具存在"过度设计"的观感风险。
- 模块间要靠类型约定衔接（`Iterable[Sequence[str]]` / `Mapping[str, Any]`），约定写不清就只是把面条摊成几盘。
- 分发时要么带整个目录，要么配 `pyproject.toml`（骨架里给了，但只是声明式，不需要安装即可 `python -m` 运行）。

---

## 3. 方案对比

| 维度 | 方案 A：单文件 | 方案 B：薄包分层 |
| --- | --- | --- |
| 文件数 / 评审成本 | 1 / 最低 | 8 / 中等（但每个都很短） |
| 可测试性 | 只能端到端测 | 核心三层都是纯函数，可单测 |
| 流式大文件 | 容易写成整体 `json.dump` | 生成器管线，天然流式 |
| 扩展成本（JSONL、类型推断、嵌套键） | 每个功能都加分支 | 每个功能落在一个模块 |
| 错误处理一致性 | 散落在 `main()` | 单一异常 + 退出码表 |
| 降级/回退难度 | — | B→A 是机械内联，可逆 |
| 过度设计风险 | 无 | 有（靠"每模块 ≤60 行、无基类无插件系统"压住） |

---

## 4. 推荐

**推荐方案 B（薄包分层），但严格"薄"：每个模块 ≤ 60 行、只有模块级纯函数 + 明确签名，不引入抽象基类、不做插件注册、不做配置系统、不做多输出格式框架。**

理由三条：

1. **可测性直接决定这个工具的价值。** CSV 的坑全在边界（BOM、CRLF、引号内逗号、字段数不齐、空文件）。这些坑只有作为纯函数才好逐个钉死；方案 A 里它们会被埋进 `main()`。
2. **B 的代价是可逆的、A 的代价不是。** 若评审最终要求"只要一个文件"，B→A 是机械的内联操作；而 A→B 需要重写并补测试。
3. **约束已经足够小。** 零依赖、单进程、单入口、无网络——方案 B 的"过度设计"风险被这些约束和 60 行上限压住了，不是空谈架构。

方案 A 仅在一种情况下更优：如果评审认为"这个工具生命周期只有一次转换"，那么它确实是更小的改动。我把这个判断交给门下省，并在 §8 里明确列为可降级项。

---

## 5. 骨架与签名（已写入 `05-impl/`）

| 文件 | 职责 | 导出符号 |
| --- | --- | --- |
| `csv2json/errors.py` | 唯一异常类型 + 退出码常量 | `CsvToJsonError(message, *, exit_code=EXIT_DATA)`；`EXIT_OK=0` / `EXIT_DATA=1` / `EXIT_USAGE=2` / `EXIT_IO=3` |
| `csv2json/reader.py` | 路径/stdin → 行迭代器 | `detect_delimiter(path, *, encoding) -> str`；`iter_rows(path, *, encoding, delimiter, quotechar) -> Iterator[List[str]]`；`iter_rows_from_stream(stream, *, delimiter, quotechar) -> Iterator[List[str]]` |
| `csv2json/coerce.py` | 单值转换（默认恒等） | `coerce_value(raw, *, enabled=False) -> Any` |
| `csv2json/mapper.py` | 行 → 记录 | `iter_records(rows, *, has_header=True, strict=True, coerce_types=False) -> Iterator[Dict[str, Any]]` |
| `csv2json/writer.py` | 记录 → JSON 文本（流式） | `iter_json_array(records, *, indent=2, ensure_ascii=False) -> Iterator[str]`；`write_records(records, out, *, indent=2, ensure_ascii=False) -> int`（返回记录条数） |
| `csv2json/cli.py` | 参数解析 + 错误翻译 | `build_parser() -> ArgumentParser`；`main(argv=None) -> int` |
| `csv2json/__main__.py` | 模块入口 | `python -m csv2json ...` |
| `pyproject.toml` | 声明式打包（可选，不安装也能跑） | console script `csv2json = csv2json.cli:main` |
| `tests/test_smoke.py` | 冒烟单测（unittest，无需装 pytest） | — |
| `README.md` | 用法示例 | — |

## 6. 数据流

```
.csv 字节
  └─ reader.iter_rows        编码(utf-8-sig) / 分隔符嗅探 / 跳过空行
      └─ mapper.iter_records 首行当表头 / 字段数校验 / 转 dict
          └─ coerce.coerce_value   默认恒等，--types 才转 int/float/bool/null
              └─ writer.write_records  流式写 [ ... ]（不整体拼字符串）
                  └─ cli.main     stdout 或 -o 文件；异常 → 退出码
```

## 7. 退出码表

| 码 | 含义 | 触发点 |
| --- | --- | --- |
| 0 | 成功（含零数据行，stderr 给一句 warning） | 正常结束 |
| 1 | 数据/格式错误（字段数不齐、表头为空） | `mapper` |
| 2 | 命令行用法错误 | `argparse` 默认行为 |
| 3 | 输入不可读 / 解码失败 / 写输出失败 | `reader`、`cli` |
| 130 | Ctrl-C 中断 | `cli` |

`BrokenPipeError`（`| head` 场景）静默退出 0，不打印 traceback。

## 8. 明确不做 & 留给门下省的裁决点

不做（本轮范围外，写在这里是为了让评审能"否决得具体"）：递归目录批量转换、JSONL 输出、嵌套键展开（`a.b.c` → 嵌套对象）、列筛选/重命名、CSV 写回、GUI、网络。

留给门下省拍的三点：

1. `--types` 打开时的 token 集合：当前 `true/false` → 布尔，`null/none/""` → null，其余尝试 int → float（非有限值如 `inf`/`nan` 回落字符串）。是否要接受 `yes/no`？
2. ragged 行默认报错（A7）是否过严？放宽为"补空串 + stderr warning"是否更贴合真实脏数据？
3. 重复表头当前静默"后值覆盖前值"，是否要改成报错或加 `_2` 后缀？

4. **已知缺陷（主动交代，别等评审发现）**：`-o` 目标文件是直接打开的，若在第 N 行遇到 ragged 错误，目标文件里会留下半截非法 JSON。修法是"先写临时文件再 `os.replace` 原子替换"，约 8 行。我按"最小改动"原则没有加，请裁决是否补。

另：若评审认为包结构过重，可整体降级为方案 A（单文件），§5 的签名顺序即为内联顺序。
