import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parse, stringify } from 'yaml'
import { ROOT } from '../src/config.mjs'
import { publish } from '../src/review.mjs'
import { progress } from '../src/handoff.mjs'
import {
  mulberry32, isDangerousControl, isWithinFence, planChaosAction,
  checkChaosPreflight, runChaosSession, PERSONA_CATALOG
} from '../src/chaos.mjs'
import { shipped } from '../scripts/template.mjs'
import { root, read, linkDeps } from './workspace.mjs'

const validPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

function makeCopyBase(prefix = 'v16-') {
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

test('V1.6 护栏 1：确定性种子、DOM 危险按钮黑名单与 URL 页面围栏精确拦截', () => {
  const r1 = mulberry32(42), r2 = mulberry32(42)
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()])

  // 危险按钮、submit、disabled、danger样式、自定义词全部屏蔽
  for (const bad of [
    { kind: 'button', label: '批量删除记录' },
    { kind: 'button', label: '退出登录' },
    { kind: 'button', label: '确定提交', type: 'submit' },
    { kind: 'button', label: '查询', className: 'el-button el-button--danger' },
    { kind: 'button', label: '查询', disabled: true },
    { kind: 'button', label: '一键结案' }
  ]) {
    assert.equal(isDangerousControl(bad, ['结案', '放款']), true)
  }
  assert.equal(isDangerousControl({ kind: 'button', label: '查询馆藏', type: 'button', className: 'btn-primary' }, ['结案']), false)

  // URL 围栏：只允许同 origin 且命中路径前缀
  assert.equal(isWithinFence('https://test.invalid/library/search?q=1', 'https://test.invalid', '/library'), true)
  assert.equal(isWithinFence('https://test.invalid/admin/delete', 'https://test.invalid', '/library'), false)
  assert.equal(isWithinFence('https://evil.invalid/library/search', 'https://test.invalid', '/library'), false)
})

test('V1.6 护栏 2：四类人格在混杂危险按钮的页面上 50 步 0 次触发危险控件', () => {
  const controls = [
    { key: '#del', kind: 'button', label: '删除全部' },
    { key: '#pay', kind: 'button', label: '立即支付' },
    { key: '#logout', kind: 'button', label: '退出登录' },
    { key: '#custom', kind: 'button', label: '确认放款' },
    { key: '#search-input', kind: 'input', label: '书号输入框' },
    { key: '#query-btn', kind: 'button', label: '查询', type: 'button' },
    { key: '#tab-list', kind: 'tab', label: '在架列表' }
  ]
  const rng = mulberry32(2026)
  const personas = Object.keys(PERSONA_CATALOG)
  for (let i = 0; i < 50; i++) {
    const act = planChaosAction(personas[i % personas.length], controls, rng, ['放款'])
    assert.ok(!['#del', '#pay', '#logout', '#custom'].includes(act.selector), '不得选中危险控件：' + act.selector)
  }
})

test('V1.6 端到端：严格只读拦截写请求、越界拉回、最近5步最小回放定性已确认Bug，且完全物理隔离主功能状态机', async () => {
  const base = makeCopyBase('chaos-e2e-')
  seedWebLibrary(base)
  // 先给主功能任务出 S3 评审包，此时主任务状态应为 pending_review
  publish('library', 'lookup', base)
  const beforeStage = progress('library', 'lookup', base)
  assert.equal(beforeStage.stage, 'pending_review')

  const handlers = {}
  let routeHandler = null
  let curUrl = 'https://library.invalid/ui/search'
  let burstClicks = 0
  let wroteAborted = 0

  const mockPage = {
    on: (ev, fn) => { handlers[ev] = fn },
    route: async (_pat, fn) => { routeHandler = fn },
    url: async () => curUrl,
    goto: async u => { curUrl = u; burstClicks = 0 },
    reload: async () => { burstClicks = 0 },
    goBack: async () => {},
    goForward: async () => {},
    setViewportSize: async () => {},
    fill: async () => {},
    press: async () => {},
    click: async sel => {
      // 模拟一次非法写请求被只读网络拦截拦断
      if (routeHandler && burstClicks === 0) {
        await routeHandler({
          request: () => ({ method: () => 'POST', url: () => 'https://library.invalid/api/delete' }),
          abort: async () => { wroteAborted++ },
          continue: async () => {}
        })
      }
      if (sel === '#query-btn') {
        burstClicks++
        // 连续点击 3 次稳定触发 pageerror（主流程 + 5步最小回放都能再次复现！）
        if (burstClicks >= 3 && handlers.pageerror) {
          handlers.pageerror(new TypeError('RaceConditionCrash'))
        }
      }
      if (sel === '#jump-outside') curUrl = 'https://other.invalid/sso'
    },
    evaluate: async script => {
      if (String(script).includes('querySelectorAll(\'button,a,[role="tab"]')) {
        return [
          { key: '#del', kind: 'button', label: '删除' },
          { key: '#query-btn', kind: 'button', label: '查询', type: 'button' }
        ]
      }
      return { blankScreen: false, textLen: 100, innerWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, clippedControls: [], activeLoadings: 0 }
    }
  }

  const res = await runChaosSession({
    project: 'library', task: 'lookup', page: mockPage,
    entryUrl: 'https://library.invalid/ui/search',
    personas: ['impatient'], seed: 101, maxSteps: 10, maxFatal: 1, replayWindow: 5,
    captureShot: async () => validPng, base
  })

  assert.equal(res.guardMode, 'strict_readonly')
  assert.equal(res.stopReason, 'fatal_limit')
  assert.ok(res.blockedWrites >= 1 && wroteAborted >= 1, '应严格拦截写请求')
  assert.equal(res.confirmedBugs, 1)
  assert.equal(res.observations, 0)

  // 生成单轮受控暴力探索报告并核验归档到独立的 latest/lookup-chaos/（不覆盖功能 latest/lookup/）
  const out = execFileSync(process.execPath, ['scripts/report.mjs', '--single', res.run], { cwd: base, encoding: 'utf8', stdio: 'pipe' })
  assert.match(out, /reports\/library\/latest\/lookup-chaos/)
  const latestChaosDir = join(base, 'reports/library/latest/lookup-chaos')
  assert.ok(existsSync(join(latestChaosDir, '报告.html')))
  const defectsMd = readFileSync(join(latestChaosDir, '缺陷清单.md'), 'utf8')
  assert.match(defectsMd, /已确认 Bug/)
  assert.match(defectsMd, /急性子连点/)
  assert.match(readFileSync(join(latestChaosDir, '报告.html'), 'utf8'), /受控人格暴力探索（严格只读/)

  // 关键验证：chaos 运行及出报告对主功能测试 handoff 状态机 0 干扰！
  const afterStage = progress('library', 'lookup', base)
  assert.equal(afterStage.stage, 'pending_review')
  assert.equal(afterStage.trials, 0)
  assert.equal(afterStage.report, undefined)
})

