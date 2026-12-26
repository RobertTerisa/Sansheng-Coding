# Greet 骨架

这是待实现候选，不是可用的问候工具。`greet()` 和命令行入口目前都抛出 `NotImplementedError`，契约测试明确标记为跳过。公共契约与错误语义以 [`../02-arch.md`](../02-arch.md) 为准。

Python 3 标准库即可，无需安装依赖。下一阶段应实现 `greet.py` 的规则，让 `cli.py` 只做参数与错误适配，补齐 `tests/` 中的断言并移除跳过标记，再把本文件改成面向使用者的说明。

最终产品的计划调用方式是 `python cli.py NAME`；从本目录运行 `python -m unittest discover -s tests -v` 执行测试。当前阶段只能确认源码可编译、签名可导入和测试骨架可发现。
