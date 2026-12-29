---
version: "1.0"
project: library
task_id: lookup
baseline: "edition-1"
environment: test
targets: [api]
scope: [holdings]
account: reader
allowed_actions: [read]
evidence: redacted
rules:
  - id: LIB-001
    scope: holdings
    basis: 馆藏查询验收单第 1 条
    expected: 未借出的在架图书应显示可借。
---
# 馆藏查询示例

以已有的合成馆藏记录核对状态。只允许查看，禁止借出、归还、变更或新建记录。
