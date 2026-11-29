# 05-impl —— CSV → JSON 可编译骨架（对应 `02-arch.md` 方案 A）

## 文件

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| `csv2json.py` | 骨架（可导入/可编译，函数体为 `raise NotImplementedError`） | 五层结构已定稿：`read_records` → `normalize_record` → `coerce_record` → `dump_records`，由 `convert` 拼装，`main` 只做 CLI |
| `test_csv2json.py` | 骨架 | 用例清单已按 `02-arch.md` §7 十条列全；`IMPLEMENTED = False` 时全 skip，实现完后置 `True` |
| `README.md` | 本文件 | 用法、契约、实现须知 |

**公开签名与 `02-arch.md` §5 一一对应。实现阶段只填函数体，不改签名；确需改签名请回到架构稿评审。**

## 用法（实现完成后即生效）

```bash
# 文件 → 文件
python csv2json.py in.csv -o out.json

# 管道
cat in.csv | python csv2json.py > out.json

# 每行一个 JSON 对象
python csv2json.py in.csv --format ndjson

# Excel 导出的 GBK 文件、首行不是表头
python csv2json.py in.csv --encoding gbk --no-header --fieldnames id,name
```

## 输出契约

- 默认 `[{"id":"1","name":"A"}, ...]`，首行当表头。
- 值**默认全部是字符串**，不产生 `null`；空字段是 `""`。需要类型请显式 `--infer-types`（保守推断，见架构稿 §8 风险 5）。
- 空输入输出 `[]`，退出码 `0`。
- 退出码：`0` 成功 / `1` IO·编码·CSV 解析·`--strict` 违例 / `2` 用法错误。
- 告警只写 stderr，不污染 stdout。

## 实现须知（最容易写错的三处）

1. **流式不可退化**：`dump_records` 必须边收边写（array 模式手工拼 `[` `,` `]`），禁止 `list(...)` 后再 `json.dump`；`test_memory_does_not_grow_with_rows` 会抓这种退化。
2. **BOM**：默认 `utf-8-sig`，否则首个列名会带 `\ufeff`。
3. **列数不齐**：缺列填 `restval`，多列入 `restkey`（默认 `_extra`，与用户列撞名时退到 `_extra_2`）；`--strict` 下改抛 `RowShapeError`。

## 跑骨架

```bash
cd 05-impl
python -m unittest -v test_csv2json    # 骨架阶段应全绿（除 test_parser_contract 真实执行）
python csv2json.py --help              # 验证 CLI 层签名
```
