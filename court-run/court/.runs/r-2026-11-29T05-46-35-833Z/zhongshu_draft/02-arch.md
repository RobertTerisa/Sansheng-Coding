# 02-arch —— `.csv` → `.json` 小工具架构（第 1 轮，中书省）

需求原文（01-spec.md 全文）：

> # 需求
> 给我编写一个.csv转.json的小工具

需求只有一句话：**单文件 CSV 输入、JSON 输出的小工具**。下面先固定需求解读与假设，再给两个候选方案、权衡与推荐，最后给出与 `05-impl/` 骨架一一对应的模块边界与签名。

---

## 0. 需求解读与假设（歧义 → 取最小改动读法）

| # | 歧义点 | 取定读法 | 理由 |
|---|---|---|---|
| A1 | 运行形态 | **命令行工具**（`csv2json data.csv -o data.json`），同时把核心逻辑暴露为可 import 的函数 | "小工具"默认就是 CLI；暴露函数免费获得可测性 |
| A2 | 输出形状 | 表头作键的**对象数组** `[{...},{...}]` | CSV 带表头时的自然映射；无表头另给 `--no-header` 兜底 |
| A3 | 数据类型 | 默认**全部保留为字符串**；`--typed` 才做整数/浮点/布尔/null 推断 | 无损、可预测：默认不做"聪明"转换，也就不会把 `007`、`1.20` 改坏 |
| A4 | 规模 | 面向**单机中等文件**，用单趟流式实现（内存与文件大小无关） | 流式只比"全读进内存"多几行，却顺手消灭了 ×GB 文件炸内存的风险 |
| A5 | 多文件/多 sheet/URL 输入 | **不支持** | 需求说"一个 csv"，不做未经要求的扩展 |
| A6 | 空输入 | 输出 `[]`、退出码 0 | 空文件不是错误，让管道可以继续流下去 |
| A7 | 列数不齐（ragged row） | 默认**报错退出**，`--on-ragged pad|truncate` 才放行 | 静默丢数据/补数据都是有损的，默认必须安全 |
| A8 | 重复/空表头列名 | 默认**报错退出** | 静默改名会让下游 JSON 键不可预测 |
| A9 | 编码 | 输入默认 `utf-8-sig`（自动去 BOM，兼容 Excel 导出）；输出固定 UTF-8、不写 BOM、换行 `\n` | Windows + Excel 是 CSV 的主要来源；输出侧固定单一编码才能跨平台 diff |
| A10 | 运行时 | **Python 3.8+，仅标准库** | 零依赖 = 零安装、零网络，最贴合"小工具"；也符合本流程禁止装包的约束 |

以上假设是**架构决策**，门下省可以直接挑战；挑战成立时改动点集中在 §5 的签名表，不影响整体结构。

---

## 1. 方案 A —— 单文件 Python 标准库流式 CLI（`csv2json.py`）

一个文件、零依赖、`csv` + `json` + `argparse` 三个标准库模块，单趟流式转换，可选入口点打包。

```
05-impl/
├── csv2json.py              # 全部实现：CLI + 解析 + 转换 + 序列化（475 行含注释）
├── pyproject.toml           # 可选：pipx install . 后得到 csv2json 命令
├── README.md                # 用法与语义说明
└── tests/
    └── test_csv2json.py     # 标准库 unittest，27 例
```

内部仍分成**四段纯函数流水线**（同一文件内，靠函数边界而非包边界隔离）：

```
open_input ─┐
            ├─ csv.reader ─► normalize_header ─► _row_to_record ─┐
open_output ┘                                                    │
                                                                 ▼
                                       apply_typing（--typed 时） ─► write_json_array
```

**优点**
- 零依赖、零构建：`python csv2json.py data.csv -o data.json` 立刻可用；不存在"装不上"的失败模式。
- 单趟流式：峰值内存 ≈ 一行 CSV，天然支持 stdin 管道 `type a.csv | csv2json`。
- 错误语义集中：一个小异常体系 + 退出码表，行为边界清楚，利于测试。
- 原子写：输出走 `path.tmp` + `os.replace`，中途失败不会留下半截 JSON 供下游误食。
- 代码量小到可以一屏读完，review 成本最低（这正是本需求的核心价值）。

