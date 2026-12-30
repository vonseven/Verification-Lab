import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parse, stringify } from 'yaml'
import { ROOT } from '../src/config.mjs'
import { intake } from '../src/planning.mjs'
import { publish } from '../src/review.mjs'
import { runApiSuite, assertApiResponse } from '../src/api-runner.mjs'
import {
  BOUNDARY_PACKS, UI_INTERACTION_CHECKLIST, getBoundaryPack,
  collectPagePerf, evaluatePerfMetrics, evaluateUiHealth, inspectUiHealth, attachErrorSentinel
} from '../src/probes.mjs'
import { startWalkthrough, recordWalkthrough, finishWalkthrough } from '../src/walkthrough.mjs'
import { diffReports } from '../src/workspace-files.mjs'
import { shipped } from '../scripts/template.mjs'
import { root, read, linkDeps } from './workspace.mjs'

function makeCopyBase(prefix = 'v15-') {
  const base = mkdtempSync(join(root, prefix))
  for (const f of [...shipped, 'package-lock.json', 'package.json']) {
    mkdirSync(dirname(join(base, f)), { recursive: true })
    copyFileSync(join(ROOT, f), join(base, f))
  }
  linkDeps(base)
  return base
}

function seedApiProject(base, { writeAuthorized = false } = {}) {
  const proj = parse(read('templates/project.yaml'))
  proj.perf_budget = { api_ms: 500, load_ms: 2000 }
  mkdirSync(join(base, 'projects/library/requirements'), { recursive: true })
  mkdirSync(join(base, 'projects/library/tasks'), { recursive: true })
  mkdirSync(join(base, 'projects/library/plans'), { recursive: true })
  mkdirSync(join(base, '.local/projects/library'), { recursive: true })
  writeFileSync(join(base, 'projects/library/project.yaml'), stringify(proj))
  writeFileSync(join(base, 'projects/library/requirements/lookup.md'), '# 馆藏接口\n\n第3行：本馆读者查询馆藏只返回本馆条目。\n')
  writeFileSync(join(base, 'projects/library/tasks/lookup.md'), read('templates/task.md'))
  const env = parse(read('templates/test.example.yaml'))
  if (writeAuthorized) env.write_authorized = true
  writeFileSync(join(base, '.local/projects/library/test.yaml'), stringify(env))
  const sum = intake('library', 'lookup', base).summary
  const design = {
    version: '1.0', project: 'library', task_id: 'lookup', baseline: 'edition-1',
    source_digest: sum.source_digest, task_digest: sum.task_digest,
    title: '馆藏独立接口验收', objective: '验证独立 API 契约、权限隔离与边界响应',
    method: ['通过只读白名单接口校验返回结构与状态码'], prerequisites: ['测试环境接口已就绪'],
    data: ['样本书目 A'], exclusions: ['不执行生产写入'], questions: [],
    trace: [{ rule: 'LIB-001', lines: [3] }],
    cases: [
      { id: 'API-01', rule: 'LIB-001', category: 'api_contract', page: 'API · GET holdings', title: '正常查询返回本馆可借书目', priority: 'P0', origin: '需求', readiness: '可排期', setup: '测试读者身份', steps: ['请求 GET holdings?page=1'], expected: '返回 200 且只包含本馆条目', evidence: '响应结构与耗时' },
      { id: 'API-02', rule: 'LIB-001', category: 'boundary', page: 'API · GET holdings', title: '跨馆数据隔离与越界拦截验证', priority: 'P0', origin: '推导', readiness: '可排期', setup: '测试读者身份', steps: ['请求 GET holdings?page=2'], expected: '返回结果中严禁出现他馆条码 OTHER-B1', evidence: '隔离断言结果' }
    ]
  }
  writeFileSync(join(base, 'projects/library/plans/lookup.yaml'), stringify(design))
  return design
}

function mockResponse(status, body, contentType = 'application/json') {
  const txt = typeof body === 'string' ? body : JSON.stringify(body)
  return { status, headers: { get: k => k.toLowerCase() === 'content-type' ? contentType : null }, text: async () => txt }
}