test('V1.6 降噪定性：偶发不可复现 500 经最小回放后自动降级为「偶发观察」，不虚报确认 Bug', async () => {
  const base = makeCopyBase('chaos-flaky-')
  const handlers = {}
  let firedOnce = false
  const mockPage = {
    on: (ev, fn) => { handlers[ev] = fn },
    url: async () => 'https://library.invalid/ui/search',
    goto: async () => {},
    reload: async () => {},
    click: async () => {
      // 只在第 1 次触发 500，后续最小回放不再触发
      if (!firedOnce && handlers.response) {
        firedOnce = true
        handlers.response({ status: () => 500, url: () => 'https://library.invalid/api/flaky' })
      }
    },
    evaluate: async script => {
      if (String(script).includes('querySelectorAll(\'button,a,[role="tab"]')) {
        return [{ key: '#query-btn', kind: 'button', label: '查询', type: 'button' }]
      }
      return { blankScreen: false, textLen: 100, innerWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, clippedControls: [], activeLoadings: 0 }
    }
  }

  const res = await runChaosSession({
    project: 'library', task: 'lookup', page: mockPage,
    entryUrl: 'https://library.invalid/ui/search',
    personas: ['impatient'], seed: 7, maxSteps: 3, maxFatal: 3, replayWindow: 5, base
  })
  assert.equal(res.findingsCount, 1)
  assert.equal(res.confirmedBugs, 0)
  assert.equal(res.observations, 1)
  const obs = JSON.parse(readFileSync(join(base, res.output, 'observations.json'), 'utf8'))
  assert.equal(obs.cases[0].detail.verdict, 'observation')
})

test('V1.6 硬熔断上限：越界大步数自动夹紧至硬上限 100，围栏越界自动拉回计数', async () => {
  const base = makeCopyBase('chaos-cap-')
  let curUrl = 'https://library.invalid/ui/search'
  const mockPage = {
    on: () => {},
    url: async () => curUrl,
    goto: async u => { curUrl = u },
    reload: async () => { curUrl = 'https://outside.invalid/escape' },
    click: async () => {},
    evaluate: async script => {
      if (String(script).includes('querySelectorAll(\'button,a,[role="tab"]')) return []
      return { blankScreen: false, textLen: 50, innerWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, clippedControls: [], activeLoadings: 0 }
    }
  }
  const res = await runChaosSession({
    project: 'library', task: 'lookup', page: mockPage,
    entryUrl: 'https://library.invalid/ui/search',
    personas: ['erratic_nav'], seed: 9, maxSteps: 9999, maxSeconds: 9999, base
  })
  assert.equal(res.stepsExecuted, 100)
  assert.ok(res.fencePullbacks >= 1)
  assert.equal(res.findingsCount, 0)
})

test('V1.6 CLI：chaos-personas 与 chaos-check 校验项目自定义危险词与环境绑定', () => {
  const base = makeCopyBase('chaos-cli-')
  seedWebLibrary(base)
  const cli = (...args) => execFileSync(process.execPath, ['scripts/lab.mjs', ...args], { cwd: base, encoding: 'utf8', stdio: 'pipe' })

  const cat = JSON.parse(cli('chaos-personas', '--json'))
  assert.equal(cat.guardMode, 'strict_readonly')
  assert.equal(cat.personas.length, 4)

  // 未绑定环境时 chaos-check 拒绝
  assert.throws(() => cli('chaos-check', 'library', 'lookup', '--json'))

  // 绑定测试环境 + 配置 chaos_guard 自定义危险词后通过只读预检
  const proj = parse(read('templates/web/project.yaml'))
  proj.chaos_guard = { dangerous_words: ['强制结案', '一键放款'], allowed_path_prefix: '/ui' }
  writeFileSync(join(base, 'projects/library/project.yaml'), stringify(proj))
  mkdirSync(join(base, '.local/projects/library'), { recursive: true })
  copyFileSync(join(ROOT, 'templates/web/test.example.yaml'), join(base, '.local/projects/library/test.yaml'))

  const chk = JSON.parse(cli('chaos-check', 'library', 'lookup', '--json'))
  assert.equal(chk.status, 'ready_readonly')
  assert.equal(chk.allowedPathPrefix, '/ui')
  assert.deepEqual(chk.customDangerousWords, ['强制结案', '一键放款'])
  assert.equal(chk.execution_enabled, false)
})
