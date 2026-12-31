import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve, parse, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { ROOT, ensureDir, inspect, isId, requireInput, text } from './config.mjs'
import { plan } from './planning.mjs'
import { batch } from './evidence.mjs'
import { loadTrial, summarizeSingle } from './results.mjs'
import { reviewText } from './insights.mjs'
import { parseEvents } from './activity.mjs'
import { checkpoint } from './handoff.mjs'
import { publishToReports } from './workspace-files.mjs'
import { workOnly } from './status.mjs'

const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const cell = s => String(s ?? '').replaceAll('|', '\\|').replace(/\r?\n/g, ' ')

// 1. 开启单轮交互走查批次（彻底替代野路子手写笔记，受框架日志与脱敏护栏监管）
export function startWalkthrough(project, task, build, { browserTool = 'ego-browser', script = 'walkthrough', base = ROOT } = {}) {
  workOnly(base)
  const design = plan(project, task, base)
  const b = batch(design, build, base)
  b.data.context = { mode: 'walkthrough', browserTool, script }
  b.data.network = { probe: false, reads: [], blocked: [] }
  b.save()
  return {
    run: b.data.run,
    output: 'runs/' + b.data.run,
    project, task, baseline: design.baseline, build,
    cases: design.cases.length,
    mode: 'walkthrough'
  }
}

function loadRunningTrial(run, base = ROOT) {
  requireInput(/^trial-[a-z][a-z0-9_-]+-[0-9A-Za-z_-]{6}$/.test(run), '非法批次标识')
  const dir = inspect(base, ['runs', run], false, true)
  const design = JSON.parse(text(inspect(dir, ['plan.json'])))
  const data = JSON.parse(text(inspect(dir, ['observations.json'])))
  const evFile = inspect(dir, ['events.jsonl'])
  const parsed = parseEvents(text(evFile))
  requireInput(!parsed.damaged && data.status === 'running', '批次已结束或事件流水损坏，不可继续追加')
  return { dir, design, data, evFile, rows: parsed.rows }
}

function appendTrialEvent(evFile, rows, type, fields) {
  const row = { ...fields, type, v: 1, at: new Date().toISOString(), seq: rows.length + 1 }
  appendFileSync(evFile, JSON.stringify(row) + '\n', { flag: 'a', mode: 0o600, flush: true })
  rows.push(row)
  return row
}

