import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generateMessages } from '@cucumber/gherkin'
import { parse, stringify } from 'yaml'
import { ROOT } from '../src/config.mjs'
import { shipped } from '../scripts/template.mjs'
import { intake, plan } from '../src/planning.mjs'
import { publish } from '../src/review.mjs'
import { ingestSource } from '../src/workspace-files.mjs'
import {
  parseBasisLines,
  inspectReq,
  lintPlan,
  scaffoldPlan,
  analyzeImpact,
  loadPairwiseSpec,
  generatePairwise
} from '../src/plan-assist.mjs'
import { read, save, root, rejects, linkDeps } from './workspace.mjs'

const basePrd = [
  '# 馆藏查询需求',
  '',
  '## 1. 在架查询',
  '本馆读者可按书名精确或模糊查询馆藏状态，每页最多展示 20 条记录。',
  '未借出的在架图书在列表中应显示为「可借」状态。',
  '',
  '## 2. 借阅时效与权限',
  '单次借阅有效期不超过 30 天，逾期记录仅限管理员审核后撤销。',
  '跨馆预约扣费比例待定，异常提示文案尽量友好提示。'
].join('\n') + '\n'

const baseFeature = [
  '# language: zh-CN',
  '@Web',
  '功能: 馆藏状态查询',
  '  @LIB-001',
  '  场景大纲: 在架状态显示',
  '    当 输入<书名>',
  '    那么 显示对应馆藏状态',
  '    例子:',
  '      | 书名 |',
  '      | 书A |',
  '      | 书B |'
].join('\n') + '\n'

function setupProject(proj = 'v17demo', task = 'lookup', { withFeature = true } = {}) {
  const projCfg = parse(read('templates/project.yaml'))
  projCfg.project = proj
  save(`projects/${proj}/project.yaml`, stringify(projCfg))
  save(`projects/${proj}/requirements/${task}.md`, basePrd)
  if (withFeature) save(`projects/${proj}/requirements/${task}.feature`, baseFeature)
  const taskYaml = {
    version: '1.0',
    project: proj,
    task_id: task,
    baseline: 'edition-1',
    environment: 'test',
    targets: ['api'],
    scope: ['holdings'],
    account: 'reader',
    allowed_actions: ['read'],
    evidence: 'redacted',
    rules: [
      { id: 'LIB-001', scope: 'holdings', basis: '第5行', expected: '未借出的在架图书应显示为「可借」状态。' },
      { id: 'LIB-002', scope: 'holdings', basis: '第8行', expected: '单次借阅有效期不超过 30 天，逾期仅限管理员审核后撤销。' }
    ]
  }
  save(`projects/${proj}/tasks/${task}.md`, '---\n' + stringify(taskYaml).trimEnd() + '\n---\n# 馆藏查询验收任务\n\n核对在架展示与借阅时效权限规则。\n')
}

test('parseBasisLines：正确解析单行、区间、多行及 L 行号，不误匹配规则编号', () => {
  assert.deepEqual(parseBasisLines('第5行'), [5])
  assert.deepEqual(parseBasisLines('第3-5行'), [3, 4, 5])
  assert.deepEqual(parseBasisLines('第3至5行，第8、10行'), [3, 4, 5, 8, 10])
  assert.deepEqual(parseBasisLines('LIB-001 参见 L12-L14 和 L20'), [12, 13, 14, 20])
  assert.deepEqual(parseBasisLines('仅文字无行号 LIB-002'), [])
})