**缺点 / 风险**
- 单文件 475 行（含注释与空行）已接近**可读性临界点**：再加 `--fields`、多输入、NDJSON 就可能变臃肿，需要届时拆包。
- 无类型检查保证（Python 注解不强制），靠 unittest 兜住行为。
- 不产出 SDK 级 API 契约文档；对其他语言/应用的二次嵌入不友好。
- 无性能优化空间（纯解释执行）——但以"小工具"定位，CSV 解析瓶颈在 I/O 而非解释器。

**何时该改选它之外的方案**：需要嵌入 Node 前端构建链、需要 TS 类型定义、或需要把转换器作为服务/流算子长期维护。

---

## 2. 方案 B —— TypeScript / npm 分层库 + CLI（`csv2json` 包）

`csv-parse` 提供解析，自身拆成 source / mapping / sink 三层，输出 JSON Array 或 NDJSON，发布为 npm 包并附 `.d.ts`。

```
05-impl/
├── package.json             # bin: csv2json
├── tsconfig.json            # 严格模式，输出 dist/
├── src/
│   ├── cli.ts               # 参数解析 + 退出码（commander 或手写）
│   ├── index.ts             # 公开 API re-export
│   ├── source.ts            # CsvSource: AsyncIterable<RawRow>（文件 / stdin）
│   ├── mapping.ts           # HeaderMapper、typeInference 策略表
│   ├── sink.ts              # JsonArraySink | NdjsonSink（接口 + 两个实现）
│   └── errors.ts            # Csv2JsonError 体系 + ExitCode 枚举
└── test/
    └── *.test.ts            # vitest / node:test
```

三层以接口粘合，任意一层可替换：

```
CsvSource ─► RecordMapper ─► JsonSink
（文件/stdin）  （表头+类型推断）  （Array / NDJSON / 自定义）
```

**优点**
- 类型安全：`Record<string, unknown>` 的边界由编译器守住；发布 `.d.ts`，可被 TS 项目直接嵌入。
- 流算子可组合：`AsyncIterable` 让"CSV → JSON → 其他变换"能拼成管道，`NdjsonSink` 可顺带满足大数据行式消费。
- 生态熟悉度：前端/Node 项目引入即用，`npx csv2json` 的分发体验好。
- 分层接口使"再加一种输入/输出"是加文件而不是改文件，长期演化友好。

**缺点 / 风险**
- **需要一个当前流程不允许的前置条件**：`npm install`（`csv-parse` 等依赖）与本流程"禁止安装包、禁止网络命令"直接冲突 ⇒ **首轮无法执行其测试**，只能交付"看起来可编译"的骨架。
- 需要 `tsc` 构建产物，`dist/` 与源码两套路径，调试链路更长。
- 文件数 ×6、配置 ×2，为"一句话需求"付出了明显的脚手架成本；对本需求的性价比最差。
- 若坚持零依赖手写 CSV 状态机（引号转义、`""` 转义、CRLF、内嵌换行），则又退化成"自己写解析器"，风险高于方案 A 直接复用标准库。

---

## 3. 方案对比

| 维度 | 方案 A（Python 单文件） | 方案 B（TS 分层包） |
|---|---|---|
| 交付物规模 | 1 个实现文件 + 1 个测试文件 | 6 个源文件 + 4 个配置文件 + N 个测试 |
| 依赖 | **0**（仅标准库） | `csv-parse`(+`typescript`/测试框架) |
| 本流程可验证性 | ✅ 可 `python -m unittest` 直接跑 | ❌ 需先 `npm install`，当前禁止 |
| 大文件内存 | 流式，≈1 行 | 流式，≈1 行（同级） |
| 类型/API 契约 | 注解 + docstring（弱） | `.d.ts`（强） |
| 二次嵌入 | 弱（进程调用或 import） | 强（库 + 类型） |
| 可扩展为 NDJSON/多 sink | 需改文件 | 加文件即可 |
| 上手成本 | `python csv2json.py a.csv` | `npm i && npm run build && node dist/cli.js` |
| CSV 边界正确性来源 | 标准库 `csv`（久经考验） | 第三方 `csv-parse`（需信任/安装） |
| 与本需求（"小工具"）匹配度 | **高** | 低（过度工程） |

---

## 4. 推荐方案：**方案 A**（单文件 Python 标准库 CLI）