// 2. 向活动走查批次追加单条结构化结果（通过/差异/已确认Bug）、环境阻塞项或测试数据变动台账
export function recordWalkthrough(run, payload, base = ROOT) {
  workOnly(base)
  const { dir, design, data, evFile, rows } = loadRunningTrial(run, base)
  const kind = payload?.type || 'case'

  if (kind === 'env_block') {
    requireInput(typeof payload.category === 'string' && payload.category.trim() && typeof payload.reason === 'string' && payload.reason.trim(), '阻塞类别与原因必填')
    data.envBlocks = Array.isArray(data.envBlocks) ? data.envBlocks : []
    data.envBlocks.push({
      category: payload.category.trim(),
      reason: payload.reason.trim(),
      cases: Array.isArray(payload.cases) ? payload.cases : [],
      impact: String(payload.impact || '').trim(),
      at: new Date().toISOString()
    })
    writeFileSync(join(dir, 'observations.json'), JSON.stringify(data, null, 2))
    return { run, recorded: 'env_block', totalEnvBlocks: data.envBlocks.length }
  }

  if (kind === 'mutation') {
    requireInput(typeof payload.action === 'string' && payload.action.trim() && typeof payload.summary === 'string' && payload.summary.trim(), '数据变动动作与脱敏摘要必填')
    data.dataMutations = Array.isArray(data.dataMutations) ? data.dataMutations : []
    data.dataMutations.push({
      action: payload.action.trim(),
      module: String(payload.module || design.task_id).trim(),
      summary: payload.summary.trim(),
      restored: Boolean(payload.restored),
      cleanup: String(payload.cleanup || '').trim(),
      at: new Date().toISOString()
    })
    writeFileSync(join(dir, 'observations.json'), JSON.stringify(data, null, 2))
    return { run, recorded: 'mutation', totalMutations: data.dataMutations.length }
  }

  // kind === 'case'
  const id = payload.id
  const ok = payload.ok
  const actual = payload.actual
  requireInput(typeof id === 'string' && design.cases.some(c => c.id === id) && !data.cases.some(c => c.id === id), '用例不在计划内或已记录过')
  requireInput(typeof ok === 'boolean' && typeof actual === 'string' && actual.trim(), '必须提供布尔结果 ok 与非空观测 actual')

  const shots = []
  if (Array.isArray(payload.shots)) {
    for (const item of payload.shots) {
      if (typeof item === 'string' && data.evidence.some(e => e.path === item)) {
        shots.push(item)
      } else if (item && typeof item === 'object' && typeof item.label === 'string' && typeof item.sourcePath === 'string') {
        requireInput(/^[A-Za-z0-9_-]{1,64}$/.test(item.label), '截图名称无效')
        const full = resolve(item.sourcePath), drive = parse(full).root
        const src = inspect(drive, full.slice(drive.length).split(sep), false, false, 24 * 1024 * 1024)
        const bytes = readFileSync(src)
        requireInput(bytes.length >= 8 && bytes.readUInt32BE() === 0x89504e47, '仅允许导入有效 PNG 图片')
        const relPath = 'evidence/' + item.label + '.png'
        writeFileSync(join(dir, relPath), bytes, { flag: 'wx' })
        data.evidence.push({ path: relPath, sha256: createHash('sha256').update(bytes).digest('hex'), at: new Date().toISOString(), masked: item.masked !== false })
        appendTrialEvent(evFile, rows, 'capture', { index: data.evidence.length })
        shots.push(relPath)
      }
    }
  }

  let cleanDetail
  if (payload.detail && typeof payload.detail === 'object') {
    const d = payload.detail
    cleanDetail = {}
    for (const k of ['page', 'kind', 'basisRef', 'expectedPlain', 'actualPlain', 'reason', 'severity', 'signature', 'noScreenshotReason']) {
      if (typeof d[k] === 'string' && d[k].trim()) cleanDetail[k] = d[k].trim()
    }
    if (d.verdict !== undefined) {
      requireInput(['bug', 'diff_to_confirm', 'observation'].includes(d.verdict), 'verdict 仅支持 bug、diff_to_confirm、observation')
      cleanDetail.verdict = d.verdict
    }
    if (d.repro) {
      const steps = Array.isArray(d.repro.steps) ? d.repro.steps.map(s => String(s).trim()).filter(Boolean)
        : (typeof d.repro === 'string' && d.repro.trim() ? [d.repro.trim()] : [])
      const pre = typeof d.repro.preconditions === 'string' ? d.repro.preconditions.trim() : ''
      if (pre || steps.length) cleanDetail.repro = { ...(pre ? { preconditions: pre } : {}), steps }
    }
    if (cleanDetail.verdict === 'bug') {
      requireInput(cleanDetail.reason && cleanDetail.repro?.steps?.length > 0, '已确认 Bug 必须填写差异判定说明(reason)与复现步骤(repro.steps)')
    }
    if (!Object.keys(cleanDetail).length) cleanDetail = undefined
  }

  // Web/H5 页面已确认 Bug 须至少附 1 张 PNG 截图（实在无法截图时须填写 detail.noScreenshotReason 说明原因）
  const isUiWalkthrough = Array.isArray(design.targets) && design.targets.some(t => t === 'web' || t === 'h5') && data.context?.mode !== 'api'
  if (!ok && cleanDetail?.verdict === 'bug' && isUiWalkthrough) {
    requireInput(shots.length > 0 || !!cleanDetail.noScreenshotReason,
      'Web/H5 已确认 Bug 必须至少附 1 张 PNG 截图，如无法截图请填写 detail.noScreenshotReason 说明原因')
  }

  data.cases.push({ id, outcome: ok ? 'pass' : 'difference', actual: actual.trim(), metrics: payload.metrics || {}, shots, at: new Date().toISOString(), ...(cleanDetail ? { detail: cleanDetail } : {}) })
  const caseNo = design.cases.findIndex(c => c.id === id) + 1
  appendTrialEvent(evFile, rows, 'result', { caseNo, ok, shots: shots.length })
  if (!ok && cleanDetail?.verdict === 'bug') {
    appendTrialEvent(evFile, rows, 'triage', { caseNo, category: 'confirmed' })
  }
  writeFileSync(join(dir, 'observations.json'), JSON.stringify(data, null, 2))
  return { run, recorded: 'case', id, ok, totalRecorded: data.cases.length, shots }
}

