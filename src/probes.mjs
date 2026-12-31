import { requireInput } from './config.mjs'

// 1. 标准脱敏边界输入字典（供 S3 边界规划与 S4 执行直接引用）
export const BOUNDARY_PACKS = {
  text: [
    { id: 'TXT-EMPTY', label: '空字符串', value: '', focus: '必填校验与空态提示' },
    { id: 'TXT-SPACES', label: '纯空白字符', value: '   ', focus: 'trim 后是否绕过必填校验' },
    { id: 'TXT-TRIM', label: '首尾含空格', value: '  SAMPLE-001  ', focus: '查询是否自动去空格或按原串匹配' },
    { id: 'TXT-SINGLE', label: '最小长度 1 字符', value: 'A', focus: '下界长度放行' },
    { id: 'TXT-LONG-256', label: '超长 256 字符', value: 'A'.repeat(256), focus: '长度上限拦截与表格撑爆检测' },
    { id: 'TXT-EMOJI', label: 'Emoji 与生僻字', value: '测试😀𠀀条目', focus: 'UTF-8MB4 编码与前端截断安全' },
    { id: 'TXT-HTML', label: 'HTML 转义探测', value: '<b data-x="1">probe</b>', focus: '纯文本转义防页面结构破坏' },
    { id: 'TXT-SPECIAL', label: '特殊查询符号', value: "%_\\'\"/\\?#&", focus: '模糊查询通配符与转义安全' }
  ],
  number: [
    { id: 'NUM-ZERO', label: '零值 0', value: '0', focus: '除零、免费与边界放行' },
    { id: 'NUM-NEG', label: '负数 -1', value: '-1', focus: '非负数量/金额校验' },
    { id: 'NUM-TINY', label: '最小正小数 0.01', value: '0.01', focus: '分位精度处理' },
    { id: 'NUM-PRECISION', label: '浮点精度尾差', value: '0.10', focus: '分摊合计与四舍五入尾差核对' },
    { id: 'NUM-HUGE', label: '超大数值', value: '999999999999', focus: '整数溢出与金额上限拦截' },
    { id: 'NUM-NON', label: '非数字混入', value: '12abc', focus: '类型校验与输入过滤' }
  ],
  date: [
    { id: 'DATE-LEAP', label: '闰年 2 月 29 日', value: '2024-02-29', focus: '闰年日期合法性' },
    { id: 'DATE-MONTH-END', label: '月末 31 日', value: '2026-01-31', focus: '跨月计算不跳月' },
    { id: 'DATE-YEAR-CROSS', label: '跨年区间', value: '2025-12-31 ~ 2026-01-01', focus: '跨年统计与排序正确性' },
    { id: 'DATE-REVERSE', label: '结束早于开始', value: '2026-12-31 ~ 2026-01-01', focus: '起止时间先后拦截' }
  ],
  pagination: [
    { id: 'PAGE-ZERO', label: '页码为 0 或负数', value: 0, focus: '非正页码容错回落至第 1 页' },
    { id: 'PAGE-OVER', label: '超出最大页数', value: 99999, focus: '越界页码返回空态而非报错 500' },
    { id: 'PAGE-RESET', label: '末页切条件后仅剩 1 页', value: 'page=5 -> narrow-filter', focus: '重新筛选须重置页码到第 1 页' },
    { id: 'PAGE-EMPTY-BATCH', label: '空列表触发全选/批量操作', value: 'empty-select-all', focus: '空列表操作不报 JS 异常' }
  ]
}

export const UI_INTERACTION_CHECKLIST = [
  { id: 'UI-01', title: '弹窗/抽屉开关与遮罩清理', check: '打开再关闭后遮罩层彻底消失，底层按钮恢复可点' },
  { id: 'UI-02', title: '表单必填与实时校验反馈', check: '空提交或非法格式给出明确中文提示，聚焦首个错误项' },
  { id: 'UI-03', title: '提交/查询防连点与禁用态', check: '请求进行中按钮置灰或防抖，结束后恢复可点击' },
  { id: 'UI-04', title: '筛选重置与状态清理', check: '点击重置同时清空条件并刷新列表，无旧结果残留' },
  { id: 'UI-05', title: '刷新与浏览器后退状态一致', check: '刷新页面不白屏不 404，后退不残留失效弹框' },
  { id: 'UI-06', title: '键盘回车与焦点可达性', check: '搜索框按回车触发查询，不绕过禁用校验' },
  { id: 'UI-07', title: '布局零溢出与按钮无遮挡', check: '当前视口无横向滚动溢出，核心操作按钮不被浮层挡住' }
]

