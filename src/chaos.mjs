import { createHash } from 'node:crypto'
import { ROOT, isId, requireInput } from './config.mjs'
import { prepare } from './admission.mjs'
import { batch } from './evidence.mjs'
import { BOUNDARY_PACKS, attachErrorSentinel, inspectUiHealth } from './probes.mjs'
import { workOnly } from './status.mjs'

// 1. 确定性 32 位 PRNG（Mulberry32）：同 seed 保证相同控件顺序与输入序列，便于精确复演
export function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 2. 双层防破坏第一层：DOM 危险按钮/动作默认黑名单（首版锁定严格只读，绝不点击破坏性入口）
export const DEFAULT_DANGEROUS_WORDS = [
  '删除', '移除', '清空', '销毁', '注销', '退出', '登出', '提交', '保存', '确认',
  '支付', '付款', '下单', '审批', '审核通过', '驳回', '作废', '撤销', '发布', '下架',
  '导出', '导入', '批量删除', '解绑', '重置密码',
  'delete', 'remove', 'destroy', 'submit', 'save', 'confirm', 'pay', 'checkout',
  'logout', 'sign out', 'approve', 'reject', 'revoke', 'drop', 'clear all'
]

const DANGEROUS_CLASS_RE = /\b(danger|destructive|delete|remove|logout|submit)\b|btn-danger|el-button--danger|ant-btn-dangerous/i

// 3. 四种克制实用的“用户瞎用”受控人格（全只读安全原子动作）
export const PERSONA_CATALOG = {
  impatient: {
    id: 'impatient',
    name: '急性子连点党',
    summary: '对安全查询、翻页或 Tab 按钮短间隔连续点击 3 次，专抓防抖缺失、前端竞态崩溃与遮罩叠死。'
  },
  messy_input: {
    id: 'messy_input',
    name: '手残乱填党',
    summary: '复用内置脱敏边界字典（空串/空白/256字长串/Emoji/HTML探针/负数/特殊符号）填入筛选输入框并触发失焦或回车。'
  },
  erratic_nav: {
    id: 'erratic_nav',
    name: '乱切刷新党',
    summary: '快速切换安全 Tab、操作途中刷新、后退再前进以及窄屏(375px)/宽屏(1280px)切换，专抓状态残留与响应式崩坏。'
  },
  empty_torture: {
    id: 'empty_torture',
    name: '空态折磨党',
    summary: '清空筛选条件后直接触发安全查询或重置、切分页后再改筛选，专抓空列表 JS 异常与分页未重置 Bug。'
  }
}

export const CHAOS_DEFAULTS = {
  guardMode: 'strict_readonly',
  maxSteps: 40,
  maxStepsHardCap: 100,
  maxSeconds: 120,
  maxSecondsHardCap: 300,
  maxFatal: 3,
  maxFatalHardCap: 10,
  replayWindow: 5,
  replayWindowMax: 10
}

export function isDangerousControl(ctrl, extraWords = []) {
  if (!ctrl || typeof ctrl !== 'object') return true
  if (String(ctrl.type || '').toLowerCase() === 'submit') return true
  if (ctrl.disabled) return true
  const cls = String(ctrl.className || '')
  if (DANGEROUS_CLASS_RE.test(cls)) return true
  const bag = [ctrl.label, ctrl.text, ctrl.ariaLabel, ctrl.title, ctrl.name, ctrl.href]
    .filter(Boolean).join(' ').toLowerCase()
  const words = [...DEFAULT_DANGEROUS_WORDS, ...(Array.isArray(extraWords) ? extraWords : [])]
  return words.some(w => w && bag.includes(String(w).toLowerCase()))
}

