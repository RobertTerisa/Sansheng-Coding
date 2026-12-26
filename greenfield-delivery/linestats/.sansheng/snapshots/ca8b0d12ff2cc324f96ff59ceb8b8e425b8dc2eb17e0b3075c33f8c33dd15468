# linestats

`linestats` 统计 UTF-8 文本的总行数、非空行数和最长行的字符数，并把结果写为 JSON。项目只使用 Python 标准库，运行时和测试没有第三方依赖。

> 当前目录是架构骨架。解析器、类型和入口已经就位，计数、严格 UTF-8 读取、JSON 渲染与错误映射仍由后续阶段实现，相关位置目前会抛出 `NotImplementedError`。完整契约见 [架构决策](../02-arch.md)。

目标用法：

```text
python -m line_stats < notes.txt
python -m line_stats --input notes.txt
python -m line_stats --help
```

成功结果形如 `{"lines":2,"nonempty":1,"longest":3}`。省略 `--input` 时读取 stdin；路径 `-` 不是 stdin 的别名。不存在的文件、读取失败和非法 UTF-8 向 stderr 报错并以状态 1 退出，命令行用法错误以状态 2 退出。空文本的三个值均为 0；行边界、空白行、BOM 和字符计数的精确定义以架构文档为准。

安装后的控制台命令为 `linestats`，导入时使用 `line_stats`：

```python
from line_stats import analyze_text

stats = analyze_text("alpha\n\nbeta\n")
result = stats.as_dict()
```

在实现完成后，可从本目录运行标准库测试：

```text
python -m unittest discover -s tests -v
```

未安装工作树时，把 `src` 加入 `PYTHONPATH`。当前的结构测试只检查公开导出和 CLI 解析器形状，不代表业务已经完成。
