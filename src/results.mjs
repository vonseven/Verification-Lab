import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { ROOT, inspect, requireInput, text } from './config.mjs'

export function verifyEvidence(run, data, base = ROOT) {
  const validPaths = new Set()
  let missing = 0, tampered = 0
  const list = Array.isArray(data?.evidence) ? data.evidence : []
  for (const a of list) {
    if (typeof a?.path !== 'string' || !/^evidence\/[A-Za-z0-9_-]+\.png$/.test(a.path)) {
      tampered++
      continue
    }
    const file = inspect(base, ['runs', run, ...a.path.split('/')], true, false, 24 * 1024 * 1024)
    if (!file) { missing++; continue }
    try {
      const bytes = readFileSync(file)
      if (bytes.length < 8 || bytes.readUInt32BE() !== 0x89504e47 ||
        createHash('sha256').update(bytes).digest('hex') !== a.sha256) {
        tampered++
      } else {
        validPaths.add(a.path)
      }
    } catch { tampered++ }
  }
  return { ok: missing === 0 && tampered === 0, missing, tampered, validPaths }
}

function readEventStartId(run, base = ROOT) {
  const file = inspect(base, ['runs', run, 'events.jsonl'], true, false, 16 * 1024 * 1024)
  if (!file) return null
  try {
    const firstLine = text(file).split('\n').find(l => l.trim())
    if (!firstLine) return null
    const row = JSON.parse(firstLine)
    return row?.type === 'start' && typeof row.id === 'string' ? row.id : null
  } catch { return null }
}

export function loadTrial(run,base=ROOT){
  requireInput(/^trial-[a-z][a-z0-9_-]+-[0-9A-Za-z_-]{6}$/.test(run),'非法批次')
  const read=path=>inspect(base,['runs',run,...path.split('/')],false,false,path.endsWith('.png')?24*1024*1024:4*1024*1024)
  const design=JSON.parse(text(read('plan.json')))
  const data=JSON.parse(text(read('observations.json')))
  requireInput(run===data.run&&data.project===design.project&&data.task===design.task_id&&data.baseline===design.baseline&&
    data.design_digest===design.design_digest&&data.version===1,'计划与执行不匹配')
  for(const a of data.evidence){
    requireInput(/^evidence\/[A-Za-z0-9_-]+\.png$/.test(a.path),'截图路径无效')
    const bytes=readFileSync(read(a.path))
    requireInput(bytes.length>=8&&bytes.readUInt32BE()===0x89504e47&&createHash('sha256').update(bytes).digest('hex')===a.sha256,'证据已变化')
  }
  return {data,design,eventId:readEventStartId(run,base)}
}

const verdictMeta = {
  bug: { category: '已确认 Bug', defaultSeverity: 'P1 · 待研发修复' },
  diff_to_confirm: { category: '差异待确认', defaultSeverity: '待核定' },
  observation: { category: '偶发观察', defaultSeverity: '观察项' }
}

function buildBasisRef(design, c) {
  const tr = (design.trace || []).find(r => r.id === c.rule)
  const parts = []
  if (tr?.basis) parts.push(tr.basis)
  if (Array.isArray(tr?.lines) && tr.lines.length) parts.push('需求行 ' + tr.lines.map(n => 'L' + n).join('、'))
  if (c.example && Array.isArray(design.examples)) {
    const ex = design.examples.find(e => e.key === c.example)
    if (ex) {
      parts.push((ex.source ? ex.source + ' ' : '') + 'L' + ex.line + (ex.exampleLine ? '/示例L' + ex.exampleLine : '') + (ex.scenarioTitle ? '「' + ex.scenarioTitle + '」' : ''))
    }
  }
  return parts.join(' · ') || c.rule
}

