import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ROOT } from '../src/config.mjs'
import { intake } from '../src/planning.mjs'
import { startWalkthrough, recordWalkthrough, finishWalkthrough, projectReport } from '../src/walkthrough.mjs'
import { ingestSource, rebuildReportsIndex, diffReports } from '../src/workspace-files.mjs'
import { activity, classifyError, extractSafeFrame, logFrameworkError, parseEvents, readLogs } from '../src/activity.mjs'
import { collect, publishInsights } from '../scripts/insights.mjs'
import { shipped } from '../scripts/template.mjs'
import { root, linkDeps } from './workspace.mjs'

const validPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

function makeCopyBase(prefix = 'v14-') {
  const base = mkdtempSync(join(root, prefix))
  for (const f of [...shipped, 'package-lock.json', 'package.json']) {
    mkdirSync(dirname(join(base, f)), { recursive: true })
    copyFileSync(join(ROOT, f), join(base, f))
  }
  linkDeps(base)
  return base
}

function seedLibrary(base) {
  for (const [from, to] of Object.entries({
    'project.yaml': 'project.yaml',
    'requirement.md': 'requirements/lookup.md',
    'task.md': 'tasks/lookup.md',
    'plan.yaml': 'plans/lookup.yaml'
  })) {
    const dst = join(base, 'projects/library', to)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(join(ROOT, 'templates/web', from), dst)
  }
}

test('模块 A：lab ingest 首次入库、重复无冗余备份、修改自动留档 _history 与 changelog，且不干扰 intake', () => {
  const base = mkdtempSync(join(root, 'ingest-'))
  mkdirSync(join(base, 'inbox/alpha'), { recursive: true })
  writeFileSync(join(base, 'inbox/alpha/v1.md'), '# 检索需求\n\n第1版规则：仅返回本馆有效书目。\n')

  const r1 = ingestSource('alpha', 'lookup', 'inbox/alpha/v1.md', { note: '初始脱敏需求', base })
  assert.equal(r1.status, 'created')
  assert.equal(r1.backup, null)
  assert.ok(r1.source_digest)
  assert.ok(existsSync(join(base, r1.changelog)))

  // 重复录入完全相同正文不生成冗余备份
  const rSame = ingestSource('alpha', 'lookup', 'inbox/alpha/v1.md', { note: '重复执行', base })
  assert.equal(rSame.status, 'unchanged')

  // 中途修改需求再次录入：旧版快照落盘 _history，changelog 追加，intake 正常读取新版且不受 _history 影响
  writeFileSync(join(base, 'inbox/alpha/v2.md'), '# 检索需求\n\n第1版规则：仅返回本馆有效书目。\n第2版新增：空查询提示未找到。\n')
  const r2 = ingestSource('alpha', 'lookup', 'inbox/alpha/v2.md', { note: '新增空查询规则', base })
  assert.equal(r2.status, 'updated')
  assert.ok(r2.backup && r2.backup.includes('requirements/_history/lookup/'))
  assert.ok(existsSync(join(base, r2.backup)))
  assert.notEqual(r2.source_digest, r1.source_digest)
  assert.match(readFileSync(join(base, r2.backup), 'utf8'), /仅返回本馆有效书目/)
  assert.doesNotMatch(readFileSync(join(base, r2.backup), 'utf8'), /第2版新增/)
  assert.match(readFileSync(join(base, r2.changelog), 'utf8'), /新增空查询规则/)
  assert.equal(intake('alpha', 'lookup', base).summary.source_digest, r2.source_digest)
})

