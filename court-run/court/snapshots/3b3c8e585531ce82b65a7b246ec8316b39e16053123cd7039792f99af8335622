# 架构设计：CSV → JSON 小工具

## 1. 需求重述

`01-spec.md` 只有一句：「给我编写一个.csv转.json的小工具」。

可确定的意图：把 CSV 表格文件转换成 JSON 文件，形态是一个**本地命令行小工具**（不是 Web 服务、不是 GUI、不是库 SDK）。
不可确定的点（语言、输出形状、是否需要类型推断、是否需要流式/大文件）由我按「改动最小」原则各取一个读法，记入 §5 假设表。

## 2. 方案 A —— 单包 + 单命令行的标准库实现（零依赖）

结构：一个 Python 包 `csv2json`，内部 4 个薄模块（reader / coerce / writer / convert）+ 1 个 CLI 入口。
只使用标准库 `csv`、`json`、`argparse`、`io`、`sys`。

- 输入：文件路径或 `-`（标准 I/O 管道）；默认编码 `utf-8-sig`（顺手吃掉 BOM）。
- 解析：`csv.reader`，可配置 `delimiter` / `quotechar`，首行当表头，表头去空白、空名补 `column_N`、重名加 `_2` 后缀。
- 转换：每行 → 一个 `dict`，键为表头名，值为**字符串原样**（默认不猜类型）。
- 输出：默认一个 JSON 数组 `[{...}, {...}]`；`--jsonl` 切行式输出；`--indent N` 美化。
- 列数不一致、空文件、非法参数 → 明确的错误消息 + 非零退出码，不静默丢数据。

优点
- 依赖为零：不需要 `pip install`、不需要联网、不需要构建步骤，`python -m csv2json in.csv > out.json` 就能跑。
- 代码量小（骨架约 200 行），读一遍就能全部看懂，评审成本最低。
- 模块边界已经按职责切好（读 / 类型处理 / 写 / 编排），后续要长出方案 B 的能力不需要重构，只需加模块。

缺点
- 一次性把全部记录读进内存再 `dumps`，超大文件（数百 MB 以上）会吃满内存；真正的流式需要逐个对象写出。
- 不自动识别分隔符/编码，用户用了分号分隔或 GBK 文件时必须显式传参。
- 表头扁平，不支持 `a.b.c` 风格嵌套键。
- 没有打包成单二进制，分发依赖目标机有 Python 3.9+。

## 3. 方案 B —— 可插拔转换管道 + 方言探测（重型方案）

结构：`reader`（多编码嗅探 + `csv.Sniffer` 方言探测）→ `coercer`（类型推断 / 空值策略 / 嵌套键展开）→ `writer`（数组 / JSONL / 流式写入）三段可替换管道，配置由 `Options` 数据类统一承载，另带 `pytest` 测试与 `pyproject.toml` 打包，可 `pip install` 出 `csv2json` 命令。

优点
- 对「脏 CSV」宽容：GBK/UTF-16、分号制表符分隔、带尾随空列、注释行都能处理。
- 流式写出，内存占用与文件大小无关。
- 类型推断、JSONL、嵌套键都在同一套接口里，扩展成本低。
- 有测试与打包，可当长期维护的内部工具。

缺点
- 体量约为方案 A 的 3～4 倍，模块多、参数多，评审与验收面变大。
- 类型推断是**有风险的正确性来源**（`007` 变 `7`、`1e5` 变数字、空串是 `null` 还是 `""`），必须靠选项兜底，默认值选择会引发争论。
- 方言探测在只有一两行的输入上经常猜错，反而需要「探测失败回退」的额外逻辑。
- 打包/测试引入对测试框架的依赖，本轮环境不允许装包，测试无法真正执行。

## 4. 推荐

**推荐方案 A**，即「单包 + 单命令行 + 纯标准库」，并把方案 B 的差异化能力收敛成**预留接缝**而不是现在就实现：

1. `coerce.coerce_value()` 已存在但默认关闭（`--types` 才生效），所以类型推断的争议不会污染默认行为；
2. `Options.output` 用字符串枚举（`array` / `jsonl`），以后加 `records` / `ndjson-stream` 不破坏 CLI；
3. `reader.read_rows()` 是生成器（`yield`），`writer.dump()` 接受流对象，将来把 `convert` 改成逐行写就是局部改动；
4. `cli.main(argv)` 返回 int 而不是直接 `sys.exit`，可被测试直接调用。