test('inspectReq：输出章节树、歧义词、边界线索、Feature 分布且不污染 intake 脱敏摘要', () => {
  setupProject('insp', 'lookup')
  const { summary } = intake('insp', 'lookup', root)
  assert.ok(!JSON.stringify(summary).includes('本馆读者'))

  const res = inspectReq('insp', 'lookup', root)
  assert.equal(res.mode, 'document+feature')
  assert.equal(res.sections.length, 3)
  assert.equal(res.sections[1].title, '1. 在架查询')
  assert.equal(res.sections[1].startLine, 3)
  assert.equal(res.sections[1].endLine, 6)

  // 歧义词嗅探（第 9 行包含 "待定"）
  assert.ok(res.ambiguities.some(a => a.line === 9 && a.kind === 'tbd' && a.terms.includes('待定')))
  // 边界与权限线索
  assert.ok(res.boundaryHints.number.totalHits >= 2)
  assert.ok(res.boundaryHints.date.totalHits >= 1)
  assert.ok(res.boundaryHints.pagination.totalHits >= 1)
  assert.ok(res.boundaryHints.permission.totalHits >= 1)
  assert.ok(res.boundaryHints.state.totalHits >= 1)
  assert.ok(res.recommendedPacks.includes('number') && res.recommendedPacks.includes('date'))

  // Feature 分布与任务对齐
  assert.equal(res.featureOverview.length, 1)
  assert.equal(res.featureOverview[0].examples, 2)
  assert.deepEqual(res.taskAlignment.untrackedFeatureScenarios, [])
  assert.deepEqual(res.taskAlignment.rulesWithoutFeature, ['LIB-002'])
})

test('scaffoldPlan：首次生成可直接通过 plan()；--merge 保留手写旧用例并增量追加新规则与新 Feature', () => {
  setupProject('scaf', 'lookup')
  // dry-run 不落盘
  const preview = scaffoldPlan('scaf', 'lookup', { dryRun: true, root })
  assert.equal(preview.dryRun, true)
  assert.ok(preview.preview.includes('LIB-001#1'))
  assert.equal(existsSync(join(root, 'projects/scaf/plans/lookup.yaml')), false)

  // 首次生成并落盘
  const created = scaffoldPlan('scaf', 'lookup', { root })
  assert.equal(created.status, 'created')
  assert.equal(created.rules, 2)
  assert.equal(created.cases, 3) // LIB-001 两个 Feature 实例 + LIB-002 一条需求骨架
  assert.deepEqual(created.addedTraces, ['LIB-001', 'LIB-002'])
  // 生成结果直接通过 plan() 与 publish()
  const built = plan('scaf', 'lookup', root)
  assert.equal(built.cases.length, 3)
  assert.equal(built.examples.length, 2)

  // 未加 --merge 时拒绝覆盖已有 plan
  rejects(() => scaffoldPlan('scaf', 'lookup', { root }), /--merge/)

  // 模拟人工精修首条用例后，发生迭代增量（增加第 3 个 Feature 示例 + 增加规则 LIB-003）
  const planFile = join(root, 'projects/scaf/plans/lookup.yaml')
  const edited = parse(readFileSync(planFile, 'utf8'))
  edited.cases[0].page = '馆藏管理 - 书目查询页'
  edited.cases[0].title = '人工精修标题-在架可借验证'
  save('projects/scaf/plans/lookup.yaml', stringify(edited))

  save('projects/scaf/requirements/lookup.feature', baseFeature.trimEnd() + '\n      | 书C |\n')
  const taskPath = 'projects/scaf/tasks/lookup.md'
  const rawTask = readFileSync(join(root, taskPath), 'utf8')
  const updatedTask = rawTask.replace(
    'expected: 单次借阅有效期不超过 30 天，逾期仅限管理员审核后撤销。',
    'expected: 单次借阅有效期不超过 30 天，逾期仅限管理员审核后撤销。\n  - id: LIB-003\n    scope: holdings\n    basis: 第4行\n    expected: 每页最多展示 20 条馆藏记录。'
  )
  save(taskPath, updatedTask)

  const merged = scaffoldPlan('scaf', 'lookup', { merge: true, root })
  assert.equal(merged.status, 'merged')
  assert.deepEqual(merged.addedTraces, ['LIB-003'])
  assert.equal(merged.addedCases.length, 2) // LIB-001#3 + LIB-003 需求用例
  const after = parse(readFileSync(planFile, 'utf8'))
  assert.equal(after.cases.length, 5)
  assert.equal(after.cases[0].page, '馆藏管理 - 书目查询页')
  assert.equal(after.cases[0].title, '人工精修标题-在架可借验证')
  assert.ok(after.cases.some(c => c.example === 'LIB-001#3'))
  assert.ok(after.cases.some(c => c.rule === 'LIB-003'))
  assert.equal(plan('scaf', 'lookup', root).cases.length, 5)
})