test('模块 A 多 Feature：ingest 连续录入两份 .feature 原件，自动聚合且保留变更台账', () => {
  const base = mkdtempSync(join(root, 'ingest-feat-'))
  mkdirSync(join(base, 'inbox/beta'), { recursive: true })
  writeFileSync(join(base, 'inbox/beta/req.md'), '# 业务\n\n规则一与规则二。\n')
  writeFileSync(join(base, 'inbox/beta/01-basic.feature'), '# language: zh-CN\n功能: 基础\n  @B-01\n  场景大纲: 查\n    当 查<X>\n    那么 显<X>\n    例子:\n      | X |\n      | A |\n')
  writeFileSync(join(base, 'inbox/beta/02-empty.feature'), '# language: zh-CN\n功能: 空态\n  @B-02\n  场景大纲: 空\n    当 查<Z>\n    那么 空\n    例子:\n      | Z |\n      | Z1 |\n')

  ingestSource('beta', 'search', 'inbox/beta/req.md', { note: '正文', base })
  const f1 = ingestSource('beta', 'search', 'inbox/beta/01-basic.feature', { note: '首份feature', base })
  const f2 = ingestSource('beta', 'search', 'inbox/beta/02-empty.feature', { note: '第二份feature', base })
  assert.equal(f1.target, 'projects/beta/requirements/search.feature')
  assert.equal(f2.target, 'projects/beta/requirements/search/02-empty.feature')
  const sum = intake('beta', 'search', base).summary
  assert.equal(sum.examples.length, 2)
  assert.deepEqual(sum.feature_files, ['search.feature', '02-empty.feature'])
})

