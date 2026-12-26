# linestats

`linestats` 统计 UTF-8 文本的总行数、非空行数和最长行的字符数，并把结果写成一行紧凑 JSON。项目只使用 Python 3.11 及以上版本的标准库，运行时和测试没有第三方依赖。

## 使用

安装后可直接使用 `linestats` 命令；未安装时先把 `src` 加入 `PYTHONPATH`，再使用模块入口：

```text
python -m line_stats < notes.txt
python -m line_stats --input notes.txt
python -m line_stats --help
```

省略 `--input` 时从标准输入读到 EOF。`-` 不是标准输入的别名；需要标准输入时省略该选项。成功结果形如 `{"lines":2,"nonempty":1,"longest":3}`，stdout 只有一行 JSON，stderr 为空。

文件不存在、文件或标准输入读取失败、输入不是合法 UTF-8 时，stdout 为空，stderr 输出以 `linestats: error: ` 开头的诊断，退出码为 1。帮助写入 stdout 并以 0 退出；参数、选项值或位置参数错误由 `argparse` 写入 stderr 并以 2 退出。即使 `main()` 的流被注入，帮助和用法错误也使用注入的 stdout/stderr，不会写到进程全局流。

安装后的控制台命令为 `linestats`，导入时使用 `line_stats`：

```python
from line_stats import analyze_text, read_utf8

stats = analyze_text("alpha\n\nbeta\n")
assert stats.as_dict() == {"lines": 3, "nonempty": 2, "longest": 5}

text = read_utf8("notes.txt")
```

`LineStats` 是含 `lines`、`nonempty`、`longest` 的不可变对象，`as_dict()` 每次返回键顺序固定的新字典。`analyze_text()` 按 Python `str.splitlines()` 的行边界计数；空串为零行，末尾单个换行不额外制造空行，连续换行会形成空行。`nonempty` 只排除长度为零的行，空格和制表符行仍算非空。`longest` 按 Python 字符串码点数计算，不做终端显示宽度、字素簇或 Unicode 规范化换算。

`read_utf8()` 以二进制模式完整读取后再严格解码 UTF-8，保留 CRLF、BOM 对应的 U+FEFF 和 NUL。读取失败抛出 `InputReadError(source, reason)`；解码失败抛出 `InvalidUtf8Error(source, byte_offset)`，偏移来自 `UnicodeDecodeError.start`。标准输入的源名固定为 `standard input`。

## 测试

在本目录运行：

```text
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src python -B -m unittest discover -s tests -v
```

PowerShell 可先执行 `$env:PYTHONDONTWRITEBYTECODE = "1"` 和 `$env:PYTHONPATH = "src"`。测试覆盖纯计数、文件与标准输入读取、错误映射、CLI 的成功及失败边界、注入流和默认流、真实模块子进程入口，并静态核对打包元数据。

## 已知限制

`04-todo.json` 的 RT-03 仍是 `accepted_risk`：CLI 当前把逻辑来源和底层原因直接插入诊断，没有增加可逆转义。若路径或底层原因本身包含换行、回车、制表符或终端控制字符，物理诊断行可能被破坏。该已知风险保留在实现中，未被本次任务修复或掩盖。
