# csv2json

把单个 `.csv` 文件（或标准输入）转换成 JSON 数组的小工具。
零第三方依赖，只需要 Python 3.8+。

> 架构与设计理由见上一级目录的 `02-arch.md`（方案 A）。

## 用法

```bash
# 文件 -> 文件
python csv2json.py data.csv -o data.json

# 管道
type data.csv | python csv2json.py > data.json

# 美化 + 类型推断
python csv2json.py data.csv -o data.json --typed --indent 2

# Excel 导出的分号分隔文件
python csv2json.py data.csv -d ";" -o data.json
```

转换结果形如：

```json
[{"name":"中东","qty":"1"},{"name":"北欧","qty":"2"}]
```

## 选项

| 选项 | 说明 |
|---|---|
| `CSV` | 输入路径，默认为 `-`（标准输入） |
| `-o, --output JSON` | 输出路径，默认为 `-`（标准输出） |
| `-d, --delimiter CHAR` | 分隔符，默认 `,`；制表符写 `\t` |
| `-e, --encoding ENC` | 输入编码，默认 `utf-8-sig`（自动去 BOM） |
| `--no-header` | 首行不是表头，键名自动为 `col1..colN` |
| `--typed` | 整数/浮点/`true`/`false`/`null`/空串 → JSON 原生类型 |
| `--on-ragged {error,pad,truncate}` | 字段数与表头不一致时的策略，默认 `error` |
| `--indent N` | 缩进美化，默认紧凑单行 |
| `--no-atomic` | 直接写目标文件（默认先写 `.tmp` 再改名，避免半截文件） |
| `-v, --verbose` | 在 stderr 打印记录条数 |
| `--version` | 打印版本 |

## 语义约定

- 输出恒为 UTF-8、无 BOM、LF 换行，中文不转义（`ensure_ascii=False`）。
- 默认所有值保持字符串；只有 `--typed` 才做类型推断，且**不会**改动 `007`（前导零）这类值。
- 空输入、仅表头 → 输出 `[]`，退出码 0。
- 空白行跳过；重复表头名、空表头名 → 报错退出（退出码 3）。
- 字段数与表头不一致：默认报错；`pad` 补空串（`--typed` 时变 `null`），`truncate` 截断多余字段。

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 2 | 用法/参数错误 |
| 3 | 数据错误（表头重复/为空、ragged 且策略为 error、CSV 语法错误） |
| 4 | I/O 错误（打不开文件、编码错误、写盘失败） |

## 测试

```bash
python -m compileall -q csv2json.py
python -m unittest discover -s tests -v
```

## 可选：安装成命令

`pyproject.toml` 已经写好入口点（不安装也能直接 `python csv2json.py`）：

```bash
pipx install .        # 之后可直接 csv2json data.csv -o data.json
```

严格离线环境下 `pip install .` 的隔离构建可能尝试联网拉取 build 依赖；
若不允许联网，直接删掉 `pyproject.toml` 即可，CLI 用法完全不受影响。
