# 02-arch.md —— CSV → JSON 转换器（第 1 轮 · 中书省架构稿）

> 输入：`01-spec.md`（全文一句话：**「给我编写一个 .csv 转 .json 的程序」**）。
> 本文件只做架构决策 + 可编译骨架说明；`03-redteam.md` / `04-todo.json` 属门下省，不在此产出。

---

## 0. 需求理解与假设（先钉边界，再谈设计）

原始需求只有一句话，信息量不足以直接开工。按「让改动面最小」的原则取下列读法，每条都是**可推翻**的；门下省若推翻任一假设，请按文末 §7 的「推翻代价」评估。

| 编号 | 假设 | 理由 | 推翻代价 |
| --- | --- | --- | --- |
| **A1** | 语言用 **Python 3.9+，仅标准库**，单次运行、无服务、无数据库 | 标准库 `csv` 已内置 RFC 4180 引号/换行/转义处理；Node 生态无内置 CSV 解析器，手写状态机反而增大 bug 面。且「禁止装包」约束下零依赖是硬要求 | 高：需重写 RFC4180 状态机 |
| **A2** | **首行为表头**，每行转成一个 JSON 对象，整体输出为 **JSON 数组** `[{...}, ...]` | 这是「CSV 转 JSON」最常见的默认语义，也是最省代码的一种 | 低：已有 `--no-header` 开关兜底 |
| **A3** | 所有值**默认保持字符串**，不做隐式类型推断（`--infer-types` 可选开启） | 类型推断是数据损坏的头号来源（`007`、`1e5`、超长 ID 被改型）；默认无损最安全，也最少代码 | 低：策略层可插拔 |
| **A4** | 输入编码默认 **UTF-8 with BOM 容忍**（`utf-8-sig`），输出 UTF-8 且不转义非 ASCII（`ensure_ascii=False`） | Excel 导出的 CSV 几乎都带 BOM，不处理则第一列列名会变成 `\ufeffid`，属高频踩坑点 | 低：`--encoding` 可覆盖 |
| **A5** | 输入缺省读 **stdin**、输出缺省写 **stdout**；给路径则读写文件 | 使程序可管道组合 `cat a.csv \| csv2json > a.json`，同时保留最直观的文件用法，两条路径共用同一套代码 | 低 |
| **A6** | 列数不齐容错：**缺列补空串**、**多列收进 `_extra` 数组**，并在 stderr 打一行告警（不中断） | 真实 CSV 常带尾部脏行；直接崩会让整个转换不可用 | 低：`--strict` 可改为报错 |
| **A7** | 交付形态是 **CLI 程序**（是否外加 `import` 可复用的库接口，见方案 A/B 分歧） | 「程序」被理解为可执行工具，而非库 | 中 |

**不在本轮范围**（明确写出来以免被当成漏项）：多文件/目录批量、增量与去重、JSON→CSV 反向、schema 校验、嵌套路径展开（`a.b` → 嵌套对象）、Excel/`openpyxl` 支持、网络/API、GUI。

---

## 1. 方案 A —— 单文件流式管道（single-file streaming pipeline）

**形态**：一个文件 `csv2json.py`（约 150–200 行），内部按五层组织，层与层之间只通过「记录迭代器」和一个不可变 `Config` 交换数据：

```
read_records(文本流, cfg)   # CSV 层：只认 RFC 4180，产出 dict
      -> normalize_record   # 规整层：缺列/多列/空行/列名空白
      -> coerce_record      # 策略层：可选类型推断（默认为恒等函数）
      -> dump_records       # 序列化层：边收边写，array 或 ndjson
convert(infile, outfile, cfg)  # 编排层：唯一知道 IO 路径的地方
main(argv) / build_parser()    # CLI 层：只做参数解析与退出码
```

关键点：**流式**。`read_records` 是生成器，`dump_records` 逐个 `json.dumps` 后立刻写出（JSON 数组靠手工写 `[`、`,`、`]` 拼装）。因此内存恒定为 O(1 行)，百万行 CSV 也不会爆内存——这是「改成一次性 `list(reader)` + `json.dump`」的常见错误做法所没有的。

**优点**
- 交付物就是一个文件：审查面最小，人工 review 一遍就能读完，diff 干净。
- 零依赖、无构建步骤、无打包配置；`python csv2json.py in.csv -o out.json` 即可用。
- 复制进任何仓库都不会与现有包结构/命名空间冲突。
- 测试可用 `subprocess` + 临时目录完成端到端验证，无需 `pip install -e .`。

