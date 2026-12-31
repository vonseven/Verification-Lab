import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { ROOT, inspect, requireInput } from '../src/config.mjs'
import { loadTrial, compare, summarizeSingle } from '../src/results.mjs'
import { activity, classifyError, logFrameworkError } from '../src/activity.mjs'
import { publishToReports } from '../src/workspace-files.mjs'
import { workOnly } from '../src/status.mjs'
import { checkpoint } from '../src/handoff.mjs'

workOnly()
const rawArgs = process.argv.slice(2)
const singleMode = rawArgs[0] === '--single'
const runArgs = singleMode ? rawArgs.slice(1) : rawArgs
const started = performance.now()
let first = null
let reportLogged = false
function logReport(outcome, err) {
  if (reportLogged) return
  reportLogged = true
  const proj = first?.data?.project || 'workspace'
  const tsk = first?.data?.task || 'all'
  const extra = outcome === 'rejected' && err ? { errorKind: classifyError(err) } : {}
  try { activity(proj, tsk, { type: 'phase', operation: 'report', outcome, ...extra, ms: Math.round(performance.now() - started) }) } catch {}
  if (outcome === 'rejected' && err) logFrameworkError('report', err)
}
process.once('uncaughtException', err => {
  logReport('rejected', err)
  console.error(err?.message || String(err))
  process.exit(1)
})
requireInput(singleMode ? runArgs.length === 1 : runArgs.length === 2,
  '用法：node scripts/report.mjs <首轮批次> <复跑批次>  或  node scripts/report.mjs --single <走查批次>')

first = loadTrial(runArgs[0])

const r = singleMode ? summarizeSingle(first) : compare(first, loadTrial(runArgs[1]))
const { totals: t, repeatTotals: q, cases, runs, issues, envBlocks = [], dataMutations = [] } = r
const isSingle = r.mode === 'single_walkthrough' || r.mode === 'single_api' || r.mode === 'single_chaos'
const isApiMode = r.mode === 'single_api' || runs[0]?.context?.mode === 'api'
const isChaosMode = r.mode === 'single_chaos' || runs[0]?.context?.mode === 'chaos'
const dir = mkdtempSync(join(inspect(ROOT, ['runs'], false, true), 'review-'))
const write = (file, content) => writeFileSync(join(dir, file), content, { flag: 'wx' })
const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>','&gt;').replaceAll('"', '&quot;')
const cell = s => esc(s).replaceAll('|', '&#124;').replace(/\r?\n/g, ' ')
const fmt = s => new Date(s).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
const file = (i, path) => '../' + runs[i].id + '/' + path
const assets = c => [...(c.shots || []).map(p => [0, p]), ...(c.repeatShots || []).map(p => [1, p])]
const href = (c, i) => assets(c).filter(([j]) => j === i).map(([j, p], k) => '[' + (j ? '复跑' : '首轮') + (k + 1) + '](' + file(j, p) + ')').join(' ')

const bugsCount = issues.filter(x => x.verdict === 'bug').length
const diffConfirmCount = issues.filter(x => x.verdict !== 'bug').length
const inputs = runs.map((g, i) => [
  isSingle ? '阶段走查' : (i ? '复跑' : '首轮'),
  fmt(g.start),
  Math.max(0, Math.round((Date.parse(g.end) - Date.parse(g.start)) / 1000)) + ' 秒',
  (g.network?.reads?.length ?? 0) + ' 次查询，' + (g.network?.reads?.filter(x => x.ok).length ?? 0) + ' 次成功',
  (g.network?.blocked?.length ?? 0) + ' 条非探针拦截',
  g.screens + ' 张截图'
])