// 3. 收尾交互走查批次
export function finishWalkthrough(run, status = 'complete', reason, base = ROOT) {
  workOnly(base)
  requireInput(['complete', 'interrupted'].includes(status), '状态仅支持 complete 或 interrupted')
  const { dir, design, data, evFile, rows } = loadRunningTrial(run, base)
  const ms = Math.max(0, Date.now() - (Date.parse(data.start) || Date.now()))
  appendTrialEvent(evFile, rows, 'end', { status, ...(reason ? { reason } : {}), ms })
  data.status = status
  if (reason) data.endReason = reason
  data.end = new Date().toISOString()
  writeFileSync(join(dir, 'observations.json'), JSON.stringify(data, null, 2))
  writeFileSync(join(dir, 'review.md'), reviewText(rows), { flag: 'wx' })
  if (design.stage === 'S3') checkpoint(design.project, design.task_id, base)
  return { run, status, executed: data.cases.length, output: 'runs/' + run }
}

// 4. 跨模块项目级汇总报告（把 10+ 个模块的进度、全部差异/Bug、共同环境阻塞与数据变动聚成一页总览）
export function projectReport(project, base = ROOT) {
  workOnly(base)
  requireInput(isId(project), '无效项目标识')
  const tasksDir = inspect(base, ['projects', project, 'tasks'], true, true)
  const reqsDir = inspect(base, ['projects', project, 'requirements'], true, true)
  const idSet = new Set()
  if (tasksDir) {
    for (const e of readdirSync(tasksDir, { withFileTypes: true })) {
      if (!e.isSymbolicLink() && e.isFile() && e.name.endsWith('.md') && isId(e.name.slice(0, -3))) idSet.add(e.name.slice(0, -3))
    }
  }
  if (reqsDir) {
    for (const e of readdirSync(reqsDir, { withFileTypes: true })) {
      if (!e.isSymbolicLink() && e.isFile() && e.name.endsWith('.md') && isId(e.name.slice(0, -3))) idSet.add(e.name.slice(0, -3))
    }
  }
  const taskIds = [...idSet].sort()
  requireInput(taskIds.length > 0, '项目下暂无已整理的任务')

  const runsDir = inspect(base, ['runs'], true, true)
  const runNames = runsDir ? readdirSync(runsDir, { withFileTypes: true }).filter(e => !e.isSymbolicLink() && e.isDirectory()).map(e => e.name) : []

  const modules = []
  const unplannedModules = []
  const chaosSummary = []
  const allIssues = []
  const allBlocks = []
  const allMutations = []
  let projectName = project

  for (const tid of taskIds) {
    // 独立采集该任务最新完整的受控暴力探索批次（绝不混入正式业务验收统计）
    const chaosRuns = runNames
      .filter(n => n.startsWith('trial-' + project + '-' + tid + '-'))
      .map(n => {
        try {
          const loaded = loadTrial(n, base)
          if (loaded.data.context?.mode !== 'chaos' || loaded.data.status !== 'complete') return null
          return { name: n, loaded, mtime: statSync(join(base, 'runs', n, 'observations.json')).mtimeMs }
        } catch { return null }
      }).filter(Boolean).sort((a, b) => b.mtime - a.mtime)
    if (chaosRuns.length) {
      const latestChaos = chaosRuns[0]
      const cRep = summarizeSingle(latestChaos.loaded)
      const cBugs = cRep.issues.filter(x => x.verdict === 'bug').length
      const cObs = cRep.issues.length - cBugs
      chaosSummary.push({
        task: tid, run: latestChaos.name, seed: latestChaos.loaded.data.context?.seed ?? null,
        steps: latestChaos.loaded.data.context?.stepsExecuted ?? 0,
        bugs: cBugs, observations: cObs,
        blockedWrites: latestChaos.loaded.data.context?.blockedWrites ?? 0,
        fencePullbacks: latestChaos.loaded.data.context?.fencePullbacks ?? 0
      })
    }

    let d
    try { d = plan(project, tid, base); projectName = d.project_name || projectName } catch {
      unplannedModules.push({ task: tid, reason: '尚未完成计划编制或存在摘要变更待重新评审' })
      continue
    }
    const matching = runNames
      .filter(n => n.startsWith('trial-' + project + '-' + tid + '-'))
      .map(n => {
        try {
          const loaded = loadTrial(n, base)
          if (loaded.data.context?.mode === 'chaos' || loaded.data.design_digest !== d.design_digest || loaded.data.status !== 'complete') return null
          return { name: n, loaded, mtime: statSync(join(base, 'runs', n, 'observations.json')).mtimeMs }
        } catch { return null }
      }).filter(Boolean).sort((a, b) => b.mtime - a.mtime)

    if (!matching.length) {
      modules.push({ task: tid, title: d.title, rules: d.trace.length, cases: d.cases.length, executed: 0, pass: 0, bugs: 0, diffs: 0, blocked: d.cases.filter(c => ['待数据', '待权限'].includes(c.readiness)).length, envBlocked: 0, run: '—' })
      continue
    }
    const latest = matching[0]
    const rep = summarizeSingle(latest.loaded)
    const bugs = rep.issues.filter(x => x.verdict === 'bug').length
    const diffs = rep.issues.length - bugs
    modules.push({ task: tid, title: d.title, rules: d.trace.length, cases: rep.totals.total, executed: rep.totals.executed, pass: rep.totals.pass, bugs, diffs, blocked: rep.totals.blocked, envBlocked: rep.totals.envBlocked || 0, run: latest.name })
    for (const x of rep.issues) allIssues.push({ ...x, module: tid })
    for (const b of rep.envBlocks) allBlocks.push({ ...b, module: tid })
    for (const m of rep.dataMutations) allMutations.push({ ...m, module: m.module || tid })
  }
  requireInput(modules.length > 0, '项目下尚无通过 plan 校验的任务可汇总')

  const sum = key => modules.reduce((n, m) => n + (m[key] || 0), 0)
  const dir = mkdtempSync(join(ensureDir(base, ['runs']), 'project-' + project + '-'))
  const mdTable = (head, rows) => ['| ' + head.join(' | ') + ' |', '| ' + head.map(() => '---').join(' | ') + ' |', ...rows.map(x => '| ' + x.join(' | ') + ' |')].join('\n')

  const md = [
    '# ' + projectName + ' · 跨模块项目验收总报告', '',
    '共纳入 **' + modules.length + ' 个已规划模块**' + (unplannedModules.length ? '（另有 **' + unplannedModules.length + ' 个待规划模块**未计入正式分母）' : '') + '，规划 **' + sum('rules') + ' 条规则 / ' + sum('cases') + ' 条用例**；累计已执行 **' + sum('executed') + ' 条**，通过 **' + sum('pass') + ' 条**，**已确认 Bug ' + sum('bugs') + ' 项**，**差异待确认 ' + sum('diffs') + ' 项**，计划阻塞 **' + sum('blocked') + ' 条**，实测环境阻塞 **' + sum('envBlocked') + ' 条**。', '',
    '## 一、各模块进展总表', '',
    mdTable(['模块', '任务名称', '规则数', '用例数', '已执行', '通过', '已确认Bug', '差异待确认', '阻塞(计划/环境)', '最新批次'],
      modules.map(m => [m.task, cell(m.title), m.rules, m.cases, m.executed, m.pass, m.bugs, m.diffs, `${m.blocked} / ${m.envBlocked}`, m.run])), ''
  ]
  if (unplannedModules.length) {
    md.push('### 尚未完成规划的模块（不计入正式分母）', '',
      ...unplannedModules.map(u => `- \`${u.task}\`：${u.reason}`), '')
  }
  md.push('## 二、跨模块差异与确认 Bug 总表（共 ' + allIssues.length + ' 项）', '')
  if (allIssues.length) {
    md.push(mdTable(['序号', '模块', '定性', '分类', '所在页面', '规则', '问题与判定说明'],
      allIssues.map((x, i) => ['P-' + String(i + 1).padStart(3, '0'), x.module, x.category, cell(x.kind), cell(x.page), x.rule, cell(x.title + '：' + x.reason)])), '')
    for (const [i, x] of allIssues.entries()) {
      md.push(
        '### P-' + String(i + 1).padStart(3, '0') + '　[' + x.module + ' · ' + x.category + '] ' + x.title, '',
        '- **在哪**：' + x.page,
        '- **需求依据**：' + x.basisRef,
        '- **应该是什么样**：' + x.expectedPlain,
        '- **页面上现在是什么样**：' + x.actualPlain,
        '- **为什么算差异**：' + x.reason,
        '- **如何复现**：前置：' + x.setup + ' ｜ 步骤：' + (x.steps || []).map((s, k) => (k + 1) + ') ' + s).join(' → '), ''
      )
    }
  } else {
    md.push('暂无已登记的跨模块差异或 Bug。', '')
  }
  if (allBlocks.length) {
    md.push('## 三、跨模块环境阻塞根因汇总', '',
      mdTable(['阻塞类别', '受影响模块', '原因说明', '受影响用例'],
        allBlocks.map(b => [cell(b.category), b.module, cell(b.reason), cell((b.cases || []).join('、') || b.impact || '—')])), '')
  }
  if (allMutations.length) {
    md.push('## 四、全局测试数据变动与还原台账', '',
      mdTable(['模块', '动作', '变动摘要', '状态', '清理说明'],
        allMutations.map(m => [m.module, cell(m.action), cell(m.summary), m.restored ? '已还原' : '仍留存测试环境', cell(m.cleanup || '—')])), '')
  }
  if (chaosSummary.length) {
    md.push('## 附录：受控暴力探索独立摘要（不替代正式业务验收）', '',
      mdTable(['模块', '最新探索批次', '种子', '步数', '已确认Bug', '偶发观察', '写拦截', '围栏拉回'],
        chaosSummary.map(c => [c.task, c.run, c.seed ?? '—', c.steps, c.bugs, c.observations, c.blockedWrites, c.fencePullbacks])), '')
  }
  writeFileSync(join(dir, '项目总报告.md'), md.join('\n') + '\n', { flag: 'wx' })
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ project, project_name: projectName, generated_at: new Date().toISOString(), totals: { modules: modules.length, unplannedModules: unplannedModules.length, rules: sum('rules'), cases: sum('cases'), executed: sum('executed'), pass: sum('pass'), bugs: sum('bugs'), diffs: sum('diffs'), blocked: sum('blocked'), envBlocked: sum('envBlocked') }, modules, unplannedModules, chaosSummary, issues: allIssues, envBlocks: allBlocks, dataMutations: allMutations }, null, 2) + '\n', { flag: 'wx' })

  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<title>' + esc(projectName) + ' · 跨模块项目总报告</title><style>' +
    'body{background:#f4f7f9;color:#1b2f41;margin:0;font:15px/1.7 "Microsoft YaHei",sans-serif}main{max-width:1180px;margin:auto;padding:28px 4vw 60px}' +
    'header{background:#12394b;color:#fff;border-radius:16px;padding:24px 28px}h1{margin:.3em 0;font-size:26px}h2{margin:28px 0 10px;border-left:4px solid #0e6f68;padding-left:10px}' +
    '.kpi{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0}.kpi div{background:#fff;border:1px solid #d9e3e8;border-radius:10px;padding:12px 14px;flex:1;min-width:100px}.kpi strong{display:block;font-size:22px}' +
    'table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #d9e3e8;font-size:14px}th,td{padding:8px 10px;border-bottom:1px solid #e7eef2;text-align:left}th{background:#eef4f7}' +
    '.card{background:#fff;border:1px solid #dce4ea;border-left:5px solid #d97706;border-radius:10px;padding:14px 18px;margin:12px 0}.card.bug{border-left-color:#c62828}.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.box{padding:8px 12px;border-radius:8px;margin:6px 0}.exp{background:#effdf7}.act{background:#fff5f5}.why{background:#fffbeb}' +
    '</style><main><header><small>VERIFICATION LAB　/　项目级跨模块汇总</small><h1>' + esc(projectName) + ' · 项目总报告</h1></header>' +
    '<div class="kpi">' + [['模块', modules.length], ['规划规则', sum('rules')], ['已执行', sum('executed')], ['通过', sum('pass')], ['已确认 Bug', sum('bugs')], ['差异待确认', sum('diffs')], ['阻塞(计划/环境)', `${sum('blocked')}/${sum('envBlocked')}`]].map(([k, v]) => '<div>' + k + '<strong>' + v + '</strong></div>').join('') + '</div>' +
    '<h2>各模块进展</h2><table><thead><tr><th>模块</th><th>任务</th><th>规则</th><th>已执行</th><th>通过</th><th>已确认Bug</th><th>差异待确认</th><th>阻塞(计划/环境)</th></tr></thead><tbody>' +
    modules.map(m => '<tr><td><code>' + esc(m.task) + '</code></td><td>' + esc(m.title) + '</td><td>' + m.rules + '</td><td>' + m.executed + '</td><td>' + m.pass + '</td><td>' + m.bugs + '</td><td>' + m.diffs + '</td><td>' + m.blocked + ' / ' + m.envBlocked + '</td></tr>').join('') + '</tbody></table>' +
    (unplannedModules.length ? '<p><b>待规划模块（未计入正式分母）：</b>' + unplannedModules.map(u => '<code>' + esc(u.task) + '</code>').join('、') + '</p>' : '') +
    '<h2>跨模块差异与确认 Bug（' + allIssues.length + ' 项）</h2>' +
    (allIssues.length ? allIssues.map((x, i) => '<div class="card ' + (x.verdict === 'bug' ? 'bug' : '') + '"><strong>P-' + String(i + 1).padStart(3, '0') + ' [' + esc(x.module) + ' · ' + esc(x.category) + ' · ' + esc(x.kind) + '] ' + esc(x.title) + '</strong><p><b>在哪：</b>' + esc(x.page) + ' ｜ <b>需求依据：</b>' + esc(x.basisRef) + '</p><div class="grid"><div class="box exp"><b>应该是什么样：</b>' + esc(x.expectedPlain) + '</div><div class="box act"><b>现在是什么样：</b>' + esc(x.actualPlain) + '</div></div><div class="box why"><b>为什么算差异：</b>' + esc(x.reason) + '</div><p><b>如何复现：</b>' + esc(x.setup) + ' → ' + (x.steps || []).map((s, k) => (k + 1) + '. ' + esc(s)).join('；') + '</p></div>').join('') : '<p>暂无差异或 Bug。</p>') +
    (chaosSummary.length ? '<h2>附录：受控暴力探索独立摘要（不替代正式业务验收）</h2><table><thead><tr><th>模块</th><th>最新批次</th><th>种子</th><th>步数</th><th>确认Bug</th><th>偶发观察</th><th>写拦截</th><th>围栏拉回</th></tr></thead><tbody>' + chaosSummary.map(c => '<tr><td><code>' + esc(c.task) + '</code></td><td><code>' + esc(c.run) + '</code></td><td>' + esc(c.seed ?? '—') + '</td><td>' + c.steps + '</td><td>' + c.bugs + '</td><td>' + c.observations + '</td><td>' + c.blockedWrites + '</td><td>' + c.fencePullbacks + '</td></tr>').join('') + '</tbody></table>' : '') +
    '</main></html>'
  writeFileSync(join(dir, '项目总报告.html'), html, { flag: 'wx' })

  const published = publishToReports(dir, {
    kind: 'project_report',
    project,
    project_name: projectName,
    title: projectName + ' · 跨模块项目验收总报告',
    totals: { modules: modules.length, rules: sum('rules'), cases: sum('cases'), executed: sum('executed'), pass: sum('pass'), bugs: sum('bugs'), diffs: sum('diffs'), blocked: sum('blocked'), envBlocked: sum('envBlocked') },
    confirmedBugs: sum('bugs'),
    diffCount: sum('diffs'),
    issues: allIssues
  }, base)

  return {
    project, modules: modules.length, unplannedModules: unplannedModules.length, chaosModules: chaosSummary.length,
    rules: sum('rules'), cases: sum('cases'),
    executed: sum('executed'), bugs: sum('bugs'), diffs: sum('diffs'), envBlocked: sum('envBlocked'),
    output: relative(base, dir).split('\\').join('/'),
    ...(published ? { reports: published } : {})
  }
}

