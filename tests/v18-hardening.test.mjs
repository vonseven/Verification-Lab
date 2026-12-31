import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parse, stringify } from 'yaml'
import { ROOT, listPendingProjects } from '../src/config.mjs'
import { classifyError, extractSafeFrame } from '../src/activity.mjs'
import { intake, plan } from '../src/planning.mjs'
import { publish } from '../src/review.mjs'
import { checkpoint, progress } from '../src/handoff.mjs'
import { batch } from '../src/evidence.mjs'
import { evaluateUiHealth } from '../src/probes.mjs'
import { isWithinFence, runChaosSession } from '../src/chaos.mjs'
import { assertApiResponse, runApiSuite } from '../src/api-runner.mjs'
import { inspectReq, lintPlan, scaffoldPlan, generatePairwise, loadPairwiseSpec } from '../src/plan-assist.mjs'
import { startWalkthrough, recordWalkthrough, finishWalkthrough, projectReport } from '../src/walkthrough.mjs'
import { ingestSource, rebuildReportsIndex, diffReports } from '../src/workspace-files.mjs'
import { collect } from '../scripts/insights.mjs'
import { shipped } from '../scripts/template.mjs'
import { init } from '../src/start.mjs'
import { root, read, save, rejects, linkDeps } from './workspace.mjs'

const validPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

function makeStagedBase(prefix = 'v18-') {
  const base = mkdtempSync(join(root, prefix))
  for (const f of [...shipped, 'package-lock.json', 'package.json']) {
    mkdirSync(dirname(join(base, f)), { recursive: true })
    copyFileSync(join(ROOT, f), join(base, f))
  }
  linkDeps(base)
  return base
}

function seedWebLibrary(base) {
  for (const [from, to] of Object.entries({
    'project.yaml': 'project.yaml', 'requirement.md': 'requirements/lookup.md',
    'task.md': 'tasks/lookup.md', 'plan.yaml': 'plans/lookup.yaml'
  })) {
    const dst = join(base, 'projects/library', to)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(join(ROOT, 'templates/web', from), dst)
  }
}

test('V18-A01（O19）：路径围栏段边界拦截兄弟路径，网络护栏严格校验 origin 防前缀伪域绕过', async () => {
  assert.equal(isWithinFence('https://ops.invalid/ops', 'https://ops.invalid', '/ops'), true)
  assert.equal(isWithinFence('https://ops.invalid/ops/tickets?a=1', 'https://ops.invalid', '/ops'), true)
  assert.equal(isWithinFence('https://ops.invalid/ops/tickets', 'https://ops.invalid', '/ops/'), true)
  // 兄弟禁区必须拦截
  assert.equal(isWithinFence('https://ops.invalid/ops-admin/purge', 'https://ops.invalid', '/ops'), false)
  assert.equal(isWithinFence('https://ops.invalid/ops2/home', 'https://ops.invalid', '/ops'), false)

  // 验证 page.route 对同前缀伪域名 https://ops.invalid.evil.com 与字符串属性请求对象的双兼容拦截
  const base = makeStagedBase('v18-a01-')
  let routeFn = null
  const aborted = []
  const mockPage = {
    on: () => {},
    route: async (_pat, fn) => { routeFn = fn },
    url: async () => 'https://ops.invalid/ops/tickets',
    goto: async () => {},
    click: async () => {
      // 模拟同前缀恶意域 GET 与非方法属性 POST 写请求
      await routeFn({ request: () => ({ method: () => 'GET', url: () => 'https://ops.invalid.evil.com/steal' }), abort: async r => aborted.push(r), continue: async () => {} })
      await routeFn({ request: () => ({ method: 'POST', url: 'https://ops.invalid/ops/api/mutate' }), abort: async r => aborted.push(r), continue: async () => {} })
    },
    evaluate: async script => String(script).includes('querySelectorAll(\'button,a,[role="tab"]')
      ? [{ key: '#q', kind: 'button', label: '查询', type: 'button' }]
      : { blankScreen: false, textLen: 80, innerWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, clippedControls: [], activeLoadings: 0 }
  }
  const res = await runChaosSession({
    project: 'library', task: 'lookup', page: mockPage,
    entryUrl: 'https://ops.invalid/ops/tickets',
    allowedPathPrefix: '/ops', personas: ['impatient'], seed: 1, maxSteps: 1, base
  })
  assert.equal(aborted.length, 6) // click_burst 3次 * 2条拦截
  assert.equal(res.blockedWrites, 6)
})