let note
if (isSingle) {
  note = issues.length
    ? '【阶段性单轮走查报告】已核实 ' + t.executed + ' 条，发现已确认 Bug ' + bugsCount + ' 项、差异待确认 ' + diffConfirmCount + ' 项，请优先按下方详情核对与提单。'
    : '【阶段性单轮走查报告】已核实 ' + t.executed + ' 条，本轮未发现差异；尚未做同设计同构建二次复跑，不作正式回归结论。'
} else {
  note = t.pass === t.executed && t.executed > 0 && r.stable === t.executed && q.executed === t.executed && !issues.length
    ? '两轮已执行项全部通过，未发现可报告的业务缺陷。'
    : '存在已确认 Bug（' + bugsCount + ' 项）或待确认差异（' + diffConfirmCount + ' 项），请逐项查看下方详情与复现步骤。'
}
const conclusion = note + (t.blocked + t.missed + t.pending ? ' 尚有未覆盖项，不作全范围通过结论。' : '')
const scope = (r.scope || []).join('、')
const context = runs[0].context ?? {}
const isSynthetic = runs.some(g => g.context?.synthetic === true || g.context?.browserTool === 'fixture')
const env = [r.project, '需求基线 ' + r.baseline, '部署构建 ' + r.build, context.browserTool, context.browser, context.screen?.join(' × '), context.script].filter(Boolean).join('  /  ')
const modeBanner = isSynthetic
  ? '离线合成对照'
  : isChaosMode
    ? '受控人格暴力探索（严格只读 · seed ' + (context.seed ?? '—') + '）'
    : isApiMode
      ? (isSingle ? '单轮独立接口验收' : '双轮独立接口回归')
      : (isSingle ? '阶段性单轮走查（非双轮回归）' : '双轮只读业务验证')
const modeLimit = isSynthetic
  ? '本报告基于本机离线合成历史记录生成（无真实浏览器或登录标签页参与），附件仅用于核对引用与完整性，不代表实际页面或业务验证结果。'
  : isChaosMode
    ? '本报告为严格只读受控人格暴力探索结果（DOM 危险按钮跳过 + 网络层写拦截，零污染测试库）；触发异常均经最近 ' + (context.replayWindow ?? 5) + ' 步最小窗口自动回放定性，不替代业务规则验收。'
    : isApiMode
      ? (isSingle ? '本报告为单轮独立接口契约与边界验收结果，未经二次独立复跑核验；接口认证凭据已脱敏，不落盘。' : '本报告为同设计同构建双轮独立接口回归结果；接口认证凭据已脱敏，不落盘。')
      : isSingle
        ? '本报告为单轮阶段性交互走查结果，未经二次独立复跑核验；确认 Bug 已附复现步骤，差异项需与业务/产品确认口径。'
        : '在已登录标签页执行。仅核对本页 HTTP(S) 请求。脱敏截图遮挡业务内容，字段比对在遮挡前完成。'
const limits = [
  '执行范围为 ' + scope + '。页面与本次查询响应交叉核对，仍需独立资料验证上游业务事实。',
  '前端文件名仅用于区分批次，不能证明部署与需求版本对应。',
  modeLimit,
  ...(r.exclusions || [])
]
const mdTable = (head, rows) => ['| ' + head.join(' | ') + ' |', '| ' + head.map(() => '---').join(' | ') + ' |', ...rows.map(x => '| ' + x.join(' | ') + ' |')].join('\n')

function buildTicketText(x) {
  const lines = [
    '【' + x.category + ' · ' + x.kind + '】' + x.title + '（' + x.id + ' / ' + x.rule + '）',
    '严重度：' + x.severity,
    '所在页面：' + x.page,
    '需求依据：' + x.basisRef,
    '应该是什么样（预期）：' + x.expectedPlain,
    '页面上现在是什么样（实际）：' + x.actualPlain,
    ...(isSingle ? [] : ['复跑观测：' + x.repeat]),
    '为什么算差异（判定说明）：' + x.reason,
    '复现前置条件：' + x.setup,
    '复现步骤：',
    ...(x.steps || []).map((s, i) => '  ' + (i + 1) + '. ' + s)
  ]
  return lines.join('\n')
}

const issueIndexRows = issues.map(x => [
  x.id, x.category, cell(x.kind), cell(x.page), x.rule, cell(x.title + '：' + x.reason.slice(0, 72))
])