export function getBoundaryPack(type) {
  if (!type) return BOUNDARY_PACKS
  requireInput(Object.hasOwn(BOUNDARY_PACKS, type), '未知边界类型，可选：' + Object.keys(BOUNDARY_PACKS).join('、'))
  return { [type]: BOUNDARY_PACKS[type] }
}

// 2. 轻量页面加载耗时基线（浏览器原生 Performance API，单用户交互级中位数采样，零并发压测）
export const PERF_COLLECTOR_SCRIPT = `(() => {
  const nav = performance.getEntriesByType('navigation')[0]
  const paints = performance.getEntriesByType('paint') || []
  const fcp = paints.find(p => p.name === 'first-contentful-paint') || paints.find(p => p.name === 'first-paint')
  const resources = (performance.getEntriesByType('resource') || [])
    .filter(r => r.initiatorType === 'fetch' || r.initiatorType === 'xmlhttprequest')
    .map(r => {
      let path = r.name
      try { const u = new URL(r.name); path = u.pathname } catch {}
      return { path, ms: Math.round(r.duration) }
    })
    .sort((a, b) => b.ms - a.ms)
  const round = v => Number.isFinite(v) && v >= 0 ? Math.round(v) : null
  return {
    ttfbMs: nav ? round(nav.responseStart - nav.requestStart) : null,
    firstPaintMs: fcp ? round(fcp.startTime) : null,
    domReadyMs: nav ? round(nav.domContentLoadedEventEnd) : null,
    loadMs: nav ? round(nav.loadEventEnd || nav.duration) : null,
    apiCount: resources.length,
    apiSlowestMs: resources[0]?.ms ?? 0,
    slowApis: resources.slice(0, 5)
  }
})()`

export function median(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!nums.length) return null
  const mid = Math.floor(nums.length / 2)
  return nums.length % 2 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2)
}

export function aggregatePerfSamples(samples) {
  requireInput(Array.isArray(samples) && samples.length > 0, '性能采样数组不能为空')
  const ttfbMs = median(samples.map(s => s?.ttfbMs))
  const firstPaintMs = median(samples.map(s => s?.firstPaintMs))
  const domReadyMs = median(samples.map(s => s?.domReadyMs))
  const loadMs = median(samples.map(s => s?.loadMs))
  const apiSlowestMs = median(samples.map(s => s?.apiSlowestMs))
  const slowestSeen = samples.flatMap(s => Array.isArray(s?.slowApis) ? s.slowApis : [])
    .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))
  const dedupSlow = []
  const seen = new Set()
  for (const r of slowestSeen) {
    if (!r?.path || seen.has(r.path)) continue
    seen.add(r.path)
    dedupSlow.push({ path: String(r.path).split('?')[0], ms: Math.round(r.ms ?? 0) })
    if (dedupSlow.length >= 5) break
  }
  return {
    samples: samples.length,
    ...(ttfbMs !== null ? { ttfbMs } : {}),
    ...(firstPaintMs !== null ? { firstPaintMs } : {}),
    ...(domReadyMs !== null ? { domReadyMs } : {}),
    ...(loadMs !== null ? { loadMs } : {}),
    ...(apiSlowestMs !== null ? { apiSlowestMs } : {}),
    ...(dedupSlow.length ? { slowApis: dedupSlow } : {})
  }
}