test('V18-A02 / A05 / A06 + 拍板4.①：下划线人格正常存图、异常按名原子去重、跨批稳定ID、telemetry、insights 同步与 diff 精准分流', async () => {
  // 1. probes 原子签名校验：同名合并、异名拆分、组合不混拼
  const h1 = evaluateUiHealth({ blankScreen: false, horizontalOverflowPx: 0, clippedControls: [] }, {
    pageErrors: [{ name: 'AlphaError' }, { name: 'AlphaError' }, { name: 'BetaError' }]
  })
  assert.equal(h1.issues.length, 2)
  assert.deepEqual(h1.issues.map(x => x.signature).sort(), ['pageerror:AlphaError', 'pageerror:BetaError'])
  assert.match(h1.fatal[0], /AlphaError/)

  // 2. 跑两批不同硬伤（批1：messy_input 溢出；批2：empty_torture 空回车崩溃）
  const base = makeStagedBase('v18-chaos-')
  seedWebLibrary(base)
  // 添加一个尚未建计划的任务用于检验 project-report 的 unplannedModules
  init('library', 'pendingmod', base)
  save('dummy', 'ok')

  const makeMock = (mode) => {
    const handlers = {}
    let filled = false
    return {
      on: (ev, fn) => { handlers[ev] = fn },
      url: async () => 'https://ops.invalid/ops/tickets',
      goto: async () => { filled = false },
      fill: async () => { filled = true },
      press: async () => {
        if (mode === 'empty_crash' && handlers.pageerror) {
          handlers.pageerror(Object.assign(new Error('empty'), { name: 'EmptyCrashError' }))
        }
      },
      click: async () => {},
      evaluate: async script => {
        if (String(script).includes('querySelectorAll(\'button,a,[role="tab"]')) {
          return [
            { key: '#del', kind: 'button', label: '删除' },
            { key: '#inp', kind: 'input', label: '关键词' }
          ]
        }
        return {
          blankScreen: false, textLen: 100, innerWidth: 1280,
          scrollWidth: mode === 'overflow' && filled ? 1344 : 1280,
          horizontalOverflowPx: mode === 'overflow' && filled ? 64 : 0,
          clippedControls: [], activeLoadings: 0
        }
      }
    }
  }

  const r1 = await runChaosSession({
    project: 'library', task: 'lookup', page: makeMock('overflow'),
    entryUrl: 'https://ops.invalid/ops/tickets',
    personas: ['messy_input'], seed: 42, maxSteps: 5, maxFatal: 3,
    captureShot: async () => validPng, base
  })
  assert.equal(r1.confirmedBugs, 1)
  assert.equal(r1.shotFailures.length, 0)
  assert.equal(r1.telemetry.actionCount, 5)
  assert.ok(r1.telemetry.skippedDangerousCount >= 5)
  const obs1 = JSON.parse(readFileSync(join(base, r1.output, 'observations.json'), 'utf8'))
  assert.equal(obs1.evidence.length, 1, 'messy_input 下划线人格必须成功落盘 PNG 截图')
  assert.match(obs1.cases[0].id, /^CHAOS-[0-9A-F]{6}$/)

  const r2 = await runChaosSession({
    project: 'library', task: 'lookup', page: makeMock('empty_crash'),
    entryUrl: 'https://ops.invalid/ops/tickets',
    personas: ['empty_torture'], seed: 43, maxSteps: 5, maxFatal: 3,
    captureShot: async () => validPng, base
  })
  assert.equal(r2.confirmedBugs, 1)
  const obs2 = JSON.parse(readFileSync(join(base, r2.output, 'observations.json'), 'utf8'))
  assert.equal(obs2.evidence.length, 1, 'empty_torture 下划线人格必须成功落盘 PNG 截图')
  assert.notEqual(obs1.cases[0].id, obs2.cases[0].id, '不同故障跨批必须拥有不同稳定 ID')

  // 验证 insights 准确计入 confirmed 与 reproduced（不再归零）
  const ins = collect([base])
  assert.equal(ins.totals.confirmed, 2)
  assert.equal(ins.totals.reproduced, 2)
  assert.equal(ins.totals.attempted, 2)

  // 生成两份单轮报告并执行 diff-reports：不同故障必须分流为 fixed=1, added=1, persistent=0
  const out1 = execFileSync(process.execPath, ['scripts/report.mjs', '--single', r1.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const out2 = execFileSync(process.execPath, ['scripts/report.mjs', '--single', r2.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const hist1 = out1.match(/reports\s+(\S+)/)[1]
  const hist2 = out2.match(/reports\s+(\S+)/)[1]
  const diff = diffReports(hist1, hist2, { outPath: 'reports/library/diff-chaos.md', base })
  assert.equal(diff.summary.persistent, 0)
  assert.equal(diff.summary.fixed, 1)
  assert.equal(diff.summary.added, 1)

  // 重建索引：应收录 diff-chaos.md 且二次重建幂等返回 changed: false
  const idx1 = rebuildReportsIndex(base)
  assert.equal(idx1.diffs, 1)
  assert.equal(idx1.changed, true)
  const idxMd = readFileSync(join(base, 'reports/INDEX.md'), 'utf8')
  assert.match(idxMd, /diff-chaos\.md/)
  const idx2 = rebuildReportsIndex(base)
  assert.equal(idx2.changed, false)

  // project-report 应独立列出 chaosSummary 与 unplannedModules
  const proj = projectReport('library', base)
  assert.equal(proj.chaosModules, 1)
  assert.equal(proj.unplannedModules, 1)
  const projMd = readFileSync(join(base, proj.output, '项目总报告.md'), 'utf8')
  assert.match(projMd, /受控暴力探索独立摘要/)
  assert.match(projMd, /pendingmod/)
})

test('V18-A03 & V18-B07：Pairwise 全死锁拒收、YAML 别名清晰报错、inspect-req 与 lint-plan 词表精准化', () => {
  // 全死锁必须抛出 InputError，绝不静默返回 100% 覆盖
  rejects(() => generatePairwise({
    factors: { a: ['1', '2'], b: ['x', 'y'], c: ['m', 'n'] },
    exclude: [
      { a: '1', b: 'x' }, { a: '1', b: 'y' },
      { a: '2', b: 'x' }, { a: '2', b: 'y' }
    ]
  }), /无任何合法组合可达/)

  // YAML 别名抛出清晰 InputError
  save('inbox/pw/alias.yaml', 'a: &ref [1, 2]\nb: *ref\n')
  rejects(() => loadPairwiseSpec('inbox/pw/alias.yaml', root), /锚点别名/)

  // inspect-req 识别中文“待某某后续明确”；lint-plan 不把免责套话里的“失败”误放行
  const prd = '# 账务需求\n\n## 1. 规则\n正常查询返回列表数据。\n异常账期细则待清算委员会后续明确。\n'
  const projCfg = parse(read('templates/project.yaml'))
  projCfg.project = 'v18词表'.replace('词表', 'lex')
  save('projects/v18lex/project.yaml', stringify(projCfg))
  save('projects/v18lex/requirements/lookup.md', prd)
  save('projects/v18lex/tasks/lookup.md', '---\n' + stringify({
    version: '1.0', project: 'v18lex', task_id: 'lookup', baseline: 'edition-1',
    environment: 'test', targets: ['api'], scope: ['holdings'], account: 'reader',
    allowed_actions: ['read'], evidence: 'raw', // 同步验证 task.schema.json 支持 evidence: raw
    rules: [{ id: 'R-01', scope: 'holdings', basis: '第4行', expected: '正常返回列表数据。' }]
  }).trimEnd() + '\n---\n# 账务任务\n\n测试词表。\n')

  const insp = inspectReq('v18lex', 'lookup', root)
  assert.ok(insp.ambiguities.some(a => a.line === 5 && a.kind === 'tbd'))

  const { summary } = intake('v18lex', 'lookup', root)
  save('projects/v18lex/plans/lookup.yaml', stringify({
    version: '1.0', project: 'v18lex', task_id: 'lookup', baseline: 'edition-1',
    source_digest: summary.source_digest, task_digest: summary.task_digest,
    title: '词表测试', objective: '检验套话排除',
    method: ['对照核验'], prerequisites: ['测试账号'], data: ['样本'], exclusions: ['写入'], questions: [],
    trace: [{ rule: 'R-01', lines: [4] }],
    cases: [{
      id: 'T-01', rule: 'R-01', title: '常规列表查询', page: '账务页', priority: 'P1', origin: '需求', readiness: '可排期',
      setup: '测试身份', steps: ['打开页面查询（本注记不作为通过或失败判据）'], expected: '返回正常列表数据条目', evidence: '截图'
    }]
  }))
  const lint = lintPlan('v18lex', 'lookup', root)
  assert.equal(lint.ok, true)
  assert.ok(lint.warnings.some(w => w.code === 'missing_negative_or_boundary'), '免责套话里的“失败”不应误放行纯正向规则')
})

test('V18-A07：scaffold-plan --merge 检出未对齐旧 trace.lines 并保留旧 plan-snapshots 快照', () => {
  const base = makeStagedBase('v18-merge-')
  seedWebLibrary(base)
  publish('library', 'lookup', base)
  const snapPath = join(base, '.local/projects/library/plan-snapshots/lookup.json')
  const oldSnapRaw = readFileSync(snapPath, 'utf8')

  // 顶部插入 2 行导致旧行号全部偏移，同时更新 tasks/lookup.md 的 basis 为新行号但 plans 仍保留旧行号
  const oldReq = readFileSync(join(base, 'projects/library/requirements/lookup.md'), 'utf8')
  writeFileSync(join(base, 'projects/library/requirements/lookup.md'), '新增前言一行。\n\n' + oldReq)
  const oldTask = readFileSync(join(base, 'projects/library/tasks/lookup.md'), 'utf8')
  writeFileSync(join(base, 'projects/library/tasks/lookup.md'), oldTask.replace(/第\s*3\s*行/, '第5行'))

  const merged = scaffoldPlan('library', 'lookup', { merge: true, root: base })
  assert.ok(merged.unalignedTraces.length >= 1)
  assert.equal(readFileSync(snapPath, 'utf8'), oldSnapRaw, '存在未对齐行号时不得覆写旧 plan-snapshots 基线')
})

test('V18-A04 / B01 / B02 + 拍板1.A & 4.②：API 对象键序无关、静态路径零残批、安全红线不污状态、envBlocked 入总表与精准日志', async () => {
  // 1. jsonEquals 键序无关，但严格区分类型
  const eqOk = assertApiResponse({ status: 200, ms: 10, contentType: 'application/json', jsonOk: true, json: { item: { b: 2, a: 1 }, amount: 500 } }, {
    jsonEquals: { item: { a: 1, b: 2 }, amount: 500 }
  })
  assert.equal(eqOk.ok, true)
  const eqTypeFail = assertApiResponse({ status: 200, ms: 10, contentType: 'application/json', jsonOk: true, json: { amount: '500' } }, {
    jsonEquals: { amount: 500 }
  })
  assert.equal(eqTypeFail.ok, false)

  // 2. extractSafeFrame 跳过 config.mjs 包装帧 & classifyError 消除 unknown
  const fakeErr = new Error('接口 GET a 返回重定向 302，已按安全策略阻断跨跳')
  Object.setPrototypeOf(fakeErr, (await import('../src/config.mjs')).InputError.prototype)
  fakeErr.stack = 'Error: redirect\n    at requireInput (file:///D:/repo/src/config.mjs:10:15)\n    at runApiSuite (file:///D:/repo/src/api-runner.mjs:180:9)'
  assert.equal(extractSafeFrame(fakeErr), 'src/api-runner.mjs:180')
  assert.equal(classifyError(fakeErr), 'policy_guard')

  // 3. 完整 API 套件测试：非法路径零残批、isWrite 显式拦截不污 state.json、全宕机 envBlocked 进报告/INDEX/diff
  const base = makeStagedBase('v18-api-')
  const proj = parse(read('templates/project.yaml'))
  proj.scopes.holdings.reads.push({ method: 'POST', path: 'reset' })
  mkdirSync(join(base, 'projects/library/requirements'), { recursive: true })
  mkdirSync(join(base, 'projects/library/tasks'), { recursive: true })
  mkdirSync(join(base, 'projects/library/plans'), { recursive: true })
  mkdirSync(join(base, '.local/projects/library'), { recursive: true })
  writeFileSync(join(base, 'projects/library/project.yaml'), stringify(proj))
  writeFileSync(join(base, 'projects/library/requirements/lookup.md'), '# 查询\n\n本馆读者可查看状态。\n')
  writeFileSync(join(base, 'projects/library/tasks/lookup.md'), read('templates/task.md'))
  const { summary } = intake('library', 'lookup', base)
  writeFileSync(join(base, 'projects/library/plans/lookup.yaml'), stringify({
    version: '1.0', project: 'library', task_id: 'lookup', baseline: 'edition-1',
    source_digest: summary.source_digest, task_digest: summary.task_digest,
    title: 'API 测试', objective: '检验护栏与宕机阻塞',
    method: ['接口验证'], prerequisites: ['测试环境'], data: ['样例'], exclusions: ['生产'], questions: [],
    trace: [{ rule: 'LIB-001', lines: [3] }],
    cases: [{ id: 'T-1', rule: 'LIB-001', title: '查询状态', priority: 'P1', origin: '需求', readiness: '可排期', setup: '环境', steps: ['请求接口'], expected: '返回200', evidence: '响应' }]
  }))
  writeFileSync(join(base, '.local/projects/library/test.yaml'), stringify({
    version: '1.0', project: 'library', environment: 'test', baseline: 'edition-1', build: 'b1',
    accounts: ['reader'], scope: ['holdings'], targets: { api: { api_base: 'http://127.0.0.1:19999/api/' } }
  }))
  const pub = publish('library', 'lookup', base)
  assert.ok(pub.design_digest && pub.design_digest.length === 64, 'publish 必须直接返回 64 位 design_digest')
  checkpoint('library', 'lookup', base, 'reviewed', pub.design_digest)
  assert.equal(progress('library', 'lookup', base).stage, 'verify')

  // 3a. 静态路径穿越在建批前直接拦截 -> runs/ 不新增任何 trial 目录
  const trialsBefore = readdirSync(join(base, 'runs')).filter(n => n.startsWith('trial-')).length
  await assert.rejects(() => runApiSuite('library', 'lookup', { cases: [{ id: 'T-1', method: 'GET', path: '../secret' }] }, { base }), /安全路径/)
  const trialsAfterBadPath = readdirSync(join(base, 'runs')).filter(n => n.startsWith('trial-')).length
  assert.equal(trialsAfterBadPath, trialsBefore, '静态路径错误不得生成空 trial 残批')

  // 3b. 无体 POST 显式标记 isWrite: true 时必须触发写拦截，留审计批但绝不把正常已审任务 state 改成 interrupted
  await assert.rejects(() => runApiSuite('library', 'lookup', { cases: [{ id: 'T-1', method: 'POST', path: 'reset', isWrite: true }] }, { base }), /write_authorized/)
  assert.equal(progress('library', 'lookup', base).stage, 'verify', '安全前置拦截审计批不得把任务状态覆盖为 interrupted')

  // 3c. 服务全宕机（网络异常） -> envBlocked 准确透传到 report、INDEX.md 与 diff-reports
  const downRun = await runApiSuite('library', 'lookup', { cases: [{ id: 'T-1', method: 'GET', path: 'holdings', query: { page: '1' } }] }, {
    build: 'b-down', fetchImpl: async () => { throw new Error('ECONNREFUSED') }, base
  })
  assert.equal(downRun.blocked, 1)
  const upRun = await runApiSuite('library', 'lookup', { cases: [{ id: 'T-1', method: 'GET', path: 'holdings', query: { page: '1' }, expect: { status: 200 } }] }, {
    build: 'b-up', fetchImpl: async () => ({ status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' }), base
  })
  const repDown = execFileSync(process.execPath, ['scripts/report.mjs', '--single', downRun.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const repUp = execFileSync(process.execPath, ['scripts/report.mjs', '--single', upRun.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const dirDown = repDown.match(/reports\s+(\S+)/)[1]
  const dirUp = repUp.match(/reports\s+(\S+)/)[1]

  const indexMd = readFileSync(join(base, 'reports/INDEX.md'), 'utf8')
  assert.match(indexMd, /环境阻塞 1/)
  const dRep = diffReports(dirDown, dirUp, { base })
  assert.equal(dRep.summary.envBlockedDelta, -1)
  assert.match(dRep.markdown, /环境阻塞（非业务） \| 1 \| 0 \| -1/)
  // status 附带 single_report 字段
  assert.ok(progress('library', 'lookup', base).single_report)
})

test('内部去脱敏简化 + 拍板2.A/3.A + V18-B03/B06：免 mask 直截、免 masked 导入、Web Bug 强校验图、待评审暂停与撞号诊断', async () => {
  const base = makeStagedBase('v18-ux-')
  seedWebLibrary(base)
  const pub = publish('library', 'lookup', base)

  // 1. 拍板 3.A：未评审时允许 paused / resume，且 reviewed 严格保持 false/null
  const paused = checkpoint('library', 'lookup', base, 'paused', pub.design_digest)
  assert.equal(paused.stage, 'paused')
  assert.equal(paused.reviewed, false)
  const resumed = checkpoint('library', 'lookup', base, 'resume', pub.design_digest)
  assert.equal(resumed.stage, 'pending_review')
  assert.equal(resumed.reviewed, false)

  // 2. 内部去脱敏简化：batch.capture 不传 mask 直接保存原始 PNG；walkthrough 导入免 masked=true
  const design = plan('library', 'lookup', base)
  const b = batch(design, 'raw-cap', base)
  const rawShotPath = await b.capture({ cdp: async () => ({ data: validPng.toString('base64') }) }, 'raw_capture_01')
  assert.equal(rawShotPath, 'evidence/raw_capture_01.png')
  b.finish('complete')

  const wt = startWalkthrough('library', 'lookup', 'wt-v18', { base })
  const shotSrc = join(base, 'plain.png')
  writeFileSync(shotSrc, validPng)
  // 拍板 2.A：Web 确认 Bug 无图且无 noScreenshotReason 必须拦截
  rejects(() => recordWalkthrough(wt.run, {
    id: 'L-01', ok: false, actual: '列表空白',
    detail: { verdict: 'bug', reason: '页面空白', repro: { steps: ['打开查询页'] } }
  }, base), /必须至少附 1 张 PNG 截图/)
  // 提供 noScreenshotReason 可放行
  recordWalkthrough(wt.run, {
    id: 'L-01', ok: false, actual: '列表空白',
    detail: { verdict: 'bug', reason: '页面空白', noScreenshotReason: '页面瞬时崩溃未截到图', repro: { steps: ['打开查询页'] } }
  }, base)
  // 导入普通 PNG 无需显式传 masked=true，且支持下划线标签
  const rec2 = recordWalkthrough(wt.run, {
    id: 'L-02', ok: false, actual: '条码缺失',
    shots: [{ label: 'bug_raw_02', sourcePath: shotSrc }],
    detail: { verdict: 'bug', reason: '条码缺失', repro: { steps: ['点击查询'] } }
  }, base)
  assert.deepEqual(rec2.shots, ['evidence/bug_raw_02.png'])
  finishWalkthrough(wt.run, 'complete', undefined, base)

  // 3. V18-B06：init 新入口可由 listPendingProjects 识别
  init('freshproj', 't1', base)
  assert.deepEqual(listPendingProjects(base), ['freshproj'])

  // 4. V18-B03：多 Feature 非标标签撞号报清两文件与原标签，ingest 返回 intake_warning
  init('featdup', 'lookup', base)
  writeFileSync(join(base, 'projects/featdup/requirements/lookup.md'), '# 采购\n\n需求正文。\n')
  const f1 = '# language: zh-CN\n功能: A\n  @PROC-Q01\n  场景大纲: S1\n    当 X<v>\n    那么 Y\n    例子:\n      | v |\n      | 1 |\n'
  const f2 = '# language: zh-CN\n功能: B\n  @PROC-A01\n  场景大纲: S2\n    当 X<v>\n    那么 Y\n    例子:\n      | v |\n      | 2 |\n'
  mkdirSync(join(base, 'inbox/featdup'), { recursive: true })
  writeFileSync(join(base, 'inbox/featdup/a.feature'), f1)
  writeFileSync(join(base, 'inbox/featdup/b.feature'), f2)
  ingestSource('featdup', 'lookup', 'inbox/featdup/a.feature', { base })
  const ing2 = ingestSource('featdup', 'lookup', 'inbox/featdup/b.feature', { base })
  assert.ok(ing2.intake_warning, '第二份撞号 Feature 入库必须返回 intake_warning')
  assert.match(ing2.intake_warning, /PROC-A01/)
  assert.match(ing2.intake_warning, /lookup\.feature/)
  rejects(() => intake('featdup', 'lookup', base), /b\.feature.*lookup\.feature.*PROC-A01/)
})