function buildIssue(design, c, index, mode, repeatInfo) {
  const det = c.detail || repeatInfo?.detail || {}
  const verdict = det.verdict || null
  const vm = verdict ? verdictMeta[verdict] : { category: '差异待复核', defaultSeverity: '待核定' }
  const expectedPlain = det.expectedPlain || c.expected || '详见规则预期'
  const actualPlain = det.actualPlain || c.actual
  const repeatActual = mode === 'single_walkthrough' ? '单轮走查（未做复跑）' : (repeatInfo?.actual || c.repeatActual || '—')
  const reason = det.reason || (
    '实际页面表现与需求预期存在出入：预期应为“' + expectedPlain + '”，实测观察到“' + actualPlain + '”，需要人工或产品核对确认。'
  )
  const reproPre = det.repro?.preconditions || c.setup || '按测试计划前置条件准备测试身份与样本'
  const reproSteps = det.repro?.steps?.length ? det.repro.steps : (Array.isArray(c.steps) ? c.steps : [])
  const reproduction = mode === 'single_walkthrough'
    ? (verdict === 'bug' ? '单轮实测已稳定复现并确认 Bug，详见复现步骤' : '单轮交互走查发现差异，尚未进行二次复跑')
    : (c.consistent ? '两批均有差异，仍需核对具体表现' : '两批结果不一致')

  return {
    id: 'OBS-' + String(index + 1).padStart(3, '0'),
    verdict: verdict || 'diff_to_confirm',
    category: vm.category,
    kind: det.kind || '行为或界面差异',
    severity: det.severity || vm.defaultSeverity,
    case: c.id,
    rule: c.rule,
    ...(det.signature || c.signature ? { signature: det.signature || c.signature } : {}),
    ...(det.noScreenshotReason ? { noScreenshotReason: det.noScreenshotReason } : {}),
    title: c.title,
    page: det.page || c.page || '未登记页面位置（建议补充：一级菜单 - 二级菜单 → 位置）',
    basisRef: det.basisRef || buildBasisRef(design, c),
    setup: reproPre,
    steps: reproSteps,
    expected: c.expected,
    expectedPlain,
    actual: c.actual,
    actualPlain,
    repeat: repeatActual,
    reason,
    reproduction,
    shots: c.shots || [],
    repeatShots: mode === 'single_walkthrough' ? [] : (c.repeatShots || [])
  }
}

export function summarize(design, d, { allowWalkthrough = false } = {}) {
  const found = new Map()
  const isWalkthrough = allowWalkthrough && d.context?.mode === 'walkthrough'
  const isChaos = allowWalkthrough && d.context?.mode === 'chaos'
  const isApi = d.context?.mode === 'api'
  requireInput(d.status === 'complete' && d.design_digest === design.design_digest, '只对相同计划的完整批次出具正式报告')
  if (!isWalkthrough && !isChaos) {
    if (isApi) {
      requireInput(d.network?.probe === true && !d.network.blocked.length && d.network.reads.every(x => Number.isInteger(x.http) && x.http >= 100 && x.http < 600), '接口网络核验未通过')
    } else {
      requireInput(d.network?.probe === true && !d.network.blocked.length && d.network.reads.every(x => x.ok === true && Number.isInteger(x.http) && x.http >= 200 && x.http < 300), '网络核验未通过')
    }
  }
  const assets = new Set((d.evidence || []).map(e => e.path))
  for (const row of d.cases) {
    requireInput(design.cases.some(c => c.id === row.id && (isWalkthrough || isChaos || c.readiness === '可排期')) && !found.has(row.id), '非计划或重复结果')
    requireInput(['pass', 'difference'].includes(row.outcome) && row.actual && (row.shots || []).every(x => assets.has(x)), '无效结果或缺少证据')
    if (!isWalkthrough && !isApi && !isChaos) requireInput(row.outcome !== 'difference' || (row.shots || []).length > 0, '差异必须附证据')
    found.set(row.id, row)
  }
  const cases = design.cases.map(c => {
    const row = found.get(c.id)
    const state = row ? (row.outcome === 'pass' ? '通过' : (row.detail?.verdict === 'bug' ? '已确认 Bug' : '差异待复核')) :
      c.readiness === '待确认' ? '待确认' : ['待数据', '待权限'].includes(c.readiness) ? '阻塞' : '未执行'
    return { ...c, ...row, state, actual: row?.actual || c.blocker || '没有执行结果', shots: row?.shots || [] }
  })
  const count = state => cases.filter(x => x.state === state).length
  const confirmedBugs = cases.filter(x => x.state === '已确认 Bug').length
  const diffOnly = count('差异待复核')
  const envBlocks = Array.isArray(d.envBlocks) ? d.envBlocks : []
  const envBlockedCases = new Set()
  for (const eb of envBlocks) {
    if (Array.isArray(eb?.cases)) for (const id of eb.cases) envBlockedCases.add(id)
  }
  const envBlocked = envBlockedCases.size || envBlocks.length
  const totals = {
    total: cases.length, executed: found.size, pass: count('通过'), difference: diffOnly + confirmedBugs,
    blocked: count('阻塞'), envBlocked, envBlocksCount: envBlocks.length,
    pending: count('待确认'), missed: count('未执行'),
    p0Blocked: cases.filter(c => c.priority === 'P0' && c.state === '阻塞').length
  }
  const coverage = (design.trace || []).map(r => {
    const mapped = cases.filter(c => c.rule === r.id)
    return {
      rule: r.id, basis: r.basis, passed: mapped.filter(c => c.state === '通过').length,
      executed: mapped.filter(c => found.has(c.id)).length, total: mapped.length
    }
  })
  return { cases, totals, coverage, confirmedBugs }
}