// 1. 缺陷清单.md —— 极易阅读：顶部总览 + 索引表 + 逐条“在哪/依据/应该/实际/判定/复现/证据”
const defects = [
  '# ' + r.title + ' · 差异与缺陷清单', '',
  conclusion, '',
  '共登记 **' + issues.length + ' 项**（其中 **已确认 Bug ' + bugsCount + ' 项**，**差异待确认/观察 ' + diffConfirmCount + ' 项**）。环境不具备/阻塞项、需求待确认项单列，不混入业务缺陷。', ''
]
if (issues.length) {
  defects.push('## 快速索引（按所在页面定位）', '', mdTable(['编号', '定性', '问题分类', '所在页面', '规则', '一句话说明'], issueIndexRows), '')
  for (const x of issues) {
    const evLinks = [href(x, 0), href(x, 1)].filter(Boolean).join(' ') || '无截图附件（页面观察记录）'
    defects.push(
      '## ' + x.id + '　[' + x.category + ' · ' + x.kind + '] ' + x.title, '',
      '- **定性与严重度**：' + x.category + ' ｜ 严重度：' + x.severity + ' ｜ 用例：' + x.case + ' ｜ 规则：' + x.rule + ' ｜ 范围：' + scope,
      '- **在哪（所在页面）**：' + x.page,
      '- **需求依据（预期出处）**：' + x.basisRef,
      '- **应该是什么样（预期）**：' + x.expectedPlain,
      '- **页面上现在是什么样（实际）**：' + x.actualPlain,
      ...(isSingle ? [] : ['- **复跑观测**：' + x.repeat]),
      '- **为什么算差异（判定说明）**：' + x.reason,
      '- **复现状态**：' + x.reproduction,
      '- **如何复现**：',
      '  - 前置条件：' + x.setup,
      ...(x.steps || []).map((s, i) => '  ' + (i + 1) + '. ' + s),
      '- **核实证据**：' + (evLinks || (x.noScreenshotReason ? '无截图（原因：' + x.noScreenshotReason + '）' : '无截图附件（页面观察记录）')), ''
    )
  }
} else {
  defects.push('本次执行未发现差异或 Bug 候选。', '')
}
defects.push('[测试报告](测试报告.md) · [交互报告](报告.html) · [结构化结果](result.json)')
write('缺陷清单.md', defects.join('\n'))

write('result.json', JSON.stringify({ ...r, conclusion, limits }, null, 2))

// 2. 测试报告.md
const md = [
  '# ' + r.title, '', conclusion, '', modeBanner + ' ｜ ' + env, '',
  isSingle
    ? '计划 ' + t.total + ' 条，本轮执行 ' + t.executed + ' 条，通过 ' + t.pass + ' 条，问题合计 ' + t.difference + ' 条（已确认 Bug ' + bugsCount + ' 项、差异待确认 ' + diffConfirmCount + ' 项）。'
    : '计划 ' + t.total + ' 条，首轮执行 ' + t.executed + ' 条，通过 ' + t.pass + ' 条，差异 ' + t.difference + ' 条（已确认 Bug ' + bugsCount + ' 项）。复跑通过 ' + q.pass + ' 条，两轮状态一致 ' + r.stable + ' 条。',
  '计划阻塞 ' + t.blocked + ' 条（其中 P0 共 ' + t.p0Blocked + ' 条），实测环境阻塞 ' + (t.envBlocked ?? 0) + ' 条，待确认 ' + t.pending + ' 条，其他未执行 ' + t.missed + ' 条。', '',
  '[交互报告](报告.html) · [差异与缺陷清单](缺陷清单.md) · [结构化结果](result.json) · [计划快照](' + file(0, 'plan.json') + ')', ''
]
if (issues.length) {
  md.push('## 差异与确认 Bug 速览（详情与复现见 [差异与缺陷清单](缺陷清单.md)）', '',
    mdTable(['编号', '定性', '问题分类', '所在页面', '规则', '一句话说明'], issueIndexRows), '')
}
md.push('## 运行记录（北京时间）', '', mdTable(['批次', '开始时间', '时长', '只读请求', '拦截', '证据'], inputs), '',
  ...runs.map((g, i) => '- [' + (isSingle ? '阶段走查' : (i ? '复跑' : '首轮')) + '观测、截图摘要及脱敏记录](' + file(i, 'observations.json') + ')'), '')