**缺点 / 风险**
- 内部虽是分层，但**边界不可被外部强制**：后来者容易在 `main()` 里直接塞业务逻辑，几轮迭代后退化成一个 600 行的意大利面文件（这是「单文件」方案的典型长期代价）。
- 复用性弱：别的模块想「把一段 CSV 字符串转成 dict 列表」，只能 `import csv2json` 后逐个挑未标私有的函数；由于它们依赖 `Config` 与文件对象，跨项目复用要带补丁。
- 多输出格式、多方言、schema 映射这类扩展一旦叠加，命令行参数与 `Config` 会一起膨胀，缺少「每个格式一个类」的收敛点。
- 单元测试只能测到函数级；策略替换（例如自定义类型推断）需要 monkeypatch，不优雅。

---

## 2. 方案 B —— 分层包 + 可插拔策略（layered package with pluggable policies）

**形态**：一个包 `csv2json/`，核心与 IO 彻底分离：

```
csv2json/
├── __init__.py          # 只导出 convert / Config / __version__（稳定 API 面）
├── __main__.py          # python -m csv2json 入口，2 行转发
├── config.py            # Config（frozen dataclass）
├── reader.py            # read_records(stream, cfg) -> Iterator[Record]
├── normalize.py         # RecordNormalizer 协议 + DefaultNormalizer / StrictNormalizer
├── coerce.py            # TypePolicy 协议 + NoInference / LosslessInference
├── writer.py            # RecordWriter 协议 + ArrayWriter / NdjsonWriter
├── pipeline.py          # convert(src, dst, cfg, *, writer=..., policy=...) 编排
└── cli.py               # build_parser() / main(argv) / 退出码
```

策略以**协议 + 依赖注入**的形式进入 `convert()`，默认实现由 `cli.py` 组装；测试时可直接注入内存流与自定义策略，完全不需要文件系统。

**优点**
- 边界由模块强制，扩展点明确：新增 `--format=ndjson`、`--infer-types`、`--strict` 都是**加文件/加类**，不改核心；这正好覆盖 A3/A6 里被标为「可选」的那几项。
- 单测天然干净：`reader`/`normalize`/`writer` 各自纯函数化，可用 `io.StringIO` 断言，速度快、无副作用。
- `__init__.py` 提供了窄而稳的公开 API，其他项目 `import` 即可复用。
- 每个模块 30–60 行，单文件认知负荷反而比方案 A 低，评审时可并行分派。

**缺点 / 风险**
- 文件数从 1 变 9，import 关系与协议定义本身是新增的抽象成本；对「一句话需求」而言，这是**为未来的需求预付复杂度**。
- 存在「协议过度设计」风险：若最终只有一种 writer，`RecordWriter` 协议就是纯装饰。
- 需要约定包布局、`__init__` 导出面、`__main__` 入口等规范细节，评审时要多问「为什么这样拆」。
- 打包/安装（`pyproject.toml`）会引出「是否允许装包」的边界问题，本轮必须显式选择「不打包，直接在仓库内 `python -m csv2json`」。

---

## 3. 两方案对比

| 维度 | 方案 A 单文件 | 方案 B 分层包 |
| --- | --- | --- |
| 新增文件数 | 1（+1 测试） | 9（+2 测试） |
| 依赖 | 标准库 | 标准库 |
| 内存占用 | O(1 行)，流式 | O(1 行)，流式（若 writer 保持流式） |
| 正确性风险 | 集中在单文件，易通读 | 分散到模块，靠接口约定 |
| 可测试性 | 中（函数级 + subprocess） | 高（纯函数 + 依赖注入） |
| 可扩展性 | 低（改主文件） | 高（加类不改核心） |
| 评审成本 | 低（一次读完） | 中（要审模块边界与协议） |
| 复用为库 | 勉强 | 良好（`__init__` 有窄 API） |
| 适合的需求体量 | 一次性脚本 / 原型 | 会被反复扩展、被别的程序调用 |

---

## 4. 推荐

**推荐方案 A：单文件流式管道**，但**强制继承方案 B 的内部结构**——即在同一文件里保留 `read_records / normalize_record / coerce_record / dump_records / convert / main` 六个**签名稳定、互不越界**的层，并把 `format`、类型推断、容错策略做成 `Config` 上的字段而不是散落在 `main()` 里的 `if`。