理由：需求只有一句话，最可能的真实用途是「一次性把某个 CSV 导成 JSON」，此时 A 的能力已经全覆盖，而 B 的每一项额外能力都要用户先学会一个新概念才能拿到收益。先把 A 交付并跑通真实数据，等出现「大文件」或「脏编码」的具体报障，再按上面的接缝升级成 B —— 这条升级路径已被骨架设计保证，不需要推倒重来。

## 5. 假设表（按最小改动原则确定，均可在下一轮推翻）

| 编号 | 歧义点 | 采用读法 | 影响 |
| --- | --- | --- | --- |
| A1 | 实现语言 | Python 3.9+，仅标准库 | 零安装、零构建；若目标机无 Python 需重新评估 |
| A2 | 交互形态 | 命令行工具，`stdin`/文件入，`stdout`/文件出 | 不做 GUI/服务 |
| A3 | 输出形状 | 对象数组，键 = 表头，值 = 字符串 | 不做类型推断默认值 |
| A4 | 类型推断 | 默认关闭，`--types` 开启 | 避免 `007` → `7` 这类静默损坏 |
| A5 | 首行语义 | 首行即表头 | 无表头输入用 `--header a,b,c` 显式声明 |
| A6 | 编码 | 读默认 `utf-8-sig`，`--encoding` 可换 | 兼容带 BOM 的 Excel 导出 |
| A7 | 空行 / 尾随空行 | 跳过全空行；列数不符则报错退出 | 不静默补空/丢列 |
| A8 | 嵌套键（`a.b` → 嵌套对象） | 不实现，键名原样保留 | 属方案 B 范畴 |
| A9 | 分发形态 | 源码目录 + `pyproject.toml`，用 `python -m csv2json` 直接跑 | 不构建单二进制 |

## 6. 接口契约

### 6.1 CLI

```
python -m csv2json <src> [-o OUT] [--delimiter ,] [--encoding utf-8-sig]
                       [--header a,b,c] [--types] [--jsonl] [--indent 2]
python -m csv2json - -o out.json      # src 为 - 时读 stdin
```

| 退出码 | 含义 |
| --- | --- |
| 0 | 转换成功 |
| 1 | 转换失败（IO 错误、CSV 结构错误、参数错误） |
| 2 | 用法错误（argparse 自身行为） |

错误消息统一写 `stderr`，格式 `csv2json: <原因>`。

### 6.2 Python API

```python
convert_text(text: str, options: Options | None = None) -> str
convert_file(src: str, dst: str | None = None, options: Options | None = None) -> str
load_records(stream, options) -> list[Record]
```

`Record = dict[str, Any]`；`Options` 承载全部可调项，CLI 只是它的一层薄封装。

## 7. 骨架文件树与模块边界

```
05-impl/
├── pyproject.toml              # 元数据 + console_scripts（可选安装，安装非必需）
├── README.md                   # 用法与设计约束
├── csv2json/
│   ├── __init__.py             # 公开 API 出口 + 版本号
│   ├── __main__.py             # python -m csv2json 入口
│   ├── model.py                # Options 数据类、Record 类型、VERSION（无内部依赖）
│   ├── errors.py               # 异常层次（无内部依赖）
│   ├── reader.py               # CSV 文本 → (行号, 表头, 单元格)
│   ├── coerce.py               # 单元格 → 值（默认恒等，--types 才推断）
│   ├── writer.py               # 记录 → JSON 文本 / 流
│   ├── convert.py              # 编排：读者 + 类型处理 + 写者
│   └── cli.py                  # argparse + main(argv) -> int
└── tests/
    └── test_convert.py         # 契约测试（本轮不执行，仅固定行为）
```

依赖方向严格单向：`cli → convert → {reader, coerce, writer} → {model, errors}`，`model`/`errors` 是叶子，无环。

## 8. 边界之外

`03-redteam.md` 与 `04-todo.json` 属门下省职责，本文不写；本文只负责「两个方案 + 推荐 + 可编译骨架」。