if (envBlocks.length) {
  md.push('## 环境不具备 / 外部阻塞（与业务缺陷分离）', '',
    mdTable(['阻塞类别', '说明', '受影响用例/范围'], envBlocks.map(b => [cell(b.category), cell(b.reason), cell((b.cases || []).join('、') || b.impact || '—')])), '')
}
if (dataMutations.length) {
  md.push('## 测试数据变动与还原台账', '',
    mdTable(['动作', '模块', '脱敏摘要', '是否已还原', '清理说明'], dataMutations.map(m => [cell(m.action), cell(m.module || '—'), cell(m.summary), m.restored ? '已还原' : '仍留存测试环境', cell(m.cleanup || '—')])), '')
}
const perfRows = cases.filter(c => c.metrics && ['loadMs', 'domReadyMs', 'firstPaintMs', 'ttfbMs', 'apiSlowestMs', 'ms'].some(k => typeof c.metrics[k] === 'number'))
if (perfRows.length) {
  md.push('## 页面与接口耗时基线', '',
    mdTable(['用例', '场景 / 页面', '整页/接口耗时(ms)', 'DOM就绪(ms)', '首屏(ms)', '最慢子接口(ms)', 'HTTP'],
      perfRows.map(c => [
        c.id, cell(c.detail?.page || c.page || c.title),
        c.metrics.loadMs ?? c.metrics.ms ?? '—',
        c.metrics.domReadyMs ?? '—',
        c.metrics.firstPaintMs ?? '—',
        c.metrics.apiSlowestMs ?? '—',
        c.metrics.http ?? '—'
      ])), '')
}
const pendingCases = cases.filter(x => !x.outcome)
md.push('## 待补条件（未执行 / 阻塞 / 待确认）', '',
  pendingCases.length
    ? mdTable(['用例', '优先级', '状态', '所在页面', '缺少条件'], pendingCases.map(c => [c.id, c.priority, c.state, cell(c.page || '—'), cell(c.actual)]))
    : '无待补条件。', '')
const executedCases = cases.filter(x => x.outcome)
md.push('## 已执行用例', '',
  executedCases.length
    ? mdTable(['用例', '所在页面', '场景', '规则', isSingle ? '本轮结果' : '首轮 / 复跑', '实际观测', '证据'], executedCases.map(c => [
        c.id, cell(c.detail?.page || c.page || '—'), cell(c.title), c.rule,
        isSingle ? c.state : (c.state + ' / ' + c.repeat), cell(c.detail?.actualPlain || c.actual), [href(c, 0), href(c, 1)].filter(Boolean).join(' ') || '—'
      ]))
    : '暂无已执行用例。', '')
md.push('## 需求映射', '', mdTable(['需求', '依据', '已执行 / 设计', '通过'], r.coverage.map(x => [x.rule, cell(x.basis), x.executed + ' / ' + x.total, x.passed])),
  '', '分母为计划内用例，不表示完整业务需求验收比例。', '', '## 适用边界', '', ...limits.map(x => '- ' + x))
write('测试报告.md', md.join('\n'))

// 3. 报告.html —— 首屏差异/Bug 专区 + 左右预期/实际对照卡 + 一键复制提单 + 清晰筛选
const issueByCase = new Map(issues.map(x => [x.case, x]))
const shotAlt = isSynthetic ? '离线合成占位附件' : '脱敏实测截图'