**推荐理由**
1. **匹配需求粒度**：需求只要"一个小工具"，方案 A 的规模与需求同阶；方案 B 的脚手架体量已超过需求本身。
2. **零依赖即零失败模式**：不联网、不装包，在任何有 Python 的机器上 `python csv2json.py a.csv -o a.json` 直接可用——这是"小工具"最重要的属性。
3. **本流程内可被真正验证**：`unittest` 用标准库即可跑，门下省/尚书省拿到手就能证伪；方案 B 在当前禁止装包的约束下只能"盲交付"。
4. **正确性复用**：CSV 的引号转义、内嵌换行、CRLF 等坑直接交给标准库 `csv`，而不是自己写状态机。
5. **顺手拿到 A 的加分项**：单趟流式、stdin/stdout 管道、原子写、明确退出码——都是低成本项，不牺牲简洁。

**从方案 B 借鉴（以接口形态写进 A，成本≈0）**
- `convert(source, sink, ...)` 的 **source/sink 分离**签名：今天实现是文件/标准流，将来换成 HTTP body 或 NDJSON sink 只替换实参，不动流水线。
- 保留 `apply_typing(records, infer=...)` 的**策略注入口**：类型推断规则可替换，不必改 `convert`。
- 输出侧保留 `--indent` 与"每记录独立 `json.dumps`"的实现，为将来加 `--format ndjson` 留出一行分支的位置。

**明确不采纳**：TS 构建链、`csv-parse` 依赖、多文件包结构、NDJSON 输出（这些列入 §7 未决，等需求变更再启用）。

---

## 5. 模块边界与签名（与 `05-impl/` 骨架严格一致）

### 5.1 分层与职责

| 层 | 符号 | 职责 | 依赖 |
|---|---|---|---|
| 常量/异常 | `EXIT_OK/EXIT_DATA/EXIT_USAGE/EXIT_IO`、`Csv2JsonError`、`DataError`、`IoFailure` | 统一错误出口与退出码 | 无 |
| 解析层 | `parse_csv(stream, *, delimiter, has_header, on_ragged)` → `Iterator[dict[str,str]]` | CSV 文本流 → 记录流；负责表头校验与 ragged 策略 | `csv` |
| 语义层 | `normalize_header`、`_row_to_record`、`infer_value`、`apply_typing` | 键规范化、行→记录、值类型推断 | 解析层产物 |
| 序列化层 | `write_json_array(records, sink, *, indent)` → `int` | 记录流 → 增量 JSON 数组，返回条数 | `json` |
| 组合层 | `convert(source, sink, *, ...)` → `int` | 把上述串成一次转换（唯一对外主函数） | 上三层 |
| I/O 层 | `open_input(path, encoding)`、`open_output(path, *, atomic)` | 上下文管理器；`-` 表示 stdin/stdout；原子写 | `io`/`os` |
| 入口层 | `build_parser()`、`main(argv=None)` → `int` | 参数、错误映射、统计输出 | `argparse` |

### 5.2 关键签名（骨架已实现，非占位空函数）

```python
EXIT_OK, EXIT_DATA, EXIT_USAGE, EXIT_IO = 0, 3, 2, 4
RAGGED_POLICIES = ("error", "pad", "truncate")

class Csv2JsonError(Exception): exit_code: int
class DataError(Csv2JsonError): ...      # exit 3：数据不合法
class IoFailure(Csv2JsonError): ...      # exit 4：I/O 失败

def parse_csv(stream: IO[str], *, delimiter: str = ",", has_header: bool = True,
              on_ragged: str = "error") -> Iterator[dict[str, str]]
def normalize_header(raw: Sequence[str], *, has_header: bool) -> list[str]
def infer_value(text: str) -> object
def apply_typing(records: Iterable[Mapping[str, str]]) -> Iterator[dict[str, object]]
def write_json_array(records: Iterable[Mapping[str, object]],
                     sink: IO[str], *, indent: int | None = None) -> int
def convert(source: IO[str], sink: IO[str], *, delimiter: str = ",",
            has_header: bool = True, on_ragged: str = "error",
            typed: bool = False, indent: int | None = None) -> int
def open_input(path: str, encoding: str) -> ContextManager[IO[str]]
def open_output(path: str, *, atomic: bool = True) -> ContextManager[IO[str]]
def build_parser() -> argparse.ArgumentParser
def main(argv: Sequence[str] | None = None) -> int
```