const stripDisplay = o => {
  if (!o || typeof o !== 'object') return o
  const { project_name, ...rest } = o
  return rest
}

export function compare(first, next) {
  requireInput(first.data.run !== next.data.run && first.data.design_digest === next.data.design_digest &&
    first.data.build === next.data.build && first.data.context?.script === next.data.context?.script &&
    JSON.stringify(stripDisplay(first.design)) === JSON.stringify(stripDisplay(next.design)), '独立批次、构建标记或设计不匹配')
  if (first.eventId && next.eventId) {
    requireInput(first.eventId !== next.eventId, '两批事件流水标识相同，禁止复制历史批次充当复跑')
  }
  const a = summarize(first.design, first.data), b = summarize(next.design, next.data)
  const cases = a.cases.map((c, i) => ({
    ...c, repeat: b.cases[i].state, repeatActual: b.cases[i].actual, repeatDetail: b.cases[i].detail,
    repeatShots: b.cases[i].shots, consistent: b.cases[i].state === c.state
  }))
  const isDiff = s => s === '差异待复核' || s === '已确认 Bug'
  const issues = cases.filter(c => isDiff(c.state) || isDiff(c.repeat))
    .map((c, i) => buildIssue(first.design, c, i, 'dual_compare', { actual: c.repeatActual, detail: c.repeatDetail }))
  const envBlocks = [...(first.data.envBlocks || []), ...(next.data.envBlocks || [])]
  const dataMutations = [...(first.data.dataMutations || []), ...(next.data.dataMutations || [])]
  return {
    version: 1, mode: 'dual_compare', project: first.design.project_name, title: first.design.title, scope: first.design.scope,
    baseline: first.design.baseline, build: first.data.build, design_digest: first.data.design_digest,
    totals: a.totals, repeatTotals: b.totals, confirmedBugs: issues.filter(x => x.verdict === 'bug').length,
    coverage: a.coverage, cases, issues, envBlocks, dataMutations, exclusions: first.design.exclusions,
    stable: cases.filter(c => c.consistent && c.outcome).length,
    runs: [first, next].map(({ data: d }) => ({ id: d.run, start: d.start, end: d.end, context: d.context, network: d.network, screens: d.evidence.length }))
  }
}

// 单轮阶段性交互走查报告（绝不冒充双轮回归，明确标注 mode='single_walkthrough'）
export function summarizeSingle(trial) {
  const isApi = trial.data.context?.mode === 'api'
  const isChaos = trial.data.context?.mode === 'chaos'
  const mode = isChaos ? 'single_chaos' : isApi ? 'single_api' : 'single_walkthrough'
  const a = summarize(trial.design, trial.data, { allowWalkthrough: true })
  const cases = a.cases.map(c => ({
    ...c, repeat: '未复跑', repeatActual: isChaos ? '受控暴力探索（已对异常做最小窗口自动回放定性）' : isApi ? '单轮接口验收未做复跑' : '单轮走查未做复跑', repeatShots: [], consistent: false
  }))
  const isDiff = s => s === '差异待复核' || s === '已确认 Bug'
  const issues = cases.filter(c => isDiff(c.state)).map((c, i) => buildIssue(trial.design, c, i, 'single_walkthrough'))
  return {
    version: 1, mode, project: trial.design.project_name, title: trial.design.title, scope: trial.design.scope,
    baseline: trial.design.baseline, build: trial.data.build, design_digest: trial.data.design_digest,
    totals: a.totals, repeatTotals: null, confirmedBugs: issues.filter(x => x.verdict === 'bug').length,
    coverage: a.coverage, cases, issues, envBlocks: trial.data.envBlocks || [], dataMutations: trial.data.dataMutations || [],
    exclusions: trial.design.exclusions, stable: 0,
    runs: [{ id: trial.data.run, start: trial.data.start, end: trial.data.end, context: trial.data.context,
      network: trial.data.network || { probe: false, reads: [], blocked: [] }, screens: trial.data.evidence.length }]
  }
}