理由：
1. 需求只有一句话，**没有任何证据表明它会被反复扩展**；方案 B 的 9 个文件里有 4 个（三个协议 + `__main__`）在只有一种实现时是纯负债。改动最小原则在此具有决定性。
2. 方案 A 的唯一真实缺点（「日后退化成意大利面」）**不是文件数量问题，而是分层纪律问题**；用稳定签名 + 单向数据流（迭代器）把纪律写进骨架，就能拿到方案 B 八成的好处，而只付一个文件的成本。
3. 若将来真的需要拆包，因为所有层都只交换 `dict[str, Any]` + `Config`，**机械搬移即可完成 A→B 迁移，签名零改动**——这是本推荐刻意保留的逃生通道。触发拆包的条件写在 §7，不靠拍脑袋。
4. 流式实现（A）与分层实现（B）在性能上等价，性能不构成选型理由；选型只看改动面与可维护性，这两项 A 更优。

**给门下省的明确复核点**：如果你认为「程序」一词隐含必须提供可 `import` 的库接口，则应改推荐方案 B；请把该判断写进 `03-redteam.md`，我会在下一轮按 B 重出骨架。

---

## 5. 推荐方案的模块边界与关键签名（与 `05-impl/` 一一对应）

```
05-impl/
├── csv2json.py       # 全部实现（五层，见下）；既是库也是 CLI
├── test_csv2json.py  # 标准库 unittest；骨架阶段全部 skip，实现后置 IMPLEMENTED=True
└── README.md         # 用法、退出码、JSON 输出契约
```

`csv2json.py` 内部签名（**实现者不得改动公开签名，改签名须回退到本文件评审**）：

```python
@dataclass(frozen=True)
class Config:                       # 唯一配置载体，frozen 保证层间不可暗改状态
    delimiter: str = ","
    quotechar: str = '"'
    encoding: str = "utf-8-sig"
    has_header: bool = True
    fieldnames: Sequence[str] | None = None   # 仅在 has_header=False 时使用
    restval: str = ""                          # 缺列填充值
    restkey: str = "_extra"                    # 多列收纳键
    strict: bool = False                       # True 时列数不齐直接报错
    number_format: str = "array"               # "array" | "ndjson"
    indent: int | None = 2                     # None = 紧凑输出；ndjson 强制 None
    infer_types: bool = False                  # A3：默认关闭
    ensure_ascii: bool = False

class CsvToJsonError(Exception): ...          # 所有可预期失败的基类（携带行号）
class RowShapeError(CsvToJsonError): ...      # strict 模式下列数不齐

@dataclass
class Stats:                                  # convert 的返回值，CLI 用它决定退出码/日志
    rows: int = 0
    warnings: int = 0

# --- CSV 层：只负责 RFC4180 与表头，不做任何类型或格式决策 ---
def read_records(stream: TextIO, cfg: Config) -> Iterator[dict[str, Any]]: ...

# --- 规整层：空行、列名去空白、缺列/多列、重复列名 ---
def normalize_record(row: dict[str, Any], cfg: Config, line_no: int) -> dict[str, Any]: ...

# --- 策略层：默认恒等；infer_types=True 时走无损推断 ---
def coerce_record(row: dict[str, Any], cfg: Config) -> dict[str, Any]: ...

# --- 序列化层：流式写出，返回写出条数；array 模式手工拼 [ , ] 以保证 O(1) 内存 ---
def dump_records(records: Iterable[dict[str, Any]], out: TextIO, cfg: Config) -> int: ...

# --- 编排层：全程序唯一接触文件路径/stdio 的地方 ---
def convert(infile: Optional[Path], outfile: Optional[Path], cfg: Config) -> Stats: ...

# --- CLI 层：只解析参数、构造 Config、映射退出码，不含业务逻辑 ---
def build_parser() -> argparse.ArgumentParser: ...
def main(argv: Optional[Sequence[str]] = None) -> int: ...
```

**依赖方向单一**：`main → convert → {read_records, normalize_record, coerce_record, dump_records}`，反向依赖为零。任何一层都不读环境变量、不 print（除 CLI 层向 stderr 写告警）。

---

## 6. CLI 与输出契约