test('lintPlan：一次吐全全部阻断错误（含精确漏映 Feature key）+ 全套质量建议 warnings', () => {
  setupProject('lint', 'lookup')
  scaffoldPlan('lint', 'lookup', { root })
  const planFile = join(root, 'projects/lint/plans/lookup.yaml')

  // 1) 注入多个并发结构错误：source_digest 漂移、缺 LIB-002 trace、漏映 LIB-001#2、空白行号、探索非待确认
  const broken = parse(readFileSync(planFile, 'utf8'))
  broken.source_digest = '0'.repeat(64)
  broken.trace = [{ rule: 'LIB-001', lines: [2] }] // 第 2 行是空行，且漏了 LIB-002
  broken.cases = [
    broken.cases[0], // 保留 LIB-001#1，漏掉 LIB-001#2
    { ...structuredClone(broken.cases[2]), id: 'T-09', origin: '探索', readiness: '可排期' } // 探索非待确认 + 导致 LIB-002 缺正式用例
  ]
  save('projects/lint/plans/lookup.yaml', stringify(broken))

  const badRes = lintPlan('lint', 'lookup', root)
  assert.equal(badRes.ok, false)
  const errCodes = new Set(badRes.errors.map(e => e.code))
  assert.ok(errCodes.has('source_digest_drift'))
  assert.ok(errCodes.has('invalid_trace_line'))
  assert.ok(errCodes.has('missing_trace_rule'))
  assert.ok(errCodes.has('explore_must_wait'))
  assert.ok(errCodes.has('missing_formal_case'))
  assert.ok(errCodes.has('unmapped_feature_example'))
  const unmappedErr = badRes.errors.find(e => e.code === 'unmapped_feature_example')
  assert.match(unmappedErr.message, /LIB-001#2/)

  // 2) 校验质量建议级 warnings：结构完全通过，但有模糊预期、basis 行号不一致、缺负向边界、待定词标可排期、命令式步骤、重复标题、缺 page
  setupProject('lintq', 'lookup', { withFeature: false })
  const { summary } = intake('lintq', 'lookup', root)
  const warnPlan = {
    version: '1.0', project: 'lintq', task_id: 'lookup', baseline: 'edition-1',
    source_digest: summary.source_digest, task_digest: summary.task_digest,
    title: '质量体检测试', objective: '检验全部质量提示',
    method: ['对照核验'], prerequisites: ['测试账号'], data: ['脱敏样本'], exclusions: ['写入'], questions: [],
    trace: [
      { rule: 'LIB-001', lines: [4] }, // tasks 中写第5行，故意不一致 -> basis_line_mismatch
      { rule: 'LIB-002', lines: [9] }  // 第9行含"待定" -> tbd_marked_ready
    ],
    cases: [
      {
        id: 'T-01', rule: 'LIB-001', title: '查询在架状态', priority: 'P1', origin: '需求', readiness: '可排期',
        setup: '本馆身份', steps: ['点击 div > button.search', '查看结果'], expected: '正常显示', evidence: '截图'
      },
      {
        id: 'T-02', rule: 'LIB-001', title: '查询在架状态', priority: 'P1', origin: '需求', readiness: '可排期',
        setup: '本馆身份', steps: ['打开查询页', '查看列表'], expected: '展示符合规则的状态标签', evidence: '截图'
      },
      {
        id: 'T-03', rule: 'LIB-002', title: '预约扣费查询', priority: 'P1', origin: '需求', readiness: '可排期',
        setup: '管理员身份', steps: ['进入预约页', '查看扣费规则'], expected: '展示扣费比例与有效期说明', evidence: '截图'
      }
    ]
  }
  save('projects/lintq/plans/lookup.yaml', stringify(warnPlan))
  const qRes = lintPlan('lintq', 'lookup', root)
  assert.equal(qRes.ok, true)
  const warnCodes = new Set(qRes.warnings.map(w => w.code))
  assert.ok(warnCodes.has('basis_line_mismatch'))
  assert.ok(warnCodes.has('vague_expected'))
  assert.ok(warnCodes.has('imperative_steps'))
  assert.ok(warnCodes.has('duplicate_case_title'))
  assert.ok(warnCodes.has('missing_negative_or_boundary'))
  assert.ok(warnCodes.has('tbd_marked_ready'))
  assert.ok(warnCodes.has('missing_page'))
})

test('analyzeImpact：规则级 Suspect Links、纯行号平移自动 --rebase-lines + --accept-shift 与实质变更防绕过保护', () => {
  setupProject('imp', 'lookup', { withFeature: false })
  scaffoldPlan('imp', 'lookup', { root })
  publish('imp', 'lookup', root) // 落盘快照

  // 场景 A：通过 ingestSource 在顶部插入 3 行背景说明（业务规则原文零变化，仅行号整体 +3）
  const shiftedPrd = '背景补充一。\n背景补充二。\n\n' + basePrd
  save('inbox/imp/v2-shifted.md', shiftedPrd)
  ingestSource('imp', 'lookup', 'inbox/imp/v2-shifted.md', { note: '顶部增加背景说明', base: root })

  const r1 = analyzeImpact('imp', 'lookup', { root })
  assert.equal(r1.sourceChanged, true)
  assert.equal(r1.baseline.exact, true)
  assert.equal(r1.summary.unchanged, 0)
  assert.equal(r1.summary.shifted, 2)
  assert.equal(r1.summary.suspect, 0)
  assert.deepEqual(r1.shifted.find(x => x.rule === 'LIB-001').newLines, [8])
  assert.deepEqual(r1.shifted.find(x => x.rule === 'LIB-002').newLines, [11])

  // 先执行 --rebase-lines（不加 --accept-shift）：平移 plan trace 与 task basis，但不自动刷 source_digest
  const r2 = analyzeImpact('imp', 'lookup', { rebaseLines: true, root })
  assert.equal(r2.rebased.digestUpdated, false)
  assert.deepEqual(r2.rebased.updatedTaskBasis.sort(), ['LIB-001', 'LIB-002'])
  const updatedPlan = parse(readFileSync(join(root, 'projects/imp/plans/lookup.yaml'), 'utf8'))
  assert.deepEqual(updatedPlan.trace.find(t => t.rule === 'LIB-001').lines, [8])
  assert.match(readFileSync(join(root, 'projects/imp/tasks/lookup.md'), 'utf8'), /第8行/)

  // 确认纯平移后执行 --rebase-lines --accept-shift（需还原前再测一次完整端到端纯平移接受）
  setupProject('imp2', 'lookup', { withFeature: false })
  scaffoldPlan('imp2', 'lookup', { root })
  publish('imp2', 'lookup', root)
  save('projects/imp2/requirements/lookup.md', shiftedPrd) // 故意不走 ingest，验证本机 plan-snapshots 也能精准工作！
  const rAccept = analyzeImpact('imp2', 'lookup', { rebaseLines: true, acceptShift: true, root })
  assert.equal(rAccept.baseline.source, 'local_snapshot_exact')
  assert.equal(rAccept.rebased.digestUpdated, true)
  // 纯平移接受后，直接通过 plan() 与 lintPlan() 且零 basis 冲突
  assert.equal(plan('imp2', 'lookup', root).cases.length, 2)
  assert.equal(lintPlan('imp2', 'lookup', root).ok, true)

  // 场景 B：混合变更 —— LIB-001 仅平移，LIB-002 原文被修改（30天 -> 15天）→ 必须标 Suspect 且坚决拒绝自动刷新 digest
  const modifiedPrd = '再插一行前言。\n' + shiftedPrd.replace('不超过 30 天', '不超过 15 天')
  save('projects/imp2/requirements/lookup.md', modifiedPrd)
  const rSuspect = analyzeImpact('imp2', 'lookup', { rebaseLines: true, acceptShift: true, root })
  assert.equal(rSuspect.summary.shifted, 1)
  assert.equal(rSuspect.summary.suspect, 1)
  assert.equal(rSuspect.suspect[0].rule, 'LIB-002')
  assert.ok(rSuspect.suspect[0].affectedCases.length >= 1)
  assert.ok(rSuspect.suspect[0].nearestCandidate && rSuspect.suspect[0].nearestCandidate.text.includes('15 天'))
  assert.equal(rSuspect.rebased.digestUpdated, false) // 安全红线：有 Suspect 时绝不偷偷刷新 source_digest！
  rejects(() => plan('imp2', 'lookup', root), /source_digest/)
})

test('generatePairwise：All-Pairs 两两 100% 覆盖、遵守 exclude 约束、确定性输出且 Gherkin 可直接被官方解析', () => {
  const spec = {
    factors: {
      角色: ['普通读者', '馆员', '管理员'],
      状态: ['草稿', '在架', '借出', '逾期'],
      渠道: ['Web', 'H5'],
      筛选: ['无条件', '书名精确', '书名模糊']
    },
    exclude: [
      { 角色: '普通读者', 状态: '草稿' },
      { 角色: '管理员', 渠道: 'H5', 筛选: '书名模糊' }
    ]
  }
  const r1 = generatePairwise(spec, { format: 'gherkin' })
  const r2 = generatePairwise(spec, { format: 'markdown' })

  assert.equal(r1.stats.fullCartesian, 72)
  assert.ok(r1.stats.generated < 25, '应显著压缩 72 种全组合，实际：' + r1.stats.generated)
  assert.equal(r1.stats.pairCoverage, 100)
  assert.ok(r1.stats.excludedPairs >= 1)
  assert.deepEqual(r1.cases, r2.cases) // 100% 确定性

  // 逐行验证零违背 exclude
  for (const row of r1.cases) {
    assert.ok(!(row['角色'] === '普通读者' && row['状态'] === '草稿'))
    assert.ok(!(row['角色'] === '管理员' && row['渠道'] === 'H5' && row['筛选'] === '书名模糊'))
  }

  // 逐对验证所有非冲突两两组合 100% 覆盖
  const names = Object.keys(spec.factors)
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      for (const va of spec.factors[names[i]]) {
        for (const vb of spec.factors[names[j]]) {
          if (names[i] === '角色' && va === '普通读者' && names[j] === '状态' && vb === '草稿') continue
          assert.ok(
            r1.cases.some(c => c[names[i]] === va && c[names[j]] === vb),
            `遗漏两两组合：${names[i]}=${va} & ${names[j]}=${vb}`
          )
        }
      }
    }
  }

  // 验证生成的 Gherkin 例子表可被官方 @cucumber/gherkin 零错误编译
  const syntheticFeature = [
    '# language: zh-CN',
    '功能: 正交查询',
    '  @PW-001',
    '  场景大纲: 组合验证',
    '    当 <角色> 在 <渠道> 查询 <状态> 且使用 <筛选>',
    '    那么 正常返回结果',
    '    ' + r1.rendered.replace(/\n/g, '\n    ')
  ].join('\n') + '\n'
  let seq = 0
  const msgs = generateMessages(syntheticFeature, 'pw.feature', 'text/x.cucumber.gherkin+plain', {
    includePickles: true, includeGherkinDocument: true, newId: () => String(++seq)
  })
  assert.equal(msgs.find(m => m.parseError), undefined)
  assert.equal(msgs.filter(m => m.pickle).length, r1.cases.length)

  // 从 YAML 文件加载规格
  save('inbox/pw/factors.yaml', stringify(spec))
  const loaded = loadPairwiseSpec('inbox/pw/factors.yaml', root)
  assert.equal(generatePairwise(loaded, { format: 'yaml' }).cases.length, r1.cases.length)

  // 非法输入拦截
  rejects(() => generatePairwise({ a: ['1'] }), /维度数量/)
  rejects(() => generatePairwise({ factors: { a: ['1'], b: ['2'] }, exclude: [{ c: '1' }] }), /未知维度/)
})