// 5. 正规脱敏的框架改进建议登记（落盘 .local/framework-feedback/，避免散落在临时目录）
export function recordFeedback(project, task, topic, base = ROOT) {
  workOnly(base)
  requireInput(isId(project) && isId(task) && typeof topic === 'string' && topic.trim().length >= 2 && topic.trim().length <= 60, '请提供有效项目、任务与简短主题')
  const safeSlug = topic.trim().replace(/[\\/:*?"<>|\s]+/g, '-')
  const date = new Date().toISOString().slice(0, 10)
  const dir = ensureDir(base, ['.local', 'framework-feedback'])
  const name = date + '-' + project + '-' + task + '-' + safeSlug + '.md'
  const file = join(dir, name)
  const content = [
    '# 框架优化建议 · ' + topic.trim(), '',
    '- 记录日期：' + date,
    '- 来源任务：' + project + ' / ' + task + '（仅记录脱敏结构性建议，不含真实地址、凭据或业务原文）', '',
    '## 现象与痛点', '', '- （请描述在规划、执行或报告阅读中的具体不便）', '',
    '## 影响范围', '', '- （请说明影响的阶段或模块规模）', '',
    '## 改进建议', '', '- （请给出期望的字段、命令或报告呈现形式）', ''
  ].join('\n')
  writeFileSync(file, content, { flag: 'wx', mode: 0o600 })
  return { status: 'created', path: relative(base, file).split('\\').join('/') }
}