test('V1.5 模块 1：独立 API 执行器通过契约校验、捕获越界 Bug 并自动输出含耗时基线的单/双轮报告', async () => {
  const base = makeCopyBase('api-ok-')
  seedApiProject(base)

  const fakeFetch = async url => {
    if (url.includes('page=1')) return mockResponse(200, { total: 2, items: [{ id: 'A1', status: 'available' }, { id: 'A2', status: 'borrowed' }] })
    // page=2 模拟服务端漏过滤导致他馆条码 OTHER-B1 泄露
    return mockResponse(200, { total: 1, items: [{ id: 'OTHER-B1', status: 'available' }] })
  }

  const spec = {
    name: 'holdings-api-suite',
    synthetic: true,
    cases: [
      {
        id: 'API-01', method: 'GET', path: 'holdings', query: { page: '1' },
        expect: { status: 200, contentType: 'application/json', jsonEquals: { total: 2, 'items[0].status': 'available' }, jsonHasKeys: ['items[0].id'], jsonLength: { items: { exact: 2 } }, jsonNotContains: ['OTHER-B1'] }
      },
      {
        id: 'API-02', method: 'GET', path: 'holdings', query: { page: '2' },
        expect: { status: 200, jsonNotContains: ['OTHER-B1'] }
      }
    ]
  }

  const r1 = await runApiSuite('library', 'lookup', spec, { build: 'api-v1', headers: { Authorization: 'Bearer SECRET_CANARY_TOKEN' }, fetchImpl: fakeFetch, base })
  assert.equal(r1.mode, 'api')
  assert.equal(r1.passed, 1)
  assert.equal(r1.failed, 1)

  // 严防认证 Token 泄露到 observations.json
  const obsRaw = readFileSync(join(base, r1.output, 'observations.json'), 'utf8')
  assert.doesNotMatch(obsRaw, /SECRET_CANARY_TOKEN/)

  // 单轮接口报告与双轮接口回归报告均可正常产出，并自动渲染「页面与接口耗时基线」表
  const singleOut = execFileSync(process.execPath, ['scripts/report.mjs', '--single', r1.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  const singleDir = /reports\s+(reports\/\S+)/.exec(singleOut)[1]
  const reportMd = readFileSync(join(base, singleDir, '测试报告.md'), 'utf8')
  const reportHtml = readFileSync(join(base, singleDir, '报告.html'), 'utf8')
  assert.match(reportMd, /页面与接口耗时基线/)
  assert.match(reportHtml, /页面与接口耗时基线/)
  assert.match(reportMd, /API-02/)

  const r2 = await runApiSuite('library', 'lookup', spec, { build: 'api-v1', fetchImpl: fakeFetch, base })
  const dualOut = execFileSync(process.execPath, ['scripts/report.mjs', r1.run, r2.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  assert.match(dualOut, /issues 1 bugs 1/)
})

test('V1.5 模块 1 安全护栏：拦截越界路径、302 跨跳与未授权写操作，授权 write_authorized 后记入数据变动台账', async () => {
  const base = makeCopyBase('api-guard-')
  seedApiProject(base, { writeAuthorized: false })

  // 1. 未命中白名单的只读路径被拦
  await assert.rejects(
    runApiSuite('library', 'lookup', { cases: [{ id: 'API-01', method: 'GET', path: 'secret-admin' }] }, { fetchImpl: async () => mockResponse(200, {}), base }),
    /未命中项目白名单/
  )
  // 2. 302 跨跳被阻断
  await assert.rejects(
    runApiSuite('library', 'lookup', { cases: [{ id: 'API-01', method: 'GET', path: 'holdings' }] }, { fetchImpl: async () => mockResponse(302, ''), base }),
    /重定向/
  )
  // 3. 未授权写请求被拦
  await assert.rejects(
    runApiSuite('library', 'lookup', { cases: [{ id: 'API-01', method: 'POST', path: 'holdings', body: { title: 'x' }, mutationSummary: '新增测试条目' }] }, { fetchImpl: async () => mockResponse(201, {}), base }),
    /write_authorized/
  )

  // 4. 开启 write_authorized: true 后受控写放行并自动记入数据变动台账
  const baseW = makeCopyBase('api-write-')
  seedApiProject(baseW, { writeAuthorized: true })
  const rw = await runApiSuite('library', 'lookup', {
    cases: [{ id: 'API-01', method: 'POST', path: 'holdings', body: { sample: 'S1' }, mutationSummary: '创建测试书目 S1 并删除还原', restored: true, cleanup: '已清理', expect: { status: 201 } }]
  }, { fetchImpl: async () => mockResponse(201, { ok: true }), base: baseW })
  assert.equal(rw.passed, 1)
  assert.equal(rw.mutations, 1)
  const obs = JSON.parse(readFileSync(join(baseW, rw.output, 'observations.json'), 'utf8'))
  assert.equal(obs.dataMutations[0].summary, '创建测试书目 S1 并删除还原')
})

test('V1.5 模块 2：轻量页面加载耗时 3 次中位数采样、预算超标判定与跨日性能劣化对比', async () => {
  const samples = [
    { ttfbMs: 120, firstPaintMs: 600, domReadyMs: 1100, loadMs: 1800, apiSlowestMs: 320, slowApis: [{ path: '/api/list', ms: 320 }] },
    { ttfbMs: 150, firstPaintMs: 700, domReadyMs: 1200, loadMs: 2600, apiSlowestMs: 410, slowApis: [{ path: '/api/list', ms: 410 }] },
    { ttfbMs: 900, firstPaintMs: 1500, domReadyMs: 3000, loadMs: 4800, apiSlowestMs: 900, slowApis: [{ path: '/api/list', ms: 900 }] }
  ]
  let idx = 0
  const fakePage = { evaluate: async () => samples[idx++] }
  const res = await collectPagePerf(fakePage, { samples: 3, budget: { load_ms: 2000, dom_ready_ms: 1500, api_ms: 400 } })
  // 中位数应取第 2 份（消除第 3 份偶发毛刺！），loadMs=2600 超 2000，apiSlowestMs=410 超 400
  assert.equal(res.metrics.loadMs, 2600)
  assert.equal(res.metrics.domReadyMs, 1200)
  assert.equal(res.ok, false)
  assert.equal(res.violations.length, 2)

  // 跨日对比识别明显劣化（1000ms → 1800ms，+800ms / +80% 触发 ⚠ 明显变慢）
  const base = makeCopyBase('perf-diff-')
  for (const [from, to] of Object.entries({ 'project.yaml': 'project.yaml', 'requirement.md': 'requirements/lookup.md', 'task.md': 'tasks/lookup.md', 'plan.yaml': 'plans/lookup.yaml' })) {
    const dst = join(base, 'projects/library', to)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(join(ROOT, 'templates/web', from), dst)
  }
  const runPerf = (build, loadMs) => {
    const w = startWalkthrough('library', 'lookup', build, { base })
    recordWalkthrough(w.run, { id: 'L-01', ok: true, actual: `页面加载 ${loadMs}ms`, metrics: { loadMs, domReadyMs: Math.round(loadMs * 0.6) } }, base)
    finishWalkthrough(w.run, 'complete', undefined, base)
    const out = execFileSync(process.execPath, ['scripts/report.mjs', '--single', w.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
    return /reports\s+(reports\/\S+)/.exec(out)[1]
  }
  const d1 = runPerf('day1', 1000)
  const d2 = runPerf('day2', 1800)
  const diff = diffReports(d1, d2, { base })
  assert.equal(diff.summary.perfDegraded, 1)
  assert.match(diff.markdown, /页面与接口耗时基线对比/)
  assert.match(diff.markdown, /明显变慢/)
})

test('V1.5 模块 3：边界字典与 UI 交互清单、plan.yaml category 统计及 UI 健康探针硬伤分级', async () => {
  const base = makeCopyBase('ui-probe-')
  seedApiProject(base)
  // 评审包自动输出 category 测试类别分布统计
  const rev = publish('library', 'lookup', base)
  const planMd = readFileSync(join(base, rev.output, '测试计划.md'), 'utf8')
  assert.match(planMd, /测试类别分布/)
  assert.match(planMd, /接口契约 1 条/)
  assert.match(planMd, /边界 1 条/)

  // CLI boundaries --ui --json 正常输出四大边界包与 UI 交互检查清单
  const bOut = JSON.parse(execFileSync(process.execPath, ['scripts/lab.mjs', 'boundaries', '--ui', '--json'], { cwd: base, encoding: 'utf8', stdio: 'pipe' }))
  assert.deepEqual(Object.keys(bOut.boundaries), ['text', 'number', 'date', 'pagination'])
  assert.equal(bOut.uiChecklist.length, UI_INTERACTION_CHECKLIST.length)
  assert.equal(Object.keys(getBoundaryPack('text')).length, 1)

  // UI 健康探针 + 错误哨兵：致命硬伤拦截，普通 warning 降噪不误判失败
  const handlers = {}
  const mockPage = {
    on: (ev, fn) => { handlers[ev] = fn },
    evaluate: async () => ({ blankScreen: false, textLen: 120, innerWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, clippedControls: [], activeLoadings: 0 })
  }
  const sentinel = attachErrorSentinel(mockPage)
  handlers.console({ type: () => 'warning', text: () => 'minor deprecation warning' })
  const healthy = await inspectUiHealth(mockPage, sentinel.getSignals())
  assert.equal(healthy.ok, true)
  assert.equal(healthy.minor.length, 1)

  // 注入白屏、横向溢出、JS 异常与 500 错误 -> 精准判定 ok=false 且逐条列明
  handlers.pageerror(new TypeError('null ref'))
  handlers.response({ status: () => 500, url: () => 'https://example.invalid/api/save?token=SECRET' })
  const broken = evaluateUiHealth(
    { blankScreen: true, horizontalOverflowPx: 48, clippedControls: ['保存按钮'], activeLoadings: 1 },
    sentinel.getSignals()
  )
  assert.equal(broken.ok, false)
  assert.equal(broken.fatal.length, 5)
  assert.match(broken.summary, /白屏/)
  assert.match(broken.summary, /横向布局溢出/)
  assert.match(broken.summary, /5xx/)
  assert.doesNotMatch(JSON.stringify(sentinel.getSignals()), /SECRET/)
})

test('V1.5 assertApiResponse 覆盖正则与缺失键断言', () => {
  const res = { status: 400, ms: 50, contentType: 'text/plain', text: 'invalid param code=E102', json: null, jsonOk: false }
  assert.equal(assertApiResponse(res, { status: [400, 422], bodyMatches: 'code=E102', bodyNotMatches: 'Exception' }).ok, true)
  const fail = assertApiResponse(res, { status: 200, jsonHasKeys: ['data'] })
  assert.equal(fail.ok, false)
  assert.equal(fail.failures.length, 2)
})