test('CLI：发行副本实跑 inspect-req、scaffold-plan、lint-plan、impact、pairwise 并验证活动日志无异常', () => {
  const specFile = join(root, 'cli-factors.json')
  save('cli-factors.json', JSON.stringify({ A: ['1', '2'], B: ['x', 'y', 'z'], C: ['on', 'off'] }))
  const out = execFileSync(process.execPath, [join(ROOT, 'scripts/lab.mjs'), 'pairwise', specFile, '--format', 'gherkin', '--json'], { encoding: 'utf8' })
  const parsed = JSON.parse(out)
  assert.equal(parsed.stats.fullCartesian, 12)
  assert.equal(parsed.stats.pairCoverage, 100)
  assert.match(parsed.rendered, /^例子:/)

  // 在系统临时目录中搭建独立发行副本，端到端验证 S3 规划辅助命令链路与 activity 流水记账（绝不污染母版 dist/）
  const staged = mkdtempSync(join(root, 'staged-v17-'))
  for (const name of [...shipped, 'package.json', 'package-lock.json']) {
    const dest = join(staged, name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(ROOT, name), dest)
  }
  linkDeps(staged)
  const wSave = (rel, content) => {
    const f = join(staged, rel)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, content)
  }
  const projCfg = parse(read('templates/project.yaml'))
  projCfg.project = 'cliv17'
  wSave('projects/cliv17/project.yaml', stringify(projCfg))
  wSave('projects/cliv17/requirements/lookup.md', basePrd)
  wSave('projects/cliv17/requirements/lookup.feature', baseFeature)
  wSave('projects/cliv17/tasks/lookup.md', '---\n' + stringify({
    version: '1.0', project: 'cliv17', task_id: 'lookup', baseline: 'edition-1',
    environment: 'test', targets: ['api'], scope: ['holdings'], account: 'reader',
    allowed_actions: ['read'], evidence: 'redacted',
    rules: [
      { id: 'LIB-001', scope: 'holdings', basis: '第5行', expected: '未借出的在架图书应显示为「可借」状态。' },
      { id: 'LIB-002', scope: 'holdings', basis: '第8行', expected: '单次借阅有效期不超过 30 天，逾期仅限管理员审核后撤销。' }
    ]
  }).trimEnd() + '\n---\n# 任务\n\n核对馆藏与时效。\n')

  const cli = (...argv) => JSON.parse(execFileSync(process.execPath, [join(staged, 'scripts/lab.mjs'), ...argv, '--json'], { cwd: staged, encoding: 'utf8' }))
  const insp = cli('inspect-req', 'cliv17', 'lookup')
  assert.equal(insp.sections.length, 3)

  const scaf = cli('scaffold-plan', 'cliv17', 'lookup')
  assert.equal(scaf.status, 'created')

  const lintOk = cli('lint-plan', 'cliv17', 'lookup')
  assert.equal(lintOk.ok, true)

  const pub = cli('plan', 'cliv17', 'lookup')
  assert.equal(pub.cases, 3)

  // 顶部插入 2 行，验证 impact --rebase-lines --accept-shift 端到端命令
  wSave('projects/cliv17/requirements/lookup.md', '顶部注记。\n\n' + basePrd)
  const imp = cli('impact', 'cliv17', 'lookup', '--rebase-lines', '--accept-shift')
  assert.equal(imp.summary.shifted, 2)
  assert.equal(imp.summary.suspect, 0)
  assert.equal(imp.rebased.digestUpdated, true)

  // 验证日志：全部命令入账且 0 条 internal_bug
  const logs = cli('logs')
  assert.equal(logs.internalBugs, 0)
  assert.ok(logs.operations.inspect_req?.ok >= 1)
  assert.ok(logs.operations.scaffold_plan?.ok >= 1)
  assert.ok(logs.operations.lint_plan?.ok >= 1)
  assert.ok(logs.operations.impact?.ok >= 1)
})