test('模块 B：report 自动镜像按日自包含交付区、规范命名截图、脱离 runs/ 独立打开零裂图并更新 INDEX.md', () => {
  const base = makeCopyBase('rep-self-')
  seedLibrary(base)
  const started = startWalkthrough('library', 'lookup', '2026.12-rc1', { base })
  const shot1 = join(base, '.local/projects/library/scratch-shots/raw-1.png')
  mkdirSync(dirname(shot1), { recursive: true })
  writeFileSync(shot1, validPng)

  recordWalkthrough(started.run, { id: 'L-01', ok: true, actual: '仅返回本馆两册' }, base)
  recordWalkthrough(started.run, {
    id: 'L-02', ok: false, actual: '两册合并为一行',
    shots: [{ label: 'merge-bug', sourcePath: shot1, masked: true }],
    detail: {
      page: '馆藏检索 → 结果列表', verdict: 'bug', kind: '展示错误',
      expectedPlain: 'A1 和 A2 分两行展示', actualPlain: 'A1 和 A2 合并成一行',
      reason: '按书号去重覆盖了多册记录。',
      repro: { preconditions: '本馆测试账号登录', steps: ['查书号 A', '看结果列表'] }
    }
  }, base)
  finishWalkthrough(started.run, 'complete', undefined, base)

  const out = execFileSync(process.execPath, ['scripts/report.mjs', '--single', started.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const match = /reports\s+(reports\/library\/history\/\d{4}-\d{2}-\d{2}\/\S+)\s+latest\s+(reports\/library\/latest\/lookup)/.exec(out)
  assert.ok(match, '应输出 reports 历史与 latest 路径：' + out)
  const histRel = match[1], latestRel = match[2]
  assert.ok(existsSync(join(base, histRel, 'meta.json')))
  assert.ok(existsSync(join(base, latestRel, '报告.html')))
  assert.ok(existsSync(join(base, 'reports/INDEX.md')))

  // 便携性验证：把 latest/lookup 单独拷到完全脱离 runs/ 的孤立目录，验证零 ../trial- 断链且所有 ./assets/*.png 均为合法 PNG
  const detached = mkdtempSync(join(root, 'detached-'))
  for (const name of readdirSync(join(base, latestRel), { withFileTypes: true })) {
    if (name.isFile()) copyFileSync(join(base, latestRel, name.name), join(detached, name.name))
    else if (name.isDirectory()) {
      mkdirSync(join(detached, name.name), { recursive: true })
      for (const f of readdirSync(join(base, latestRel, name.name))) {
        copyFileSync(join(base, latestRel, name.name, f), join(detached, name.name, f))
      }
    }
  }
  const html = readFileSync(join(detached, '报告.html'), 'utf8')
  const defects = readFileSync(join(detached, '缺陷清单.md'), 'utf8')
  const reportMd = readFileSync(join(detached, '测试报告.md'), 'utf8')
  assert.doesNotMatch(html, /\.\.\/trial-/)
  assert.doesNotMatch(defects, /\.\.\/trial-/)
  assert.match(reportMd, /\.\/plan\.json/)
  assert.ok(existsSync(join(detached, 'plan.json')))
  const assetRefs = [...html.matchAll(/\.\/assets\/([A-Za-z0-9_.-]+\.png)/g)].map(m => m[1])
  assert.ok(assetRefs.length >= 1, 'HTML 应引用自包含 ./assets/*.png')
  assert.match(assetRefs[0], /^L-02-01-merge-bug\.png$/)
  for (const fn of assetRefs) {
    const bytes = readFileSync(join(detached, 'assets', fn))
    assert.equal(bytes.readUInt32BE(), 0x89504e47)
  }

  // 同时验证 projectReport 镜像与 lab index 重建
  const proj = projectReport('library', base)
  assert.ok(proj.reports && existsSync(join(base, proj.reports.latest, '项目总报告.html')))
  rmSync(join(base, 'reports/INDEX.md'))
  const rebuilt = rebuildReportsIndex(base)
  assert.equal(rebuilt.total, 2)
  const idxText = readFileSync(join(base, 'reports/INDEX.md'), 'utf8')
  assert.match(idxText, /最新报告直达/)
  assert.match(idxText, /按日历史时间线/)
  assert.match(idxText, /项目总报告/)
})

test('模块 C：diffReports 精准识别昨日已关闭 Bug、今日新增问题、持续未解决与通过数变化', () => {
  const base = makeCopyBase('diff-')
  seedLibrary(base)

  // 昨日走查：L-01 通过，L-02 已确认 Bug，L-03 差异待确认
  const r1 = startWalkthrough('library', 'lookup', '2026.12.29', { base })
  recordWalkthrough(r1.run, { id: 'L-01', ok: true, actual: '符合' }, base)
  recordWalkthrough(r1.run, {
    id: 'L-02', ok: false, actual: '合并展示',
    detail: { verdict: 'bug', kind: '展示', page: '列表页', reason: '未逐册展示', noScreenshotReason: '单测合成场景无浏览器截图', repro: { steps: ['查 A'] } }
  }, base)
  recordWalkthrough(r1.run, {
    id: 'L-03', ok: false, actual: '文案为在馆',
    detail: { verdict: 'diff_to_confirm', kind: '文案', page: '列表页', reason: '待产品确认文案' }
  }, base)
  finishWalkthrough(r1.run, 'complete', undefined, base)
  const out1 = execFileSync(process.execPath, ['scripts/report.mjs', '--single', r1.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const dir1 = /reports\s+(reports\/\S+)/.exec(out1)[1]

  // 今日走查：L-01 通过，L-02 已修复通过！L-03 升级为已确认 Bug，新增 L-04 差异待确认
  const r2 = startWalkthrough('library', 'lookup', '2026.12.30', { base })
  recordWalkthrough(r2.run, { id: 'L-01', ok: true, actual: '符合' }, base)
  recordWalkthrough(r2.run, { id: 'L-02', ok: true, actual: '已拆分为两行' }, base)
  recordWalkthrough(r2.run, {
    id: 'L-03', ok: false, actual: '文案仍错误',
    detail: { verdict: 'bug', kind: '文案', page: '列表页', reason: '产品已确认须为可借', noScreenshotReason: '单测合成场景无浏览器截图', repro: { steps: ['查 A 看状态'] } }
  }, base)
  recordWalkthrough(r2.run, {
    id: 'L-04', ok: false, actual: '旧列表未清空',
    detail: { verdict: 'diff_to_confirm', kind: '状态残留', page: '列表页', reason: '空结果未清旧行' }
  }, base)
  finishWalkthrough(r2.run, 'complete', undefined, base)
  const out2 = execFileSync(process.execPath, ['scripts/report.mjs', '--single', r2.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const dir2 = /reports\s+(reports\/\S+)/.exec(out2)[1]

  const diff = diffReports(dir1, dir2, { outPath: 'reports/library/diff-latest.md', base })
  assert.deepEqual(diff.summary, { fixed: 1, added: 1, persistent: 1, bugsDelta: 0, passDelta: 1, envBlockedDelta: 0, perfDegraded: 0 })
  assert.equal(diff.fixed[0].case, 'L-02')
  assert.equal(diff.added[0].case, 'L-04')
  assert.equal(diff.persistent[0].case, 'L-03')
  assert.equal(diff.persistent[0].changed, true)
  assert.ok(existsSync(join(base, 'reports/library/diff-latest.md')))
  assert.match(diff.markdown, /差异待确认 → 已确认 Bug/)
})

test('模块 D：平时 .local/logs/ 不创建；全命令入账含 framework/errorKind；故障日志严格脱敏不泄业务与路径', () => {
  const base = makeCopyBase('logs-')
  const cli = (...args) => execFileSync(process.execPath, ['scripts/lab.mjs', ...args], { cwd: base, encoding: 'utf8', stdio: 'pipe' })

  // 正常成功命令：记入 runs/activity/，但 .local/logs/ 不创建（0 额外文件）
  cli('init', 'alpha', 'lookup', '--json')
  cli('index', '--json')
  assert.equal(existsSync(join(base, '.local/logs')), false)

  // 触发校验失败（空需求执行 intake）：写入 runs/activity/ 带 errorKind，同时按需创建脱敏 .local/logs/
  assert.throws(() => cli('intake', 'alpha', 'lookup', '--json'))
  assert.equal(existsSync(join(base, '.local/logs')), true)

  // 模拟非预期框架内部异常（带金丝雀与盘符路径）
  const fakeBug = new TypeError('Cannot read PRIVATE_CANARY in D:\\secret\\alpha\\file.md')
  fakeBug.stack = 'TypeError: PRIVATE_CANARY\n    at boom (file:///D:/secret/Verification%20Lab/src/results.mjs:92:15)\n    at main (file:///D:/secret/scripts/lab.mjs:40:3)'
  assert.equal(classifyError(fakeBug), 'internal_bug')
  assert.equal(extractSafeFrame(fakeBug), 'src/results.mjs:92')
  const logged = logFrameworkError('report', fakeBug, base)
  assert.equal(logged.errorKind, 'internal_bug')
  assert.equal(logged.frame, 'src/results.mjs:92')

  // 校验日志原件绝不含敏感串或本机盘符
  const logFiles = readdirSync(join(base, '.local/logs')).map(f => readFileSync(join(base, '.local/logs', f), 'utf8')).join('\n')
  assert.doesNotMatch(logFiles, /PRIVATE_CANARY|D:\\|secret|alpha/)

  // CLI lab logs 读取正常且统计 internalBugs === 1
  const logOut = JSON.parse(cli('logs', '--json'))
  assert.equal(logOut.framework, '1.8.0')
  assert.equal(logOut.internalBugs, 1)
  assert.ok(logOut.operations.init.ok >= 1)
  assert.ok(logOut.operations.index.ok >= 1)
  assert.ok(logOut.operations.intake.rejected >= 1)
})

test('模块 D 兼容性与 insights 联动：兼容旧版无 framework/errorKind 流水并在复盘报告置顶 internal_bug 告警', () => {
  const base = mkdtempSync(join(root, 'ins-v14-'))
  const actDir = join(base, 'runs/activity')
  mkdirSync(actDir, { recursive: true })
  const legacyLine = JSON.stringify({
    type: 'phase', operation: 'plan', outcome: 'ok', ms: 12,
    id: '11111111-1111-4111-8111-111111111111', project: '0123456789abcdef', task: 'fedcba9876543210',
    v: 1, at: '2026-12-01T00:00:00.000Z'
  })
  writeFileSync(join(actDir, '2026-12.jsonl'), legacyLine + '\n')
  activity('alpha', 'lookup', { type: 'phase', operation: 'report', outcome: 'rejected', errorKind: 'internal_bug', ms: 18 }, base)

  const parsed = parseEvents(readFileSync(join(actDir, '2026-12.jsonl'), 'utf8'), true)
  assert.equal(parsed.damaged, false)
  assert.equal(parsed.rows.length, 2)

  const summary = collect([base])
  assert.equal(summary.internalBugs, 1)
  assert.equal(summary.errorKinds.internal_bug, 1)
  publishInsights(summary, base)
  assert.match(readFileSync(join(base, 'insights/项目运行分析.md'), 'utf8'), /框架健康度/)
  assert.match(readFileSync(join(base, 'insights/母版优化建议.md'), 'utf8'), /框架内部异常/)
})