**契约要点**
- `convert` 是唯一对外主函数：任一端可换实现（StringIO / 管道 / 未来的 HTTP body）。
- 解析是**生成器**，异常可能在部分输出之后抛出 ⇒ 文件输出必须走 `open_output(atomic=True)`，把"半截文件"变成"无文件"。
- `--on-ragged pad` 补的是**空字符串**（不是 `None`），使 `--typed` 时统一映射为 `null`，行为只有一处定义。

### 5.3 CLI 契约

```
csv2json [CSV] [-o JSON] [-d CHAR] [-e ENCODING] [--no-header] [--typed]
         [--on-ragged {error,pad,truncate}] [--indent N] [--no-atomic] [-v] [--version]
```

| 退出码 | 含义 |
|---|---|
| 0 | 成功（含空输入 → `[]`） |
| 2 | 用法/参数错误（argparse 或分隔符非法） |
| 3 | 数据错误（重复表头、空表头、ragged 且策略为 error、CSV 语法错误） |
| 4 | I/O 错误（打不开文件、编码错误、写盘失败） |

### 5.4 数据语义速查

| 输入 | 输出（默认） | `--typed` |
|---|---|---|
| `""` / 空白文件 | `[]` | `[]` |
| 仅表头行 | `[]` | `[]` |
| 空白行 | 跳过（不产生记录） | 同左 |
| `"007"` | `"007"` | `"007"`（不丢前导零） |
| `"1.20"` | `"1.20"` | `1.2`（数值语义） |
| `"TRUE"` / `"null"` / `""` | 字符串原样 | `true` / `null` / `null` |
| 字段数少于表头 | 报错（退出 3） | 同左（除非 `pad`/`truncate`） |
| 重复表头名 | 报错（退出 3） | 同左 |

---

## 6. 骨架清单与自检

| 文件 | 状态 | 说明 |
|---|---|---|
| `05-impl/csv2json.py` | 已写，函数体为**真实可用的薄实现** | 无 `pass`/`TODO` 占位；语法层面完整 |
| `05-impl/tests/test_csv2json.py` | 已写，27 例 `unittest` | 覆盖基本转换、引号/内嵌换行、CRLF、BOM、空输入、typed、ragged×3、重复表头、indent、CLI 退出码、原子写无残留 |
| `05-impl/pyproject.toml` | 已写，声明 `csv2json` 入口点 | 可选：不安装也能直接 `python csv2json.py` |
| `05-impl/README.md` | 已写 | 用法、语义表、限制 |

**自检命令（交门下省/尚书省执行）**

```bash
python -m compileall -q 05-impl/csv2json.py            # 语法
python -m unittest discover -s 05-impl/tests -v        # 行为
printf 'a,b\n1,2\n' | python 05-impl/csv2json.py --indent 2
```

> **诚实声明**：本轮中书省只有文件读写能力，**没有执行权限，未运行上述命令**。骨架是按可编译/可运行目标手写的，但我没有验证过解释器实际执行结果；请把"跑一遍上面的命令"作为尚书省的第一件事，任何语法或断言偏差按实现缺陷处理。

---

## 7. 未决事项（留给门下省 tearing down）

1. **默认类型策略**：以 A3 取"默认全字符串"。若产品预期"数字就应该是数字"，则默认 `--typed` 开启，代价是前导零/精度类 CSV 会被改写。
2. **ragged 默认值**：以 A7 取"报错"。若真实数据常见参差行，改为 `pad` 更省事但静默改变数据。
3. **空输入**：以 A6 取 `[]`。若希望"空即错误"（防上游传空文件），改为退出 3。
4. **大文件上限**：方案 A 流式无内存上限，但单文件 >2GB 时建议转向方案 B 的 NDJSON sink（未实现）。
5. **包分发**：`pyproject.toml` 走 `setuptools` 隔离构建时可能触发网络拉取 build 依赖；若环境严格离线，应删除该文件（不影响 CLI 使用）。
6. **未实现但已在接口上留位的**：`--format ndjson`、多输入文件、`--fields` 列选择、URL 输入。均属超出"小工具"范围的扩展，等明确需求再开。
