# 门下省红队审查

审查对象为 `01-spec.md`、`02-arch.md` 与 `05-impl/`。骨架把业务入口留在 `NotImplementedError` 是候选设计的既定范围，以下意见不以此本身为缺陷；意见针对公开行为尚未闭合、实现者容易作出不同选择，或当前环境无法验证交付承诺的地方。

## 已取得的证据

- 用 Python 3.13.13 在内存中 `compile()` 了 `05-impl/` 的 9 个 Python 文件，全部通过；用标准库 `tomllib` 读取 `pyproject.toml` 成功，确认脚本映射为 `line_stats.cli:main`、运行依赖为空。
- 设置 `PYTHONDONTWRITEBYTECODE=1` 与 `PYTHONPATH=05-impl/src` 后，从 `05-impl/` 运行 `python -B -m unittest discover -s tests -v`，现有 2 个结构测试通过。这些测试不验证计数、读取、错误呈现或安装入口。
- 以 `io.StringIO()` 作为 `main()` 的 `stdout`、`stderr` 实测：`--help` 的退出码为 0，但两个注入流均为空，进程全局 stdout 收到 225 个字符；非法选项的退出码为 2，两个注入流也均为空，进程全局 stderr 收到 85 个字符。
- 同一环境里 `importlib.util.find_spec("setuptools")` 为 `None`，`pip` 存在。`pyproject.toml:2-3` 要求 `setuptools>=68` 与 `setuptools.build_meta`。本次未构建、安装或下载任何东西。

## RT-01：把 argparse 的输出纳入 `main()` 的流契约 — major

`cli.main(argv=None, *, stdin=None, stdout=None, stderr=None)` 暴露了输出流，但架构只说明帮助和用法错误仍由 argparse 抛出 `SystemExit`，没有说明它们是否受注入流约束。骨架的 `parse_args(argv)` 在实际的 `sys.stdout`、`sys.stderr` 上输出，直到解析成功后才把注入流交给 `run()`。因此调用方即使传入了捕获流，也无法从这些流读取帮助或用法错误，输出还泄漏到进程全局流。子进程测 `--help` 只能证明入口可达，不能发现这个公共 API 的缺口。

需要明确并落实：成功结果、可预期输入错误、argparse 帮助和用法错误都遵循同一组注入流；参数解析的 0/2 退出码及 `SystemExit` 行为不变。单元测试应分别调用 `main(["--help"])` 和 `main(["--bad"])`，断言注入的 stdout/stderr 收到完整内容、另一个注入流为空、进程全局流不受影响，并覆盖默认流路径。

## RT-02：离线声明的构建后端在目标环境缺失 — major

交付目标是可导入的包、名为 `linestats` 的命令和 `pyproject.toml`。架构承认 `setuptools` 是构建工具，并提出离线环境应预装后端；但当前满足 `requires-python` 的 Python 并未预装它。由于审查和后续交付禁止联网或临时安装依赖，现有声明不能在该环境产出 wheel、安装包或控制台脚本，`PYTHONPATH=src` 下的结构测试也不能替代这项验证。

尚书省需要提供一条在干净源码副本、目标 Python、无网络且不临时安装依赖时仍可执行的构建安装路径，并实际验证安装产物；或者由能够提供声明前置的授权环境完成同等验证。验收至少包括构建产物、隔离安装后的导入、生成入口对 `--help` 的 0 退出以及元数据中的项目名和版本。不能只把“构建环境需自备 setuptools”留作交付后的条件，同时在完成报告中声称控制台命令已经验证。

## RT-03：诊断文本的单行承诺没有规定转义 — minor

架构要求输入错误在 stderr 只输出一条以换行结尾的诊断，同时要求文件来源包含原路径与底层原因。它没有规定路径或底层原因含有 CR、LF、制表符、ESC 等字符时如何呈现。POSIX 文件名可以包含换行和控制字符，自定义 `OSError` 的原因也不受此限制；直接拼接会让一条诊断变成多行或驱动终端控制序列。异常属性是原值还是清洗值、`reason` 取 `str(exc)` 还是 `strerror` 也未明确规定，实现和测试容易各自决定。

应保留结构化异常的原始来源信息和完整原因，只在 CLI 渲染边界采用有文档、可逆且不截断的转义。验收用包含换行、回车、制表符和 ESC 的源名与原因，分别覆盖读取错误和 UTF-8 错误：stderr 以规定前缀开头，只在末尾有一个 LF，没有其他原始控制字符，转义后的来源、原因与偏移仍可辨认，stdout 为空；超长来源和原因也不得被截断。