export function isWithinFence(urlStr, allowedOrigin, allowedPathPrefix = '/') {
  try {
    const u = new URL(urlStr)
    if (u.origin.toLowerCase() !== String(allowedOrigin).toLowerCase()) return false
    const raw = String(allowedPathPrefix || '/').trim()
    const prefixed = raw.startsWith('/') ? raw : '/' + raw
    const clean = prefixed.replace(/\/+$/, '')
    if (!clean) return true
    return u.pathname === clean || u.pathname.startsWith(clean + '/')
  } catch {
    return false
  }
}

// 页面端只读控件扫描脚本（返回经结构化清洗的安全候选控件列表）
export const CHAOS_SCAN_CONTROLS_SCRIPT = `(() => {
  const out = []
  let idx = 0
  const nodes = document.querySelectorAll('button,a,[role="tab"],[role="button"],input,textarea,select')
  for (const el of nodes) {
    const st = getComputedStyle(el)
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue
    const r = el.getBoundingClientRect()
    if (r.width < 6 || r.height < 6) continue
    const tag = el.tagName.toLowerCase()
    const inputType = (el.getAttribute('type') || '').toLowerCase()
    if (tag === 'input' && ['password', 'file', 'hidden'].includes(inputType)) continue
    const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || tag).trim().slice(0, 48)
    const idAttr = el.id ? '#' + el.id : null
    const role = el.getAttribute('role') || ''
    const kind = (tag === 'input' || tag === 'textarea') ? 'input'
      : tag === 'select' ? 'select'
      : role === 'tab' ? 'tab'
      : 'button'
    out.push({
      key: idAttr || (tag + ':nth-of-type(' + (++idx) + ')'),
      kind, tag, type: inputType, role, label,
      text: (el.innerText || '').trim().slice(0, 48),
      ariaLabel: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '',
      name: el.getAttribute('name') || '',
      href: el.getAttribute('href') || '',
      className: String(el.className || '').slice(0, 120),
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true'
    })
    if (out.length >= 60) break
  }
  return out
})()`

const pick = (rng, list) => list.length ? list[Math.floor(rng() * list.length)] : null

// 根据人格与当前页面安全控件列表，确定性地生成单步原子动作（绝不盲点坐标、绝不点危险按钮）
export function planChaosAction(persona, controls, rng, dangerousWords = []) {
  const safe = (controls || []).filter(c => !isDangerousControl(c, dangerousWords))
  const buttons = safe.filter(c => c.kind === 'button')
  const tabs = safe.filter(c => c.kind === 'tab')
  const inputs = safe.filter(c => c.kind === 'input')
  const allBoundaries = [...BOUNDARY_PACKS.text, ...BOUNDARY_PACKS.number, ...BOUNDARY_PACKS.date]

  if (persona === 'impatient') {
    const target = pick(rng, [...tabs, ...buttons])
    if (target) {
      return {
        persona, op: 'click_burst', selector: target.key, count: 3, label: target.label,
        desc: `【急性子连点】短间隔连续点击安全控件「${target.label}」3 次`
      }
    }
  }
  if (persona === 'messy_input') {
    const inp = pick(rng, inputs)
    if (inp) {
      const sample = pick(rng, allBoundaries)
      return {
        persona, op: 'fill_boundary', selector: inp.key, value: String(sample.value), boundaryId: sample.id, label: inp.label,
        desc: `【手残乱填】向「${inp.label}」填入边界样本 ${sample.id}（${sample.label}）并触发失焦/回车`
      }
    }
  }
  if (persona === 'erratic_nav') {
    const choices = ['reload', 'back_forward', 'viewport_toggle']
    if (tabs.length) choices.push('click_tab')
    const act = pick(rng, choices)
    if (act === 'click_tab') {
      const tab = pick(rng, tabs)
      return { persona, op: 'click', selector: tab.key, label: tab.label, desc: `【乱切刷新】快速切换至标签「${tab.label}」` }
    }
    if (act === 'reload') return { persona, op: 'reload', desc: '【乱切刷新】操作中途触发页面刷新' }
    if (act === 'back_forward') return { persona, op: 'back_forward', desc: '【乱切刷新】触发浏览器后退再前进' }
    const width = rng() < 0.5 ? 375 : 1280
    return { persona, op: 'viewport', width, height: 800, desc: `【乱切刷新】切换视口宽度至 ${width}px 检查响应式布局` }
  }
  if (persona === 'empty_torture') {
    const inp = pick(rng, inputs)
    if (inp && rng() < 0.6) {
      return { persona, op: 'clear_and_enter', selector: inp.key, label: inp.label, desc: `【空态折磨】清空「${inp.label}」后直接按回车触发查询` }
    }
    const btn = pick(rng, buttons)
    if (btn) {
      return { persona, op: 'click', selector: btn.key, label: btn.label, desc: `【空态折磨】空条件状态下点击安全控件「${btn.label}」` }
    }
  }
  // 兜底安全动作：若当前人格无匹配控件，回退到任意安全点击或安全刷新
  const fallbackBtn = pick(rng, [...tabs, ...buttons])
  if (fallbackBtn) {
    return { persona, op: 'click', selector: fallbackBtn.key, label: fallbackBtn.label, desc: `点击安全控件「${fallbackBtn.label}」` }
  }
  return { persona, op: 'reload', desc: '页面无可用安全交互控件，执行受控刷新观测' }
}

