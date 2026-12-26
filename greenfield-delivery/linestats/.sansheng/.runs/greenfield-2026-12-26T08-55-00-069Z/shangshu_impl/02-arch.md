# linestats 架构决策（候选稿）

本文和 `05-impl/` 是提供给门下省审查、再由尚书省实现的候选设计。骨架只固定模块职责、公共签名和入口，不包含计数、解码和输出编排的业务实现。目标是用 Python 3 标准库交付可导入的 `line_stats` 包和名为 `linestats` 的命令行程序。

## 模块边界与依赖方向

采用 `src/` 布局，避免在源码目录直接运行解释器时误导入未安装的工作树。依赖只能沿下表向下流动，不能出现反向导入。

| 位置 | 职责与边界 |
| --- | --- |
| `line_stats/model.py` | 定义不可变的 `LineStats` 结果及 `as_dict()`；不读输入，不打印。它是依赖图的叶子。 |
| `line_stats/counter.py` | 提供纯函数 `analyze_text(text) -> LineStats`。只接收已解码的 `str`，负责行、非空行和最长行的定义；不处理文件或编码。 |
| `line_stats/errors.py` | 定义预期的输入失败：`InputReadError(source, reason)` 与 `InvalidUtf8Error(source, byte_offset)`，共同继承 `LineStatsError`。异常携带结构化信息，不拼命令行前缀。 |
| `line_stats/reader.py` | 提供 `read_utf8(path=None, *, stdin=None) -> str`。`path is None` 读二进制 stdin，否则打开文件；只在这里做 I/O 和严格解码，并把 `OSError`、`UnicodeDecodeError` 转成上述异常。 |
| `line_stats/cli.py` | 解析参数、调用读取和计数、把结果写成 JSON，并格式化预期错误。它不自行计数或解码，也不让底层异常直接变成 traceback。 |
| `line_stats/__init__.py` | 只重导出稳定的库接口：`LineStats`、三个异常类、`analyze_text`、`read_utf8`。导入包不读 stdin、不解析参数、不打印。 |
| `line_stats/__main__.py` | 仅把 `main()` 的返回码交给 `SystemExit`，使 `python -m line_stats` 与安装后的脚本走同一个入口。 |
| `tests/` | 只依赖标准库 `unittest`，按纯计数、读取错误、CLI 边界和公开表面分层；不从 CLI 测试中复制一套计数逻辑。 |

`counter` 依赖 `model`；`reader` 依赖 `errors`；`cli` 依赖 `reader`、`counter`、`model` 和 `errors`；`__init__` 与 `__main__` 是最外层适配。这样可以在不接触文件系统的前提下验证计数规则，也可以直接给读取器传入内存字节流验证编码错误。

## 公共接口与计数语义

`LineStats` 含有序的三个整数属性 `lines`、`nonempty`、`longest`，构造后不可变。`as_dict()` 返回键顺序固定为 `lines`、`nonempty`、`longest` 的新字典。`analyze_text` 不修改入参、不访问全局状态，也不做 Unicode 规范化。

行采用 Python `str.splitlines()` 的边界语义，包括 LF、CRLF、CR 以及该方法认识的其他 Unicode 行边界。因此空串有 0 行；末尾的单个换行结束最后一行，不额外制造空行；`"\n"` 是一行空行，`"a\n\n"` 是两行，其中一行非空。`nonempty` 只排除长度为 0 的行，仅含空格或制表符的行仍算非空。`longest` 按 Python 字符串的码点计数，制表符、组合字符的每个码点、代理项和补充平面字符都按各自码点数计算，不做终端显示宽度或字素簇换算。无行时 `longest` 为 0，否则取各行长度的最大值，不需要保留原行文本。

`read_utf8` 的文件路径参数接受 `str` 或 `os.PathLike[str]`。显式传入 `stdin` 时必须提供二进制流；两者都未提供时默认使用 `sys.stdin.buffer`。读取文件也用二进制模式，随后只调用严格的 `utf-8` 解码，因此不会先按平台编码解释，也不会把 CRLF 自动改成 LF。UTF-8 BOM 会解码为 U+FEFF 并作为首行字符保留，计入长度和非空判断；`utf-8-sig` 不属于默认语义。NUL 是合法字符；UTF-16、区域编码、截断的多字节序列和孤立续字节都属于非法 UTF-8。

