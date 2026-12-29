---
version: "1.0"
task_id: lookup
project: library
baseline: "edition-1"
environment: test
targets: [web]
scope: [holdings]
account: reader
allowed_actions: [read]
evidence: redacted
rules:
  - id: LIB-01
    scope: holdings
    basis: 馆藏查询验收单第 3 行
    expected: 已知完整书号只能查出本馆对应的馆藏。
  - id: LIB-02
    scope: holdings
    basis: 馆藏查询验收单第 4 行
    expected: 同一书号下的多册图书按馆藏条码逐册列出，不合并。
  - id: LIB-03
    scope: holdings
    basis: 馆藏查询验收单第 5 行
    expected: 在架未借出的显示可借，已借出的显示已借出。
  - id: LIB-04
    scope: holdings
    basis: 馆藏查询验收单第 6 行
    expected: 有效书号无匹配时显示未找到馆藏并清除上次结果。
---
# 馆藏查询离线设计示例

以一份需求为输入，保留本馆身份隔离及状态差异。资料未确定空格行为，先登记问题。未接入站点或真实账号。