const issueCardsHtml = issues.map(x => {
  const isBug = x.verdict === 'bug'
  const photos = [...(x.shots || []).map(p => [0, p]), ...(x.repeatShots || []).map(p => [1, p])]
    .map(([i, path]) => '<a class="shot" href="' + file(i, path) + '" target="_blank"><img loading="lazy" alt="' + shotAlt + '" src="' + file(i, path) + '"><span>' + (isSingle ? '走查' : (i ? '复跑' : '首轮')) + ' · ' + esc(path.slice(9, -4)) + '</span></a>').join('')
  const ticket = buildTicketText(x)
  return '<article id="' + esc(x.id) + '" class="issue-card ' + (isBug ? 'is-bug' : 'is-diff') + '">' +
    '<div class="issue-head"><div><span class="badge ' + (isBug ? 'badge-bug' : 'badge-diff') + '">' + esc(x.category) + '</span>' +
    '<span class="badge badge-kind">' + esc(x.kind) + '</span>' +
    '<span class="badge badge-sev">严重度：' + esc(x.severity) + '</span>' +
    '<strong>' + esc(x.id) + '　' + esc(x.title) + '</strong></div>' +
    '<button type="button" class="copy-btn" data-copy="' + esc(ticket) + '">复制提单文本</button></div>' +
    '<div class="meta-bar"><span><b>在哪：</b>' + esc(x.page) + '</span><span><b>规则：</b>' + esc(x.rule) + '（用例 ' + esc(x.case) + '）</span><span><b>需求依据：</b>' + esc(x.basisRef) + '</span></div>' +
    '<div class="compare-grid">' +
    '<div class="box box-exp"><h4>应该是什么样（预期）</h4><p>' + esc(x.expectedPlain) + '</p></div>' +
    '<div class="box box-act"><h4>页面上现在是什么样（实际）</h4><p>' + esc(x.actualPlain) + '</p>' + (isSingle ? '' : '<p class="sub"><b>复跑观测：</b>' + esc(x.repeat) + '</p>') + '</div>' +
    '</div>' +
    '<div class="box box-why"><h4>为什么算差异（判定说明）</h4><p>' + esc(x.reason) + '</p><p class="sub"><b>复现状态：</b>' + esc(x.reproduction) + '</p></div>' +
    '<div class="box box-repro"><h4>如何复现</h4><p><b>前置条件：</b>' + esc(x.setup) + '</p><ol>' + (x.steps || []).map(s => '<li>' + esc(s) + '</li>').join('') + '</ol></div>' +
    (photos ? '<div class="gallery">' + photos + '</div>' : '<p class="sub">' + esc(x.noScreenshotReason ? '无截图附件（原因：' + x.noScreenshotReason + '）' : '无截图附件（页面交互观察记录）') + '</p>') +
    '</article>'
}).join('')

const issueTableHtml = issues.length ? (
  '<table class="idx-table"><thead><tr><th>编号</th><th>定性</th><th>分类</th><th>所在页面</th><th>规则</th><th>一句话问题</th></tr></thead><tbody>' +
  issues.map(x => '<tr><td><a href="#' + esc(x.id) + '">' + esc(x.id) + '</a></td><td><span class="badge ' + (x.verdict === 'bug' ? 'badge-bug' : 'badge-diff') + '">' + esc(x.category) + '</span></td><td>' + esc(x.kind) + '</td><td>' + esc(x.page) + '</td><td><code>' + esc(x.rule) + '</code></td><td><a href="#' + esc(x.id) + '">' + esc(x.title) + '</a></td></tr>').join('') +
  '</tbody></table>'
) : '<p class="ok-banner">本次运行未发现差异或 Bug 候选。</p>'

const envBlockHtml = envBlocks.length ? (
  '<h2>环境不具备 / 外部阻塞（与业务缺陷区分）</h2><table class="idx-table"><thead><tr><th>阻塞类别</th><th>说明</th><th>受影响范围</th></tr></thead><tbody>' +
  envBlocks.map(b => '<tr><td><b>' + esc(b.category) + '</b></td><td>' + esc(b.reason) + '</td><td>' + esc((b.cases || []).join('、') || b.impact || '—') + '</td></tr>').join('') +
  '</tbody></table>'
) : ''

const mutHtml = dataMutations.length ? (
  '<h2>测试数据变动与还原台账</h2><table class="idx-table"><thead><tr><th>动作</th><th>模块</th><th>脱敏摘要</th><th>状态</th><th>清理说明</th></tr></thead><tbody>' +
  dataMutations.map(m => '<tr><td>' + esc(m.action) + '</td><td>' + esc(m.module || '—') + '</td><td>' + esc(m.summary) + '</td><td><span class="badge ' + (m.restored ? 'badge-ok' : 'badge-diff') + '">' + (m.restored ? '已还原' : '仍留存测试环境') + '</span></td><td>' + esc(m.cleanup || '—') + '</td></tr>').join('') +
  '</tbody></table>'
) : ''