## CLI 契约

语法为 `linestats [-h] [--input PATH]`。只提供这一个输入选项，并关闭 argparse 的长选项缩写；没有位置参数。省略 `--input` 时从 stdin 读到 EOF；给了路径就只读该文件，`-` 不会被特殊解释，要读 stdin 应省略选项。

成功时退出码为 0，stdout 只写一行紧凑 JSON，例如 `{"lines":2,"nonempty":1,"longest":3}\n`，字段固定为 `lines`、`nonempty`、`longest`，stderr 为空。`--help` 退出 0；参数拼写、缺少选项值或多余位置参数由 argparse 以退出码 2 报用法错误。文件不存在、路径不可读、stdin 读取失败等 `InputReadError` 和非法 UTF-8 的 `InvalidUtf8Error` 都以退出码 1 结束，stdout 为空，stderr 只输出一条以 `linestats: error: ` 开头并以换行结尾的说明。文件源的说明包含路径和底层原因；解码错误包含源名和 `UnicodeDecodeError.start` 对应的字节偏移，标准输入的源名固定为 `standard input`。API 不截断超长片段，CLI 也不打印 traceback。

`cli.main(argv=None, *, stdin=None, stdout=None, stderr=None) -> int` 是控制台脚本入口，流缺省时分别取生产环境的二进制 stdin、文本 stdout 和文本 stderr。所有 CLI 输出（包括 `--help` 的帮助文本和 argparse 的用法错误诊断）均写入 `main()` 的注入 `stdout` / `stderr`，不得写入进程全局流。`--help` 和用法错误仍由 argparse 通过 `SystemExit` 结束，这是该库的既定行为。`run(...)` 是便于测试的编排层：先完整读取、解码并计算，再渲染到临时字符串，最后一次性写 stdout；只捕获两种已建模的输入异常。这样失败不会留下半截 JSON，编程错误也不会被伪装成用户输入错误。`render_json(stats)` 只生成含末尾换行的序列化文本，不负责退出或诊断。

## 测试策略与验收边界

计数测试用表驱动方式覆盖空串、无换行文本、不同行终止符、末尾换行、连续空行、纯空白、Unicode 补充平面字符和组合字符，并断言三个字段及 `as_dict()` 的键顺序。读取测试使用临时文件和 `io.BytesIO`，覆盖文件与 stdin、LF/CRLF 原样保留、首部 BOM、NUL、非法字节的准确偏移、缺失文件及 `OSError` 映射；无需网络或第三方模拟库。CLI 测试通过注入的字节/文本流覆盖成功时的精确 JSON 与空 stderr、两类输入失败的退出码和空 stdout、默认 stdin，以及 argparse 的退出码 2。另用真实子进程验证 `python -m line_stats --help` 和入口转发，并静态确认 `pyproject.toml` 的控制台脚本指向 `line_stats.cli:main`。

当前骨架附带的 `tests/test_contract.py` 只验证公开导出和解析器形状，用来防止下游无意改掉接口，并不代替上面的业务测试。现阶段可以验证源码可编译、TOML 可解析、帮助入口可达；在尚书省补齐实现前，不应把骨架的帮助通过或结构测试通过表述为功能完成。

## 优点

纯计数与 I/O 分离后，业务规则只有一处，表驱动测试快且不受平台换行影响。只有读取器接触原始字节，可以可靠区分格式错误和编程错误；CLI 拥有唯一的输出格式与错误呈现，库调用方仍可使用结构化异常。`src/` 布局和精简的顶层导出减少误导入与耦合，入口和测试替身也都有明确接缝。

## 缺点/代价

整个输入先成为字节串，再成为字符串，`splitlines()` 还可能需要行列表，峰值内存随文本大小增长，不适合超大输入；这是换取严格解码、简单实现和错误前不产生部分输出的代价。`src/` 布局要求安装后运行或显式设置导入路径。`setuptools` 是构建工具，运行时和测试仍不依赖任何第三方包，但离线构建环境需要预先备好构建后端。固定 BOM 保留、Unicode 行边界和码点计数虽然可预测，却可能与按字节、终端列宽或“去掉 BOM 后的可见字符”作出的预期不同，因此必须由契约测试固定下来。