async function executeChaosAction(page, action) {
  if (action.op === 'click_burst') {
    const times = action.count || 3
    for (let i = 0; i < times; i++) await page.click(action.selector)
    return
  }
  if (action.op === 'click') {
    await page.click(action.selector)
    return
  }
  if (action.op === 'fill_boundary') {
    await page.fill(action.selector, action.value)
    if (typeof page.press === 'function') await page.press(action.selector, 'Enter')
    return
  }
  if (action.op === 'clear_and_enter') {
    await page.fill(action.selector, '')
    if (typeof page.press === 'function') await page.press(action.selector, 'Enter')
    return
  }
  if (action.op === 'reload') {
    if (typeof page.reload === 'function') await page.reload()
    return
  }
  if (action.op === 'back_forward') {
    if (typeof page.goBack === 'function') await page.goBack()
    if (typeof page.goForward === 'function') await page.goForward()
    return
  }
  if (action.op === 'viewport') {
    if (typeof page.setViewportSize === 'function') await page.setViewportSize({ width: action.width, height: action.height })
  }
}

// 4. 前置只读安全预检（CLI `lab chaos-check` 使用，不启动浏览器）
export function checkChaosPreflight(project, task, { base = ROOT } = {}) {
  requireInput(isId(project) && isId(task), '项目或任务标识无效')
  const prep = prepare(project, task, { root: base, preflight: true })
  requireInput(prep.summary.status === 'binding_checked' && prep.binding, '本机尚未绑定测试环境（test.yaml），禁止启动受控暴力探索')
  const targetKey = prep.task.targets.find(t => (t === 'web' || t === 'h5') && prep.binding.targets[t]?.entry)
  requireInput(targetKey, '受控人格暴力探索仅适用于已绑定 entry 入口的 web 或 h5 任务')
  const entry = prep.binding.targets[targetKey].entry
  const parsed = new URL(entry)
  const customWords = prep.project.chaos_guard?.dangerous_words || []
  const pathPrefix = prep.project.chaos_guard?.allowed_path_prefix || '/'
  return {
    status: 'ready_readonly',
    project, task, target: targetKey,
    guardMode: CHAOS_DEFAULTS.guardMode,
    allowedPathPrefix: pathPrefix,
    dangerousWordsCount: DEFAULT_DANGEROUS_WORDS.length + customWords.length,
    customDangerousWords: customWords,
    limits: {
      maxSteps: CHAOS_DEFAULTS.maxSteps,
      maxSeconds: CHAOS_DEFAULTS.maxSeconds,
      maxFatal: CHAOS_DEFAULTS.maxFatal,
      replayWindow: CHAOS_DEFAULTS.replayWindow
    },
    personas: Object.keys(PERSONA_CATALOG),
    note: '首版锁定严格只读（DOM 危险词跳过 + 网络层写请求拦截），绝不污染测试库，且批次隔离不干扰主功能测试进度。',
    execution_enabled: false
  }
}