const perfHtml = perfRows.length
  ? '<h2>页面与接口耗时基线</h2><table class="idx-table"><thead><tr><th>用例</th><th>场景 / 页面</th><th>整页/接口耗时 (ms)</th><th>DOM 就绪 (ms)</th><th>首屏 (ms)</th><th>最慢子接口 (ms)</th><th>HTTP</th></tr></thead><tbody>' +
    perfRows.map(c => '<tr><td><code>' + esc(c.id) + '</code></td><td>' + esc(c.detail?.page || c.page || c.title) + '</td><td>' + esc(c.metrics.loadMs ?? c.metrics.ms ?? '—') + '</td><td>' + esc(c.metrics.domReadyMs ?? '—') + '</td><td>' + esc(c.metrics.firstPaintMs ?? '—') + '</td><td>' + esc(c.metrics.apiSlowestMs ?? '—') + '</td><td>' + esc(c.metrics.http ?? '—') + '</td></tr>').join('') + '</tbody></table>'
  : ''

const htmlRows = cases.map(c => {
  const issue = issueByCase.get(c.id)
  const bucket = issue ? 'issue' : (c.state === '通过' && (isSingle || c.consistent) ? 'ok' : 'hold')
  const statusCls = bucket === 'ok' ? 'ok' : bucket === 'issue' ? 'review' : 'hold'
  const pageText = issue?.page || c.detail?.page || c.page || ''
  const issueMeta = issue ? '<p class="inline-meta"><b>差异登记：</b><a href="#' + esc(issue.id) + '">' + esc(issue.id) + '</a> · ' + esc(issue.category) + ' · 严重度：' + esc(issue.severity) + ' · ' + esc(issue.reason) + '</p>' : ''
  const photos = assets(c).map(([i, path]) => '<a class="shot" href="' + file(i, path) + '" target="_blank"><img loading="lazy" alt="' + shotAlt + '" src="' + file(i, path) + '"><span>' + (isSingle ? '走查' : (i ? '复跑' : '首轮')) + ' · ' + esc(path.slice(9, -4)) + '</span></a>').join('')
  return '<details class="case-row ' + statusCls + '" data-bucket="' + bucket + '"><summary><span>' + esc(c.id) + ' · ' + esc(c.priority) + (issue ? ' · ' + esc(issue.id) : '') + '</span><b>' + esc(c.title) + (pageText ? ' <small>[' + esc(pageText) + ']</small>' : '') + '</b><small>' + esc(c.rule) + '</small><em>' + esc(c.state) + (!isSingle && !c.consistent && c.outcome ? ' / ' + esc(c.repeat) : '') + '</em></summary><section>' +
    issueMeta + (pageText ? '<p><b>所在页面：</b>' + esc(pageText) + '</p>' : '') +
    '<h3>前置条件与步骤</h3><p>' + esc(c.setup) + '</p><ol>' + (c.steps || []).map(x => '<li>' + esc(x) + '</li>').join('') + '</ol>' +
    '<h3>预期</h3><p>' + esc(c.expected) + '</p>' +
    '<h3>' + (c.outcome ? (isSingle ? '实测观测' : '首轮观测') : '待补条件') + '</h3><p>' + esc(c.detail?.actualPlain || c.actual) + '</p>' +
    (!isSingle && c.outcome ? '<h3>复跑观测</h3><p>' + esc(c.repeatActual) + '</p>' : '') +
    (photos ? '<div class="gallery">' + photos + '</div>' : '') + '</section></details>'
}).join('')

const cards = isSingle
  ? [['计划', t.total], ['本轮已执行', t.executed], ['通过', t.pass], ['已确认 Bug', bugsCount], ['差异待确认', diffConfirmCount], ['计划/环境阻塞', `${t.blocked}/${t.envBlocked ?? 0}`], ['未执行', t.missed + t.pending]]
  : [['计划', t.total], ['首轮通过', t.pass + '/' + t.executed], ['复跑通过', q.pass + '/' + q.executed], ['已确认 Bug', bugsCount], ['差异待确认', diffConfirmCount], ['计划/环境阻塞', `${t.blocked}/${t.envBlocked ?? 0}`], ['未覆盖', t.missed + t.pending]]