```
用法: csv2json [infile.csv] [-o outfile.json] [选项]
  -o/--output PATH        输出文件；缺省 stdout
  --delimiter C          分隔符，缺省 ","
  --quotechar C          引号字符，缺省 '"'
  --encoding NAME        输入编码，缺省 utf-8-sig（自动去 BOM）
  --no-header            首行不是表头，需配 --fieldnames a,b,c
  --fieldnames LIST      --no-header 时的列名，逗号分隔
  --format {array,ndjson} 缺省 array
  --indent N|none        缺省 2；none 为紧凑单行
  --infer-types          开启无损类型推断（默认关闭，见 A3）
  --strict               列数不齐即报错退出，而非补空/收纳
  --version / -h
```

- **输出形状**：`--format array` → `[{"id":"1","name":"A"},{"id":"2","name":"B"}]`；`--format ndjson` → 每行一个对象，无外层数组。
- **退出码**：`0` 成功（含空输入）；`1` IO/编码/CSV 解析/`--strict` 违例失败；`2` 用法错误（argparse 默认）。
- **空输入**：array 模式输出 `[]`，退出码 0（不写空文件，避免下游把「空文件」当解析失败）。
- **告警**：列数不齐等可容忍问题以 `csv2json: warning: line 42: ...` 写到 stderr，不进 stdout，保证管道纯净。
- **stdout 收尾**：写出后不额外补空行；文件模式用 `with` 保证落盘。

---

## 7. 验证计划与「A→B 拆包」的触发条件

**验证**（由门下省执行，`05-impl/test_csv2json.py` 已按此列出用例）：
1. 基础：两行两列 → 数组形 JSON，键为表头。
2. 引号：字段内含 `,`、`"`（转义为 `""`）、`\n`（RFC 4180 多行字段）。
3. BOM：带 `\ufeff` 的 UTF-8 文件，首个列名不得含 BOM。
4. 换行：CRLF 与 LF 结果一致。
5. 脏行：短行补 `""`、长行入 `_extra`，并计一次 warning；`--strict` 下退出码 1。
6. 空文件 / 只有表头：`[]` 且退出码 0。
7. 大文件：10 万行 > 100 MB 级，用 `tracemalloc` 断言峰值内存不随行数线性增长（流式回归防线）。
8. 编码：GBK 输入配 `--encoding gbk` 可正确解出中文。
9. ndjson：行数与记录数相等，每行可独立 `json.loads`。
10. 端到端：`python csv2json.py in.csv -o out.json` 与 `cat in.csv | python csv2json.py` 输出一致。

**拆包（A → B）触发条件**（任一成立即重提架构，不在原地打补丁）：
- 需要第 2 种输出格式且其写出逻辑超过 40 行（如 XML/Parquet 式嵌套）；
- 需要被别的程序当库调用，且调用方要求稳定公开 API；
- `csv2json.py` 超过约 400 行，或 `main()` 内出现业务分支。

---

## 8. 留给门下省的风险清单（供 `03-redteam.md` 取材）

1. **A1 语言假设**：若运行环境无 Python 3.9+，整套方案需改 Node（并自写 RFC 4180 状态机）——请优先验证解释器是否存在。
2. **A4 BOM**：`utf-8-sig` 只去文件头 BOM；若某字段中间出现 BOM 字符不会被清理，是否需要处理请裁决。
3. **重复列名**：两个同名表头会互相覆盖（后者胜出）。是否改为 `name`、`name_2` 请裁决；当前取「覆盖 + warning」。
4. **`_extra` 键名冲突**：若 CSV 本身有名为 `_extra` 的列会与多列收纳撞键，当前约定「用户列优先，收纳改用 `_extra_2`」。
5. **类型推断语义**（`--infer-types`）：`007`、`1e5`、`""`（空串→`null` 还是 `""`）、`NaN`、超 2^53 整数都是歧义点；默认关闭以规避，若开启需逐条定义。
6. **流式与缩进**：`--indent` + array 模式下手工拼装需保证缩进层级正确（首层 `[`、元素间 `,`、收尾 `]`），是本轮最容易写错的地方。
7. **ndjson 与 `--indent` 交互**：当前约定 ndjson 忽略 indent，需在 `--help` 中说明。
8. **不做 `--infer-types` 时的 JSON 语义**：所有值都是字符串，`null` 不会出现（空字段是 `""`），下游若期望 `null` 需明示。