export function evaluatePerfMetrics(metrics, budget = null) {
  const m = metrics || {}
  const b = budget || {}
  const violations = []
  const checks = [
    ['firstPaintMs', 'first_paint_ms', '首屏绘制'],
    ['domReadyMs', 'dom_ready_ms', 'DOM 就绪'],
    ['loadMs', 'load_ms', '整页加载'],
    ['apiSlowestMs', 'api_ms', '最慢页面接口']
  ]
  for (const [mKey, bKey, label] of checks) {
    if (typeof m[mKey] === 'number' && typeof b[bKey] === 'number' && m[mKey] > b[bKey]) {
      violations.push(`${label}中位耗时 ${m[mKey]} ms 超过预算阈值 ${b[bKey]} ms`)
    }
  }
  const parts = []
  if (typeof m.domReadyMs === 'number') parts.push(`DOM就绪 ${m.domReadyMs}ms`)
  if (typeof m.loadMs === 'number') parts.push(`整页加载 ${m.loadMs}ms`)
  if (typeof m.firstPaintMs === 'number') parts.push(`首屏 ${m.firstPaintMs}ms`)
  if (typeof m.apiSlowestMs === 'number' && m.apiSlowestMs > 0) parts.push(`最慢接口 ${m.apiSlowestMs}ms`)
  return {
    ok: violations.length === 0,
    metrics: m,
    violations,
    summary: parts.join('，') || '无页面性能指标'
  }
}

export async function collectPagePerf(page, { samples = 3, reload = null, budget = null } = {}) {
  const n = Math.max(1, Math.min(7, Number(samples) || 1))
  const raw = []
  for (let i = 0; i < n; i++) {
    if (i > 0 && typeof reload === 'function') await reload(page)
    const entry = await page.evaluate(PERF_COLLECTOR_SCRIPT)
    raw.push(entry)
  }
  const agg = aggregatePerfSamples(raw)
  return evaluatePerfMetrics(agg, budget)
}

// 3. UI 交互健康探针（检测白屏、横向溢出、元素裁切/遮挡、持久化 loading 与致命运行时错误）
export const UI_HEALTH_SCRIPT = `(() => {
  const textLen = (document.body?.innerText || '').trim().length
  const mediaCount = document.querySelectorAll('img,canvas,svg,table,input,button').length
  const innerWidth = window.innerWidth || 0
  const scrollWidth = Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0)
  const horizontalOverflowPx = Math.max(0, scrollWidth - innerWidth)
  const clippedControls = []
  for (const el of document.querySelectorAll('button,a,input,select,[role="button"]')) {
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue
    const r = el.getBoundingClientRect()
    if (r.width < 4 || r.height < 4) continue
    if (r.right > innerWidth + 4 && r.left < innerWidth) {
      clippedControls.push((el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 32))
    }
    if (clippedControls.length >= 5) break
  }
  const spinners = document.querySelectorAll('[aria-busy="true"],.el-loading-mask,.ant-spin-spinning,.loading-mask').length
  return {
    blankScreen: textLen < 5 && mediaCount === 0,
    textLen,
    innerWidth,
    scrollWidth,
    horizontalOverflowPx,
    clippedControls,
    activeLoadings: spinners
  }
})()`