write('报告.html', '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src \'self\' file:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">' +
  '<title>' + esc(r.title) + ' · 测试报告</title><style>' +
  '*{box-sizing:border-box}body{background:#f4f7f9;color:#1b2f41;margin:0;font:15px/1.7 "Microsoft YaHei",sans-serif}main{max-width:1180px;margin:auto;padding:28px 4vw 64px}' +
  'header{background:#12394b;color:#fff;border-radius:16px;padding:26px 30px}header small{color:#b5e3d9}h1{font-size:26px;line-height:1.35;margin:.35em 0}' +
  'h2{margin:30px 0 12px;font-size:20px;border-left:4px solid #0e6f68;padding-left:10px}h3{font-size:15px;margin:12px 0 4px}h4{margin:0 0 6px;font-size:14px}' +
  'nav,.kpi{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0}a{color:#00675f;text-decoration:underline;text-underline-offset:3px}' +
  '.kpi div{background:#fff;border:1px solid #d9e3e8;border-radius:10px;padding:12px 14px;flex:1;min-width:104px}.kpi strong{display:block;font-size:23px;color:#12394b}' +
  '.idx-table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #d9e3e8;border-radius:10px;overflow:hidden;font-size:14px}' +
  '.idx-table th,.idx-table td{padding:9px 12px;border-bottom:1px solid #e7eef2;text-align:left;vertical-align:top}.idx-table th{background:#eef4f7;color:#274457}' +
  '.issue-card{background:#fff;border:1px solid #dce4ea;border-radius:12px;padding:18px 20px;margin:14px 0;box-shadow:0 2px 6px rgba(18,57,75,.04)}' +
  '.issue-card.is-bug{border-left:5px solid #c62828}.issue-card.is-diff{border-left:5px solid #d97706}' +
  '.issue-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:10px}.issue-head strong{font-size:17px;display:inline-block;margin-top:4px}' +
  '.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;margin-right:6px}' +
  '.badge-bug{background:#fde8e8;color:#b91c1c}.badge-diff{background:#fef3c7;color:#92400e}.badge-kind{background:#e0f2fe;color:#075985}.badge-sev{background:#f1f5f9;color:#334155}.badge-ok{background:#dcfce7;color:#166534}' +
  '.copy-btn{border:1px solid #0e6f68;background:#f0fdfa;color:#0e6f68;border-radius:8px;padding:5px 12px;font:inherit;font-size:13px;cursor:pointer}.copy-btn:hover{background:#0e6f68;color:#fff}' +
  '.meta-bar{display:flex;flex-wrap:wrap;gap:10px 20px;background:#f8fafc;border-radius:8px;padding:8px 12px;font-size:13.5px;margin-bottom:12px;color:#334155}' +
  '.compare-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:10px}.box{border-radius:8px;padding:10px 14px;margin-bottom:10px}.box p{margin:4px 0}' +
  '.box-exp{background:#effdf7;border:1px solid #bbf7d0}.box-exp h4{color:#166534}.box-act{background:#fff5f5;border:1px solid #fecaca}.box-act h4{color:#991b1b}' +
  '.box-why{background:#fffbeb;border:1px solid #fde68a}.box-why h4{color:#92400e}.box-repro{background:#f8fafc;border:1px solid #e2e8f0}.box-repro ol{margin:6px 0 0;padding-left:22px}' +
  '.sub{font-size:13.5px;color:#526879}.ok-banner{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:12px 16px;border-radius:10px}' +
  '.filter-bar{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 14px}.fbtn{border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:5px 12px;cursor:pointer;font:inherit;font-size:13.5px}.fbtn.active{background:#12394b;color:#fff;border-color:#12394b}' +
  'details.case-row{background:#fff;border:1px solid #dae3e6;border-radius:10px;padding:10px 14px;margin:7px 0}' +
  'details.case-row summary{cursor:pointer;display:grid;grid-template-columns:150px 1fr 130px 130px;align-items:center;gap:8px}details.case-row summary b:before{content:"＋ ";color:#72878c}details.case-row[open] summary b:before{content:"− "}' +
  'em{font-style:normal;text-align:center;color:#96520c;background:#fff1d9;border-radius:6px;padding:2px 6px;font-size:13px}.ok em{background:#e0f6ed;color:#105d4c}.review em{background:#ffe9e6;color:#a72727}' +
  'section{padding:6px 2% 10px;overflow-wrap:anywhere}.inline-meta{background:#fff7ed;border-left:3px solid #ea580c;padding:6px 10px;border-radius:4px}' +
  '.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;margin-top:10px}.shot{display:block;text-decoration:none;border:1px solid #d9e3e8;border-radius:8px;padding:6px;background:#fff;font-size:13px}.shot img{width:100%;display:block;border-radius:4px;margin-bottom:4px}' +
  'small,span{color:#526879}@media(max-width:780px){.compare-grid{grid-template-columns:1fr}details.case-row summary{grid-template-columns:1fr auto}}' +
  '</style><main>' +
  '<header><small>VERIFICATION LAB　/　' + modeBanner + '</small><h1>' + esc(r.title) + '</h1><p>' + esc(conclusion) + '</p><small>' + esc(env) + '</small></header>' +
  '<div class="kpi">' + cards.map(([name, n]) => '<div>' + name + '<strong>' + n + '</strong></div>').join('') + '</div>' +
  '<nav><a href="缺陷清单.md">差异与缺陷清单 (MD)</a><a href="测试报告.md">完整测试报告 (MD)</a><a href="result.json">结构化结果 (JSON)</a></nav>' +
  '<h2>差异与确认 Bug 专区（共 ' + issues.length + ' 项：已确认 Bug ' + bugsCount + ' 项 / 差异待确认 ' + diffConfirmCount + ' 项）</h2>' +
  issueTableHtml + issueCardsHtml + envBlockHtml + mutHtml + perfHtml +
  '<h2>运行记录（北京时间）</h2>' +
  inputs.map((row, i) => '<p><a href="' + file(i, 'observations.json') + '">' + row[0] + '</a>　' + row.slice(1).map(esc).join('　') + '</p>').join('') +
  '<h2>全部用例与证据</h2><div class="filter-bar"><button type="button" class="fbtn active" data-f="all">全部 (' + cases.length + ')</button><button type="button" class="fbtn" data-f="issue">仅看差异与 Bug (' + issues.length + ')</button><button type="button" class="fbtn" data-f="hold">阻塞与未执行 (' + pendingCases.length + ')</button><button type="button" class="fbtn" data-f="ok">已通过 (' + t.pass + ')</button></div>' +
  htmlRows +
  '<h2>适用范围与声明</h2><ul>' + limits.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul></main>' +
  '<script>document.querySelectorAll(".copy-btn").forEach(b=>b.onclick=async()=>{const t=b.dataset.copy;try{await navigator.clipboard.writeText(t);b.textContent="已复制提单文本"}catch{const a=document.createElement("textarea");a.value=t;document.body.appendChild(a);a.select();document.execCommand("copy");a.remove();b.textContent="已复制提单文本"}setTimeout(()=>b.textContent="复制提单文本",1800)});' +
  'const fbtns=[...document.querySelectorAll(".fbtn")],rows=[...document.querySelectorAll(".case-row")];fbtns.forEach(b=>b.onclick=()=>{fbtns.forEach(x=>x.classList.remove("active"));b.classList.add("active");const f=b.dataset.f;rows.forEach(r=>{r.hidden=f!=="all"&&r.dataset.bucket!==f})});</script></html>')

const published = publishToReports(dir, {
  kind: 'task_report',
  project: first.data.project,
  project_name: r.project,
  task: first.data.task,
  title: r.title,
  mode: r.mode,
  baseline: r.baseline,
  build: r.build,
  totals: t,
  confirmedBugs: bugsCount,
  envBlocks,
  issues,
  cases,
  runs
}, ROOT)

if (!isChaosMode) checkpoint(first.data.project, first.data.task)
logReport('ok')
console.log(basename(dir), t, q ?? 'single', 'consistent', r.stable, 'issues', issues.length, 'bugs', bugsCount)
if (published) console.log('reports', published.history, 'latest', published.latest)