// 5. 受控人格暴力探索核心执行器（严格只读 + 围栏拉回 + 三重熔断 + 黑匣子最近5步自动最小回放定性）
export async function runChaosSession({
  project, task, page, entryUrl,
  personas = ['impatient', 'messy_input', 'erratic_nav', 'empty_torture'],
  seed = 20261230,
  maxSteps = CHAOS_DEFAULTS.maxSteps,
  maxSeconds = CHAOS_DEFAULTS.maxSeconds,
  maxFatal = CHAOS_DEFAULTS.maxFatal,
  replayWindow = CHAOS_DEFAULTS.replayWindow,
  dangerousWords = [],
  allowedPathPrefix = '/',
  build = 'chaos-readonly',
  baseline = 'chaos',
  projectName = null,
  captureShot = null,
  onWriteBlocked = null,
  base = ROOT
}) {
  workOnly(base)
  requireInput(isId(project) && isId(task), '项目或任务标识无效')
  requireInput(typeof entryUrl === 'string' && /^https?:\/\//i.test(entryUrl), '必须提供合法 HTTP(S) 起始地址 entryUrl')
  const personaList = (Array.isArray(personas) ? personas : [personas]).filter(Boolean)
  requireInput(personaList.length > 0 && personaList.every(p => Object.hasOwn(PERSONA_CATALOG, p)),
    '未知人格类型，可选：' + Object.keys(PERSONA_CATALOG).join('、'))

  const stepsCap = Math.max(1, Math.min(CHAOS_DEFAULTS.maxStepsHardCap, Number(maxSteps) || CHAOS_DEFAULTS.maxSteps))
  const secCap = Math.max(5, Math.min(CHAOS_DEFAULTS.maxSecondsHardCap, Number(maxSeconds) || CHAOS_DEFAULTS.maxSeconds))
  const fatalCap = Math.max(1, Math.min(CHAOS_DEFAULTS.maxFatalHardCap, Number(maxFatal) || CHAOS_DEFAULTS.maxFatal))
  const winSize = Math.max(1, Math.min(CHAOS_DEFAULTS.replayWindowMax, Number(replayWindow) || CHAOS_DEFAULTS.replayWindow))

  const allowedOrigin = new URL(entryUrl).origin
  const allowedOriginLower = allowedOrigin.toLowerCase()
  const rng = mulberry32(seed)
  const sentinel = attachErrorSentinel(page)
  const trace = []
  const findings = []
  const findingsBySig = new Map()
  const shotFailures = []
  const telemetry = {
    actionCount: 0,
    clickCount: 0,
    skippedDangerousCount: 0,
    perPersonaCounts: Object.fromEntries(personaList.map(p => [p, 0]))
  }
  let fencePullbacks = 0
  let blockedWrites = 0
  let stopReason = 'steps_limit'
  const startedAt = Date.now()

  // 若页面对象支持 route 拦截，自动挂一道严格只读网络护栏（按解析后 origin 精确核验同源，绝不放行写方法）
  if (typeof page?.route === 'function') {
    await page.route('**/*', async route => {
      const req = route.request?.()
      const method = String(typeof req?.method === 'function' ? req.method() : (req?.method || 'GET')).toUpperCase()
      const url = String(typeof req?.url === 'function' ? req.url() : (req?.url || ''))
      let reqOrigin = ''
      try { reqOrigin = new URL(url).origin.toLowerCase() } catch {}
      const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method)
      if (isWrite || reqOrigin !== allowedOriginLower) {
        blockedWrites++
        if (typeof onWriteBlocked === 'function') onWriteBlocked({ method, isWrite })
        if (typeof route.abort === 'function') return route.abort('blockedbyclient')
      }
      if (typeof route.continue === 'function') return route.continue()
    })
  }

  for (let stepNo = 1; stepNo <= stepsCap; stepNo++) {
    if ((Date.now() - startedAt) / 1000 >= secCap) {
      stopReason = 'time_limit'
      break
    }

    // 扫描控件并确保位于模块围栏内
    const currentUrl = typeof page.url === 'function' ? await page.url() : entryUrl
    if (!isWithinFence(currentUrl, allowedOrigin, allowedPathPrefix)) {
      fencePullbacks++
      if (typeof page.goto === 'function') await page.goto(entryUrl)
    }

    const controls = await page.evaluate(CHAOS_SCAN_CONTROLS_SCRIPT)
    if (Array.isArray(controls)) {
      telemetry.skippedDangerousCount += controls.filter(c => isDangerousControl(c, dangerousWords)).length
    }
    const persona = personaList[Math.floor(rng() * personaList.length)]
    const action = planChaosAction(persona, controls, rng, dangerousWords)
    telemetry.actionCount++
    telemetry.perPersonaCounts[persona] = (telemetry.perPersonaCounts[persona] || 0) + 1
    if (action.op === 'click_burst') telemetry.clickCount += (action.count || 3)
    else if (action.op === 'click') telemetry.clickCount += 1

    const t0 = performance.now()
    let execErr = null
    try {
      await executeChaosAction(page, action)
    } catch (err) {
      execErr = err
    }
    const ms = Math.round(performance.now() - t0)

    const afterUrl = typeof page.url === 'function' ? await page.url() : entryUrl
    let urlPath = '/'
    try { urlPath = new URL(afterUrl).pathname } catch {}
    if (!isWithinFence(afterUrl, allowedOrigin, allowedPathPrefix)) {
      fencePullbacks++
      if (typeof page.goto === 'function') await page.goto(entryUrl)
    }

    trace.push({ stepNo, persona, action, desc: action.desc, ms, urlPath })

    const health = await inspectUiHealth(page, sentinel.getSignals())
    const atomicIssues = Array.isArray(health.issues) ? [...health.issues] : []
    if (execErr && !atomicIssues.length) {
      const eName = String(execErr.name || 'Error')
      const label = `执行受控动作抛出未预期异常（${eName}）`
      health.fatal.push(label)
      atomicIssues.push({ type: 'action_error', signature: 'action_error:' + eName, label, count: 1 })
      health.ok = false
    }

    if (!health.ok && atomicIssues.length) {
      sentinel.clear()
      const newAtomic = []
      for (const iss of atomicIssues) {
        const stableSig = `${urlPath}::${iss.signature}`
        if (findingsBySig.has(stableSig)) {
          findingsBySig.get(stableSig).occurrences++
        } else {
          newAtomic.push({ iss, stableSig })
        }
      }

      if (newAtomic.length) {
        const windowSteps = trace.slice(-winSize)
        let shotBytes = null
        let shotCaptureError = null
        if (typeof captureShot === 'function') {
          try {
            shotBytes = await captureShot(page, findings.length + 1)
          } catch (err) {
            shotCaptureError = err?.message || String(err)
          }
        }

        // 最小窗口自动回放定性：回到起始页单独重跑最近 winSize 步，逐原子签名判定是否稳定复现
        let recheckSigs = new Set()
        let recheckFailed = false
        if (typeof page.goto === 'function') {
          try {
            sentinel.clear()
            await page.goto(entryUrl)
            for (const w of windowSteps) {
              try { await executeChaosAction(page, w.action) } catch {}
            }
            const recheck = await inspectUiHealth(page, sentinel.getSignals())
            recheckFailed = !recheck.ok
            for (const ri of (recheck.issues || [])) recheckSigs.add(ri.signature)
          } catch {
            recheckFailed = false
          } finally {
            sentinel.clear()
          }
        }

        for (const { iss, stableSig } of newAtomic) {
          if (findings.length >= fatalCap) break
          const shortHash = createHash('sha256').update(stableSig).digest('hex').slice(0, 6).toUpperCase()
          const id = 'CHAOS-' + shortHash
          const reproduced = recheckSigs.size ? recheckSigs.has(iss.signature) : recheckFailed
          const entry = {
            id,
            signature: stableSig,
            persona: PERSONA_CATALOG[persona].name,
            personaId: persona,
            urlPath,
            fatal: [iss.label],
            summary: iss.label,
            occurrences: 1,
            reproduced,
            verdict: reproduced ? 'bug' : 'observation',
            replaySteps: windowSteps.map(w => w.desc),
            stepTriggered: stepNo,
            shotBytes,
            shotCaptureError
          }
          findings.push(entry)
          findingsBySig.set(stableSig, entry)
        }

        if (findings.length >= fatalCap) {
          stopReason = 'fatal_limit'
          break
        }
      }
    }
  }

  // 生成标准独立 chaos 批次（与主功能状态机物理隔离，但完全兼容 report.mjs --single 与 reports/ 交付区）
  const caseSpecs = findings.length
    ? findings.map(f => ({
      id: f.id, rule: 'CHAOS-GUARD', signature: f.signature, category: 'ui_interaction',
      page: `受控暴力探索 · ${f.urlPath}`,
      title: `[${f.persona}] ${f.fatal[0]}`,
      priority: f.reproduced ? 'P1' : 'P2',
      origin: '探索', readiness: '可排期',
      setup: `受控严格只读暴力探索（seed=${seed}，人格=${personaList.join('/')}，起始页=${new URL(entryUrl).pathname}）`,
      steps: f.replaySteps,
      expected: '任意受控瞎用操作下页面不应白屏、横向溢出、控件裁切、报未捕获 JS 异常或服务端 5xx',
      evidence: '动作黑匣子最小回放轨迹与页面截图'
    }))
    : [{
      id: 'CHAOS-00', rule: 'CHAOS-GUARD', category: 'ui_interaction',
      page: `受控暴力探索 · ${new URL(entryUrl).pathname}`,
      title: `受控人格暴力探索（${trace.length} 步）未发现致命硬伤`,
      priority: 'P2', origin: '探索', readiness: '可排期',
      setup: `受控严格只读暴力探索（seed=${seed}，人格=${personaList.join('/')}）`,
      steps: trace.slice(0, 5).map(t => t.desc),
      expected: '页面保持稳定无硬伤',
      evidence: '运行轨迹摘要'
    }]

  const synthDesign = {
    version: '1.0', stage: 'CHAOS', project, project_name: projectName || project, task_id: task, baseline,
    design_digest: 'chaos-' + seed,
    title: `${projectName || project} · 受控人格暴力探索（seed ${seed}）`,
    scope: ['受控只读暴力探索'],
    exclusions: ['首版锁定严格只读模式：DOM 危险按钮黑名单跳过，网络层强制拦截所有写请求，不测试数据库写破坏。'],
    trace: [{ id: 'CHAOS-GUARD', basis: 'UI 健康与系统稳定性底线（无白屏/无溢出/无 JS 崩溃/无 5xx）', lines: [] }],
    cases: caseSpecs
  }

  const b = batch(synthDesign, build, base)
  b.data.context = {
    mode: 'chaos', guardMode: CHAOS_DEFAULTS.guardMode, seed, personas: personaList,
    stepsExecuted: trace.length, stopReason, fencePullbacks, blockedWrites, replayWindow: winSize,
    telemetry,
    shotFailures
  }
  b.data.network = { probe: true, reads: [], blocked: [] }

  if (!findings.length) {
    b.record('CHAOS-00', true, `执行 ${trace.length} 步受控瞎用（人格：${personaList.join('、')}），未发现白屏/溢出/JS崩溃/5xx 硬伤（围栏拉回 ${fencePullbacks} 次，拦截写请求 ${blockedWrites} 次）`, { steps: trace.length, fencePullbacks, blockedWrites }, [])
  } else {
    const usedLabels = new Set()
    for (const [idx, f] of findings.entries()) {
      const shots = []
      let noScreenshotReason = null
      if (f.shotBytes) {
        const cleanPersona = String(f.personaId || 'chaos').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'chaos'
        let label = `${f.id.toLowerCase()}-${cleanPersona}`.slice(0, 58)
        if (usedLabels.has(label)) label = `${label}-${idx + 1}`.slice(0, 64)
        usedLabels.add(label)
        try {
          shots.push(b.addShot(label, f.shotBytes))
        } catch (err) {
          const msg = err?.message || String(err)
          shotFailures.push({ findingId: f.id, label, reason: msg })
          noScreenshotReason = `截图落盘失败：${msg}`
        }
      } else if (f.shotCaptureError) {
        shotFailures.push({ findingId: f.id, reason: f.shotCaptureError })
        noScreenshotReason = `截图采集失败：${f.shotCaptureError}`
      } else {
        noScreenshotReason = '本次探索未配置浏览器截屏回调（仅动作轨迹复现）'
      }

      b.record(f.id, false, f.summary, { stepTriggered: f.stepTriggered, reproduced: f.reproduced, occurrences: f.occurrences }, shots, {
        page: `受控暴力探索（${f.persona}） · ${f.urlPath}`,
        verdict: f.verdict,
        signature: f.signature,
        ...(noScreenshotReason && !shots.length ? { noScreenshotReason } : {}),
        kind: '受控暴力探索硬伤',
        severity: f.reproduced ? 'P1 · 最小回放已稳定复现' : '观察项 · 单次触发未稳定复现',
        basisRef: `受控只读暴力探索（seed=${seed}，最近 ${f.replaySteps.length} 步最小回放${f.reproduced ? '已复现' : '未复现'}，累计触发 ${f.occurrences} 次）`,
        expectedPlain: '用户在合法页面围栏内进行连点、边界乱填、刷新切换或空态操作时，页面不得白屏、溢出版心或抛出 JS/5xx 致命异常',
        actualPlain: f.fatal.join('；'),
        reason: f.reproduced
          ? `由「${f.persona}」在第 ${f.stepTriggered} 步触发（累计 ${f.occurrences} 次），经自动提取最后 ${f.replaySteps.length} 步从起始页独立回放再次稳定复现，确认存在前端或服务端稳定性缺陷。`
          : `由「${f.persona}」在第 ${f.stepTriggered} 步偶发触发（累计 ${f.occurrences} 次），自动最小回放未稳定复现，按降噪规则定性为「偶发观察」留档备查。`,
        repro: {
          preconditions: `打开起始页 ${new URL(entryUrl).pathname}（确定性种子 seed=${seed}，严格只读模式）`,
          steps: f.replaySteps
        }
      })
      b.event('reproduce', { caseId: f.id, outcome: f.reproduced ? 'yes' : 'no' })
      if (!f.reproduced) b.event('triage', { caseId: f.id, category: 'suspected' })
    }
  }
  b.finish('complete')

  return {
    run: b.data.run,
    output: 'runs/' + b.data.run,
    project, task, seed,
    guardMode: CHAOS_DEFAULTS.guardMode,
    personas: personaList,
    stepsExecuted: trace.length,
    stopReason,
    fencePullbacks,
    blockedWrites,
    telemetry,
    shotFailures,
    findingsCount: findings.length,
    confirmedBugs: findings.filter(f => f.reproduced).length,
    observations: findings.filter(f => !f.reproduced).length
  }
}