// 纯函数评估页面快照 + 运行期错误哨兵，严格分级：致命硬伤触发 fail，普通 warning 不造噪音；按原子类型和异常名称产出稳定 signature
export function evaluateUiHealth(snapshot, { pageErrors = [], consoleErrors = [], serverErrors = [], warnings = [], overflowTolerancePx = 2 } = {}) {
  const snap = snapshot || {}
  const fatal = []
  const issues = []
  const minor = [...warnings]

  if (snap.blankScreen) {
    const label = '页面出现白屏或主内容区为空'
    fatal.push(label)
    issues.push({ type: 'blank_screen', signature: 'blank_screen', label, count: 1 })
  }
  if ((snap.horizontalOverflowPx ?? 0) > overflowTolerancePx) {
    const label = `页面发生横向布局溢出（超出视口 ${snap.horizontalOverflowPx}px）`
    fatal.push(label)
    issues.push({ type: 'horizontal_overflow', signature: 'horizontal_overflow', label, count: 1, overflowPx: snap.horizontalOverflowPx })
  }
  if (Array.isArray(snap.clippedControls) && snap.clippedControls.length) {
    const sorted = [...snap.clippedControls].sort()
    const label = `发现 ${snap.clippedControls.length} 个交互控件超出右边界被裁切：${snap.clippedControls.join('、')}`
    fatal.push(label)
    issues.push({ type: 'clipped_controls', signature: 'clip:' + sorted.join(','), label, count: snap.clippedControls.length })
  }
  if (Array.isArray(pageErrors) && pageErrors.length) {
    const byName = new Map()
    for (const e of pageErrors) {
      const name = String(e?.name || 'Error').trim() || 'Error'
      byName.set(name, (byName.get(name) || 0) + 1)
    }
    const names = [...byName.keys()]
    fatal.push(`捕获 ${pageErrors.length} 条未处理 JS 运行时异常（pageerror：${names.join('、')}）`)
    for (const [name, cnt] of byName.entries()) {
      issues.push({
        type: 'pageerror',
        signature: 'pageerror:' + name,
        errorName: name,
        label: `未处理 JS 运行时异常 ${name}（单步捕获 ${cnt} 次）`,
        count: cnt
      })
    }
  }
  if (Array.isArray(serverErrors) && serverErrors.length) {
    const byEp = new Map()
    for (const s of serverErrors) {
      const key = `${s?.status ?? 500}:${s?.path || 'unknown'}`
      byEp.set(key, (byEp.get(key) || 0) + 1)
    }
    fatal.push(`发现 ${serverErrors.length} 个服务端 5xx 错误响应（${[...byEp.keys()].join('、')}）`)
    for (const [key, cnt] of byEp.entries()) {
      issues.push({
        type: 'server_5xx',
        signature: 'server5xx:' + key,
        label: `服务端 ${key} 错误响应（单步捕获 ${cnt} 次）`,
        count: cnt
      })
    }
  }
  if (Array.isArray(consoleErrors) && consoleErrors.length) {
    const label = `控制台捕获 ${consoleErrors.length} 条 error 级错误`
    fatal.push(label)
    issues.push({ type: 'console_error', signature: 'console_error', label, count: consoleErrors.length })
  }
  if ((snap.activeLoadings ?? 0) > 0) {
    minor.push(`当前页面仍有 ${snap.activeLoadings} 处可见 loading 遮罩，请确认是否滞留卡死`)
  }

  return {
    ok: fatal.length === 0,
    fatal,
    issues,
    minor,
    metrics: {
      blankScreen: !!snap.blankScreen,
      horizontalOverflowPx: snap.horizontalOverflowPx ?? 0,
      clippedCount: snap.clippedControls?.length ?? 0,
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length,
      serverErrorCount: serverErrors.length
    },
    summary: fatal.length
      ? 'UI 健康探针发现 ' + fatal.length + ' 项硬伤：' + fatal.join('；')
      : '页面无白屏、无横向溢出、无 JS/5xx 致命异常' + (minor.length ? '（附 ' + minor.length + ' 条提醒）' : '')
  }
}

export async function inspectUiHealth(page, runtimeSignals = {}) {
  const snapshot = await page.evaluate(UI_HEALTH_SCRIPT)
  return evaluateUiHealth(snapshot, runtimeSignals)
}

// 轻量运行期错误哨兵（兼容具备 page.on 的受控页面对象；未来 V1.6 暴力探索直接复用）
export function attachErrorSentinel(page, { ignorePatterns = [] } = {}) {
  const pageErrors = [], consoleErrors = [], serverErrors = [], warnings = []
  const shouldIgnore = text => ignorePatterns.some(p => (p instanceof RegExp ? p.test(text) : String(text).includes(String(p))))
  if (typeof page?.on === 'function') {
    page.on('pageerror', err => {
      const name = String(err?.name || 'Error')
      if (!shouldIgnore(name)) pageErrors.push({ name, at: new Date().toISOString() })
    })
    page.on('console', msg => {
      const type = typeof msg?.type === 'function' ? msg.type() : msg?.type
      const txt = typeof msg?.text === 'function' ? msg.text() : String(msg?.text || '')
      if (shouldIgnore(txt)) return
      if (type === 'error') consoleErrors.push({ type: 'error', length: txt.length, at: new Date().toISOString() })
      else if (type === 'warning') warnings.push('控制台存在 warning（非阻塞）')
    })
    page.on('response', res => {
      const status = typeof res?.status === 'function' ? res.status() : res?.status
      if (typeof status === 'number' && status >= 500) {
        let path = 'unknown'
        try { path = new URL(typeof res.url === 'function' ? res.url() : res.url).pathname } catch {}
        serverErrors.push({ status, path, at: new Date().toISOString() })
      }
    })
  }
  return {
    getSignals: () => ({ pageErrors: [...pageErrors], consoleErrors: [...consoleErrors], serverErrors: [...serverErrors], warnings: [...warnings] }),
    clear: () => { pageErrors.length = 0; consoleErrors.length = 0; serverErrors.length = 0; warnings.length = 0 }
  }
}
