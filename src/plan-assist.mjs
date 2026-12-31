import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { ROOT, InputError, ensureDir, inspect, isId, requireInput, text, validate, validateAll } from './config.mjs'
import { intake } from './planning.mjs'
import { workOnly } from './status.mjs'

const toPosix = p => p.split('\\').join('/')
const normalizeLine = s => String(s ?? '').trim()
const lineHash = s => createHash('sha256').update(normalizeLine(s)).digest('hex').slice(0, 16)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const TBD_RE = /(待定|待确认|待补充|待讨论|待沟通|另议|暂定|视情况|视具体情况|待[^，。；\n]{1,12}(?:明确|确认|拍板|确定|补充|评审|商定)|\bTBD\b|\bTODO\b|\?\?\?)/gi
const VAGUE_RE = /(合理|尽量|尽快|及时|友好提示|适当|一般情况|大概|左右|流畅|美观|正常显示|正常展示)/g
const VAGUE_EXPECTED_RE = /^(?:正常|成功|正常显示|操作成功|显示正常|无报错|符合预期|正常展示|展示正常|通过|正常加载|无异常|ok|pass)[。.!！]?$/i
const NEGATIVE_HINT_RE = /(空值|为空|空白|空结果|无数据|不存在|异常|无效|非法|边界|极长|超长|上限|下限|越权|无权限|禁止|禁用|只读|重复|并发|失败|错误|报错|拦截|超时|过期|负数|零|0元|0条|跨租户|隔离)/
const NEGATIVE_BOILERPLATE_RE = /(不作为[^，。；\n]{0,12}(?:判据|依据|标准)|无论(?:通过|成功)或失败|(?:通过|成功)与失败)/g
const IMPERATIVE_LOCATOR_RE = /(\/\/\*\[@|div\s*>\s*|span\s*>\s*|input\[|button\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+\s*>\s*)/

const BOUNDARY_SIGNALS = [
  {
    key: 'number', pack: 'number', label: '数值/长度/阈值边界',
    re: /(\d+\s*(?:个|条|字|字符|位|元|%|MB|KB|GB|秒|分钟|小时|天|次)|上限|下限|最大|最小|不超过|不少于|大于|小于|至少|最多|范围|精度|小数|金额|比例)/g
  },
  {
    key: 'date', pack: 'date', label: '日期/有效期/时效边界',
    re: /(日期|时间|有效期|截止|起止|周期|跨天|跨月|跨年|超时|过期|生效|失效|闰年)/g
  },
  {
    key: 'pagination', pack: 'pagination', label: '分页/列表/筛选边界',
    re: /(分页|每页|排序|筛选|搜索|查询|列表|模糊匹配|精确匹配|空结果|无数据|末页|首页)/g
  },
  {
    key: 'permission', pack: null, label: '权限/角色/数据隔离',
    re: /(权限|角色|仅限|禁止|只读|管理员|越权|租户|机构|部门|隔离|审核|审批|登录|匿名)/g
  },
  {
    key: 'state', pack: null, label: '状态流转/并发防重',
    re: /(状态|流转|撤销|作废|驳回|通过|提交|重复|并发|防重|幂等|二次确认|刷新|回退)/g
  }
]

// 从规则 basis 文本中解析显式行号引用（如 "第3行"、"第3-5行"、"第3、5行"、"L12"、"L12-L14"）
export function parseBasisLines(basis) {
  const src = String(basis ?? '')
  const out = new Set()
  const addRange = (a, b) => {
    const start = Number(a), end = Number(b)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start > 100) return
    for (let i = start; i <= end; i++) out.add(i)
  }
  for (const m of src.matchAll(/第\s*(\d+)\s*(?:[-~至到]\s*第?\s*(\d+))?\s*行/g)) {
    if (m[2]) addRange(m[1], m[2])
    else addRange(m[1], m[1])
  }
  for (const m of src.matchAll(/第\s*(\d+(?:\s*[、,，]\s*\d+)+)\s*行/g)) {
    for (const part of m[1].split(/[、,，]/)) addRange(part.trim(), part.trim())
  }
  for (const m of src.matchAll(/(?:^|[^A-Za-z0-9_-])L(\d+)(?:\s*[-~]\s*L?(\d+))?(?=$|[^A-Za-z0-9_-])/g)) {
    if (m[2]) addRange(m[1], m[2])
    else addRange(m[1], m[1])
  }
  return [...out].sort((a, b) => a - b)
}

function collectMatches(str, re) {
  const copy = new RegExp(re.source, re.flags)
  const found = new Set()
  for (const m of str.matchAll(copy)) found.add(m[0])
  return [...found]
}

function excerptOf(line, maxLen = 100) {
  const s = normalizeLine(line)
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…'
}

// ============================================================================
// 1. inspectReq：长 PRD 章节切片、歧义/待定词嗅探、边界线索与 Feature 分布概览
// ============================================================================
export function inspectReq(project, taskId, root = ROOT) {
  const { summary, lines, assessment } = intake(project, taskId, root)
  const sections = []
  const headingAt = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i].trim())
    if (m) headingAt.push({ line: i + 1, level: m[1].length, title: m[2].trim() })
  }
  if (!headingAt.length) {
    const nonEmpty = lines.filter(l => l.trim()).length
    sections.push({ level: 0, title: '(全文)', startLine: 1, endLine: lines.length, lineCount: lines.length, nonEmptyLines: nonEmpty })
  } else {
    if (headingAt[0].line > 1) {
      const pre = lines.slice(0, headingAt[0].line - 1)
      const nonEmpty = pre.filter(l => l.trim()).length
      if (nonEmpty > 0) {
        sections.push({ level: 0, title: '(前言)', startLine: 1, endLine: headingAt[0].line - 1, lineCount: pre.length, nonEmptyLines: nonEmpty })
      }
    }
    for (let idx = 0; idx < headingAt.length; idx++) {
      const cur = headingAt[idx]
      const endLine = idx + 1 < headingAt.length ? headingAt[idx + 1].line - 1 : lines.length
      const slice = lines.slice(cur.line - 1, endLine)
      sections.push({
        level: cur.level, title: cur.title, startLine: cur.line, endLine,
        lineCount: slice.length, nonEmptyLines: slice.filter(l => l.trim()).length
      })
    }
  }

  const sectionFor = lineNo => {
    const hit = sections.find(s => lineNo >= s.startLine && lineNo <= s.endLine)
    return hit ? hit.title : '(全文)'
  }

  const ambiguities = []
  const boundaryGroups = Object.fromEntries(BOUNDARY_SIGNALS.map(s => [s.key, { label: s.label, pack: s.pack, totalHits: 0, items: [] }]))
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^```/.test(trimmed)) { inFence = !inFence; continue }
    if (inFence || /^#{1,6}\s+/.test(trimmed)) continue
    const lineNo = i + 1
    const sec = sectionFor(lineNo)
    const tbd = collectMatches(trimmed, TBD_RE)
    if (tbd.length) {
      ambiguities.push({ line: lineNo, section: sec, kind: 'tbd', terms: tbd, excerpt: excerptOf(trimmed) })
    } else {
      const vague = collectMatches(trimmed, VAGUE_RE)
      if (vague.length) {
        ambiguities.push({ line: lineNo, section: sec, kind: 'vague', terms: vague, excerpt: excerptOf(trimmed) })
      }
    }
    for (const sig of BOUNDARY_SIGNALS) {
      const hits = collectMatches(trimmed, sig.re)
      if (!hits.length) continue
      const grp = boundaryGroups[sig.key]
      grp.totalHits++
      if (grp.items.length < 20) {
        grp.items.push({ line: lineNo, section: sec, terms: hits.slice(0, 6), excerpt: excerptOf(trimmed) })
      }
    }
  }

  const recommendedPacks = [...new Set(
    Object.values(boundaryGroups).filter(g => g.totalHits > 0 && g.pack).map(g => g.pack)
  )]
  if (boundaryGroups.number.totalHits > 0 && !recommendedPacks.includes('text')) recommendedPacks.unshift('text')

  const featureOverview = summary.feature_files.map(file => {
    const exs = summary.examples.filter(e => e.source === file)
    const byScenario = new Map()
    for (const e of exs) {
      if (!byScenario.has(e.scenario)) {
        byScenario.set(e.scenario, { id: e.scenario, title: e.scenarioTitle, line: e.line, exampleCount: 0 })
      }
      byScenario.get(e.scenario).exampleCount++
    }
    return { file, scenarios: byScenario.size, examples: exs.length, items: [...byScenario.values()] }
  })

  let taskAlignment = null
  if (assessment) {
    const ruleIds = new Set(assessment.task.rules.map(r => r.id))
    const featureScenarioIds = [...new Set(summary.examples.map(e => e.scenario))]
    const featSet = new Set(featureScenarioIds)
    taskAlignment = {
      rulesCount: assessment.task.rules.length,
      untrackedFeatureScenarios: featureScenarioIds.filter(id => !ruleIds.has(id)),
      rulesWithoutFeature: assessment.task.rules.map(r => r.id).filter(id => !featSet.has(id))
    }
  }

  return {
    project, task_id: taskId, mode: summary.mode,
    source_digest: summary.source_digest,
    task_digest: summary.task_digest,
    totalLines: lines.length,
    nonEmptyLines: lines.filter(l => l.trim()).length,
    sections,
    ambiguities,
    boundaryHints: boundaryGroups,
    recommendedPacks,
    featureOverview,
    taskAlignment,
    execution_enabled: false
  }
}

// ============================================================================
// 2. lintPlan：一次吐全全部结构/语义阻断错误 + 规格质量 Linting 警告
// ============================================================================
function parsePlanRaw(rawText) {
  const doc = parseDocument(rawText, { prettyErrors: false, stringKeys: true, uniqueKeys: true })
  if (doc.errors.length || doc.warnings.length) {
    const issues = [...doc.errors, ...doc.warnings].map(e => {
      const line = e.linePos?.[0]?.line
      return (line ? `第 ${line} 行：` : '') + String(e.message || 'YAML 语法无效').split('\n')[0]
    })
    return { design: null, yamlErrors: issues }
  }
  try {
    return { design: doc.toJS({ maxAliasCount: 0 }), yamlErrors: [] }
  } catch {
    return { design: null, yamlErrors: ['YAML 包含不允许的别名或无法转换为对象'] }
  }
}

export function lintPlan(project, taskId, root = ROOT) {
  const { summary, lines, assessment } = intake(project, taskId, root)
  const errors = []
  const warnings = []
  const addErr = (code, message, target) => errors.push({ level: 'error', code, message, ...(target ? { target } : {}) })
  const addWarn = (code, message, target) => warnings.push({ level: 'warning', code, message, ...(target ? { target } : {}) })

  if (!assessment) {
    addErr('missing_task', '尚未整理项目配置或验收任务（tasks/' + taskId + '.md）')
    return { ok: false, project, task_id: taskId, errors, warnings, stats: { rules: 0, cases: 0, examples: summary.examples.length }, execution_enabled: false }
  }
  const { task } = assessment
  const planFile = inspect(root, ['projects', project, 'plans', taskId + '.yaml'], true)
  if (!planFile) {
    addErr('missing_plan', '缺少计划文件 projects/' + project + '/plans/' + taskId + '.yaml（可先运行 lab scaffold-plan 生成骨架）')
    return { ok: false, project, task_id: taskId, errors, warnings, stats: { rules: task.rules.length, cases: 0, examples: summary.examples.length }, execution_enabled: false }
  }

  const { design, yamlErrors } = parsePlanRaw(text(planFile))
  if (yamlErrors.length || !design || typeof design !== 'object') {
    for (const msg of (yamlErrors.length ? yamlErrors : ['计划 YAML 顶层必须为对象'])) addErr('yaml_syntax', msg)
    return { ok: false, project, task_id: taskId, errors, warnings, stats: { rules: task.rules.length, cases: 0, examples: summary.examples.length }, execution_enabled: false }
  }

  // Schema 全量报错（不截断）
  for (const msg of validateAll('plan', design)) {
    addErr('schema_violation', 'plan ' + msg)
  }

  // 元数据与摘要一致性
  for (const key of ['project', 'task_id', 'baseline']) {
    if (design[key] !== undefined && design[key] !== task[key]) {
      addErr('meta_mismatch', `计划 ${key}（${design[key]}）与任务（${task[key]}）不一致`, key)
    }
  }
  if (design.source_digest && design.source_digest !== summary.source_digest) {
    addErr('source_digest_drift', 'source_digest 已变化，需核对需求和用例后重新评审（建议运行 lab impact 精确定位受影响规则）', 'source_digest')
  }
  if (design.task_digest && design.task_digest !== summary.task_digest) {
    addErr('task_digest_drift', 'task_digest 已变化，需核对任务规则后重新评审', 'task_digest')
  }

  const rules = new Map(task.rules.map(r => [r.id, r]))
  const traces = new Map()
  if (Array.isArray(design.trace)) {
    for (const t of design.trace) {
      if (!t || typeof t !== 'object') continue
      if (!rules.has(t.rule)) {
        addErr('unknown_trace_rule', 'trace 引用了任务中不存在的规则：' + t.rule, t.rule)
        continue
      }
      if (traces.has(t.rule)) {
        addErr('duplicate_trace_rule', 'trace 重复声明了规则：' + t.rule, t.rule)
        continue
      }
      traces.set(t.rule, t)
      if (Array.isArray(t.lines)) {
        const badLines = t.lines.filter(n => !Number.isInteger(n) || n < 1 || !lines[n - 1]?.trim())
        if (badLines.length) {
          addErr('invalid_trace_line', `规则 ${t.rule} 的 trace.lines 包含不存在或空白行号：${badLines.join('、')}`, t.rule)
        }
        // 质量提醒：核对 task.rules[].basis 里的行号文字是否与 trace.lines 一致
        const ruleObj = rules.get(t.rule)
        const basisLines = parseBasisLines(ruleObj?.basis)
        if (basisLines.length && !badLines.length) {
          const traceSorted = [...new Set(t.lines)].sort((a, b) => a - b)
          if (basisLines.join(',') !== traceSorted.join(',')) {
            addWarn(
              'basis_line_mismatch',
              `规则 ${t.rule} 在 tasks/${taskId}.md 的 basis 写明行号 [${basisLines.join(', ')}]，与 plan.yaml trace.lines [${traceSorted.join(', ')}] 不一致`,
              t.rule
            )
          }
        }
      }
    }
  }
  const missingTraceRules = [...rules.keys()].filter(id => !traces.has(id))
  if (missingTraceRules.length) {
    addErr('missing_trace_rule', '以下验收规则在 trace 中缺少需求出处：' + missingTraceRules.join('、'), missingTraceRules.join(','))
  }

  const mappedExamples = new Set()
  const seenCases = new Set()
  const coveredFormalRules = new Set()
  const casesByRule = new Map()
  const missingPageIds = []
  const questionText = Array.isArray(design.questions) ? design.questions.join('\n') : ''

  if (Array.isArray(design.cases)) {
    for (const c of design.cases) {
      if (!c || typeof c !== 'object') continue
      const cid = c.id || '(未命名用例)'
      if (seenCases.has(cid)) addErr('duplicate_case_id', '用例编号重复：' + cid, cid)
      else seenCases.add(cid)

      if (!rules.has(c.rule)) {
        addErr('unknown_case_rule', `用例 ${cid} 关联了未知规则：${c.rule}`, cid)
      } else {
        if (!casesByRule.has(c.rule)) casesByRule.set(c.rule, [])
        casesByRule.get(c.rule).push(c)
      }

      if ((c.readiness === '可排期') !== !c.blocker) {
        addErr('blocker_mismatch', `用例 ${cid} 的准备度（${c.readiness}）与 blocker 字段不匹配`, cid)
      }
      if (c.origin === '探索' && c.readiness !== '待确认') {
        addErr('explore_must_wait', `探索类用例 ${cid} 的准备度必须为「待确认」`, cid)
      }
      if ((c.origin === 'Feature') !== !!c.example) {
        addErr('feature_example_mismatch', `用例 ${cid}：来源为 Feature 时必须填写 example，非 Feature 用例不能占用 example`, cid)
      }
      if (c.example) {
        const f = summary.examples.find(e => e.key === c.example)
        if (!f) {
          addErr('unknown_example', `用例 ${cid} 引用的 Feature 实例不存在：${c.example}`, cid)
        } else if (f.scenario !== c.rule) {
          addErr('example_rule_mismatch', `用例 ${cid} 引用的 Feature 实例 ${c.example} 属于场景 ${f.scenario}，与用例规则 ${c.rule} 不一致`, cid)
        } else {
          mappedExamples.add(c.example)
        }
      }
      if (c.origin !== '探索' && rules.has(c.rule)) coveredFormalRules.add(c.rule)

      // 质量层 Linting
      if (typeof c.expected === 'string') {
        const trimmedExp = c.expected.trim()
        const pure = trimmedExp.replace(/[，。,.；;：:！!？?\s]/g, '')
        if (VAGUE_EXPECTED_RE.test(trimmedExp) || pure.length < 5) {
          addWarn('vague_expected', `用例 ${cid} 的预期结果「${trimmedExp}」过于笼统，建议补充明确可观测结果`, cid)
        }
      }
      if (Array.isArray(c.steps)) {
        if (c.steps.length > 8) {
          addWarn('imperative_steps', `用例 ${cid} 包含 ${c.steps.length} 个步骤，偏冗长，建议提炼业务意图或拆分用例`, cid)
        } else if (c.steps.some(st => typeof st === 'string' && IMPERATIVE_LOCATOR_RE.test(st))) {
          addWarn('imperative_steps', `用例 ${cid} 步骤中混入了底层 DOM/XPath 选择器，建议保持业务可读描述`, cid)
        }
      }
      if (!c.page) missingPageIds.push(cid)

      // 歧义原文行却标可排期
      if (c.readiness === '可排期' && traces.has(c.rule)) {
        const t = traces.get(c.rule)
        const refText = (t.lines || []).map(n => lines[n - 1] || '').join(' ')
        const tbdHits = collectMatches(refText, TBD_RE)
        if (tbdHits.length && !questionText.includes(c.rule) && !questionText.includes(cid)) {
          addWarn('tbd_marked_ready', `用例 ${cid} 标记为「可排期」，但关联需求行包含待定词（${tbdHits.join('、')}），请核实是否应转「待确认」或记入 questions`, cid)
        }
      }
    }
  }

  const missingFormalRules = [...rules.keys()].filter(id => !coveredFormalRules.has(id))
  if (missingFormalRules.length) {
    addErr('missing_formal_case', '存在未设计正式用例（origin !== 探索）的验收规则：' + missingFormalRules.join('、'), missingFormalRules.join(','))
  }

  const unmappedExamples = summary.examples.filter(e => !mappedExamples.has(e.key))
  if (unmappedExamples.length) {
    const desc = unmappedExamples.map(e => `${e.key}（${e.source} L${e.exampleLine ?? e.line}）`).join('、')
    addErr('unmapped_feature_example', `存在 ${unmappedExamples.length} 个未映射的 Feature 实例：${desc}`, unmappedExamples.map(e => e.key).join(','))
  }

  // 规则级质量检查：缺少负向/边界覆盖、同规则重复标题
  for (const [ruleId, group] of casesByRule.entries()) {
    const titles = new Map()
    for (const c of group) {
      const k = normalizeLine(c.title)
      if (titles.has(k)) {
        addWarn('duplicate_case_title', `规则 ${ruleId} 下用例 ${titles.get(k)} 与 ${c.id} 标题重复：「${k}」`, c.id)
      } else {
        titles.set(k, c.id)
      }
    }
    const formal = group.filter(c => c.origin !== '探索')
    if (formal.length > 0) {
      const hasNegativeOrBoundary = formal.some(c => {
        if (['boundary', 'permission', 'ui_interaction'].includes(c.category)) return true
        const cleaned = [c.title, c.setup, ...(c.steps || []), c.expected].join(' ').replace(NEGATIVE_BOILERPLATE_RE, '')
        return NEGATIVE_HINT_RE.test(cleaned)
      })
      if (!hasNegativeOrBoundary) {
        addWarn('missing_negative_or_boundary', `规则 ${ruleId} 当前仅有正向用例（${formal.length} 条），建议核对是否需补充空值/异常/边界或权限用例`, ruleId)
      }
    }
  }

  if (missingPageIds.length) {
    const sample = missingPageIds.slice(0, 6).join('、') + (missingPageIds.length > 6 ? ` 等共 ${missingPageIds.length} 条` : '')
    addWarn('missing_page', `以下用例未填写可读的 page（所在页面路径）字段，建议补全以提升报告可读性：${sample}`)
  }

  return {
    ok: errors.length === 0,
    project, task_id: taskId,
    errors,
    warnings,
    stats: {
      rules: task.rules.length,
      cases: Array.isArray(design.cases) ? design.cases.length : 0,
      examples: summary.examples.length,
      errorCount: errors.length,
      warningCount: warnings.length
    },
    execution_enabled: false
  }
}

// ============================================================================
// 快照读写：在 .local/projects/<project>/plan-snapshots/<task>.json 记录规则行指纹
// ============================================================================
export function savePlanSnapshot(project, taskId, design, lines, summary, root = ROOT) {
  try {
    if (!isId(project) || !isId(taskId) || !design || !Array.isArray(design.trace)) return null
    const dir = ensureDir(root, ['.local', 'projects', project, 'plan-snapshots'])
    const rules = {}
    for (const t of design.trace) {
      const ruleId = t.rule || t.id
      if (!ruleId || !Array.isArray(t.lines)) continue
      const texts = t.lines.map(n => normalizeLine(lines[n - 1] ?? ''))
      rules[ruleId] = {
        lines: [...t.lines],
        texts,
        digests: texts.map(lineHash)
      }
    }
    const payload = {
      version: 1,
      saved_at: new Date().toISOString(),
      project, task_id: taskId,
      source_digest: design.source_digest,
      task_digest: design.task_digest,
      examples: (summary?.examples || []).map(e => e.key),
      rules
    }
    const outPath = join(dir, taskId + '.json')
    writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n')
    return toPosix(relative(root, outPath))
  } catch {
    return null
  }
}

// ============================================================================
// 3. scaffoldPlan：确定性生成 plan.yaml 骨架，支持 --merge 安全增量合入
// ============================================================================
function nextCaseIdGenerator(existingIds) {
  let prefix = 'T-', width = 2, maxNum = 0
  for (const id of existingIds) {
    const m = /^([A-Za-z][A-Za-z0-9._-]*?[-_])(\d+)$/.exec(id)
    if (m) {
      if (maxNum === 0) { prefix = m[1]; width = m[2].length }
      const n = Number(m[2])
      if (m[1] === prefix && n > maxNum) maxNum = n
    }
  }
  const used = new Set(existingIds)
  return () => {
    let candidate
    do {
      maxNum++
      candidate = prefix + String(maxNum).padStart(width, '0')
    } while (used.has(candidate))
    used.add(candidate)
    return candidate
  }
}

function defaultTraceLines(rule, lines, fallbackLine, todo) {
  const parsed = parseBasisLines(rule.basis).filter(n => lines[n - 1]?.trim())
  if (parsed.length) return parsed
  todo.push(`规则 ${rule.id} 未从 basis 自动解析到有效需求行号，暂填第 ${fallbackLine} 行，请核实后调整`)
  return [fallbackLine]
}

function makeFeatureCase(nextId, rule, ex) {
  const loc = `${ex.source} L${ex.exampleLine ?? ex.line}`
  const titleCore = ex.scenarioTitle ? `${ex.scenarioTitle}（${ex.key}）` : `${rule.id} Feature 实例 ${ex.key}`
  return {
    id: nextId(),
    rule: rule.id,
    title: `${titleCore} · ${loc}`,
    category: 'functional',
    priority: 'P1',
    origin: 'Feature',
    example: ex.key,
    readiness: '可排期',
    setup: '按授权测试身份与对应场景前置样本准备条件（请按实际规则细化）',
    steps: [`对照 ${loc} 的给定条件进入对应入口`, '执行场景触发操作并核对页面与接口反馈'],
    expected: rule.expected,
    evidence: '留存脱敏页面截图或接口响应摘要'
  }
}

function makeRequirementCase(nextId, rule) {
  return {
    id: nextId(),
    rule: rule.id,
    title: `${rule.id} 主路径验证（请按场景细化标题）`,
    category: 'functional',
    priority: 'P1',
    origin: '需求',
    readiness: '可排期',
    setup: '按授权测试身份与规则前置样本准备条件（请按实际规则细化）',
    steps: ['进入该规则对应的业务入口页面', '按需求条件执行操作并观察页面状态与提示'],
    expected: rule.expected,
    evidence: '留存脱敏页面截图或接口响应摘要'
  }
}

export function scaffoldPlan(project, taskId, { merge = false, dryRun = false, root = ROOT } = {}) {
  if (!dryRun) workOnly(root)
  const { summary, lines, assessment } = intake(project, taskId, root)
  requireInput(assessment, '请先整理项目配置与验收任务（tasks/' + taskId + '.md），再生成计划骨架')
  const { task, body } = assessment
  const fallbackLine = lines.findIndex(l => l.trim() && !l.trim().startsWith('#')) + 1
  requireInput(fallbackLine > 0, '需求缺少有效正文行')

  const planRel = `projects/${project}/plans/${taskId}.yaml`
  const existingPath = inspect(root, ['projects', project, 'plans', taskId + '.yaml'], true)
  if (existingPath && !merge) {
    throw new InputError(`计划文件已存在（${planRel}）。如需保留现有用例并增量合并新增规则/Feature，请追加 --merge`)
  }

  const todo = []
  const examplesByRule = new Map()
  for (const ex of summary.examples) {
    if (!examplesByRule.has(ex.scenario)) examplesByRule.set(ex.scenario, [])
    examplesByRule.get(ex.scenario).push(ex)
  }

  let design
  const addedTraces = []
  const addedCases = []
  const obsoleteRules = []
  const obsoleteExamples = []
  const unalignedTraces = []
  const mode = existingPath ? 'merged' : 'created'

  if (!existingPath) {
    const firstHeading = body.split('\n').map(s => s.trim()).find(s => s.startsWith('#'))?.replace(/^#+\s*/, '').trim()
    const firstPara = body.split('\n').map(s => s.trim()).find(s => s && !s.startsWith('#'))
    const nextId = nextCaseIdGenerator([])
    const trace = []
    const cases = []

    for (const rule of task.rules) {
      const ruleLines = defaultTraceLines(rule, lines, fallbackLine, todo)
      trace.push({ rule: rule.id, lines: ruleLines })
      addedTraces.push(rule.id)

      const matched = examplesByRule.get(rule.id) || []
      if (matched.length) {
        for (const ex of matched) {
          const item = makeFeatureCase(nextId, rule, ex)
          cases.push(item)
          addedCases.push(item.id)
        }
      } else {
        const item = makeRequirementCase(nextId, rule)
        cases.push(item)
        addedCases.push(item.id)
      }
    }

    // 检查是否存在 Feature 场景尚未在 tasks/<t>.md 建模
    const ruleSet = new Set(task.rules.map(r => r.id))
    const missingFeatureRules = [...examplesByRule.keys()].filter(id => !ruleSet.has(id))
    if (missingFeatureRules.length) {
      todo.push(`Feature 中存在尚未写入 tasks/${taskId}.md 的场景规则：${missingFeatureRules.join('、')}，请先补充任务规则再重新 merge`)
    }

    design = {
      version: '1.0',
      project,
      task_id: taskId,
      baseline: task.baseline,
      source_digest: summary.source_digest,
      task_digest: summary.task_digest,
      title: firstHeading || `${taskId} 验收测试计划`,
      objective: firstPara || `核对 ${taskId} 已确认验收规则与边界条件（请据需求完善目标）`,
      method: ['对照已确认需求与授权测试样本逐条验证，记录可观察预期与脱敏证据'],
      prerequisites: ['已获授权的测试环境与只读测试身份（请按模块细化前置条件）'],
      data: ['使用脱敏测试样本与边界样例（请按实际模块补齐样本口径）'],
      exclusions: ['未授权模块、生产环境与未明确口径项（请按实际范围调整）'],
      questions: [],
      trace,
      cases
    }
    todo.push('请为每条用例补充可读的 page（所在页面路径）、细化操作 steps，并按规则补充空值/异常/边界/权限用例与 questions')
  } else {
    const { design: existing, yamlErrors } = parsePlanRaw(text(existingPath))
    requireInput(!yamlErrors.length && existing && typeof existing === 'object', '现有计划 YAML 无法解析，请先修复语法：' + yamlErrors.join('；'))
    design = structuredClone(existing)
    design.baseline = task.baseline
    design.source_digest = summary.source_digest
    design.task_digest = summary.task_digest
    if (!Array.isArray(design.trace)) design.trace = []
    if (!Array.isArray(design.cases)) design.cases = []

    const ruleMap = new Map(task.rules.map(r => [r.id, r]))
    const existingTraceSet = new Set(design.trace.map(t => t?.rule).filter(Boolean))
    const existingExampleSet = new Set(design.cases.map(c => c?.example).filter(Boolean))
    const nextId = nextCaseIdGenerator(design.cases.map(c => c?.id).filter(Boolean))

    // 记录已废止的旧规则和旧 Feature 实例（保守保留不擅删，由人/AI 核实）
    for (const t of design.trace) {
      if (t?.rule && !ruleMap.has(t.rule)) obsoleteRules.push(t.rule)
    }
    const validExKeys = new Set(summary.examples.map(e => e.key))
    for (const c of design.cases) {
      if (c?.example && !validExKeys.has(c.example)) obsoleteExamples.push({ caseId: c.id, example: c.example })
    }

    // 追加缺失的 trace
    for (const rule of task.rules) {
      if (!existingTraceSet.has(rule.id)) {
        const ruleLines = defaultTraceLines(rule, lines, fallbackLine, todo)
        design.trace.push({ rule: rule.id, lines: ruleLines })
        existingTraceSet.add(rule.id)
        addedTraces.push(rule.id)
      }
    }

    // 追加未映射的 Feature 实例用例
    for (const ex of summary.examples) {
      if (existingExampleSet.has(ex.key)) continue
      const rule = ruleMap.get(ex.scenario)
      if (!rule) {
        todo.push(`Feature 实例 ${ex.key} 所属场景 ${ex.scenario} 尚未加入 tasks/${taskId}.md，已跳过自动追加`)
        continue
      }
      const item = makeFeatureCase(nextId, rule, ex)
      design.cases.push(item)
      existingExampleSet.add(ex.key)
      addedCases.push(item.id)
    }

    // 为仍无正式用例的新规则补 1 条需求骨架用例
    const coveredFormal = new Set(design.cases.filter(c => c?.origin !== '探索' && ruleMap.has(c?.rule)).map(c => c.rule))
    for (const rule of task.rules) {
      if (!coveredFormal.has(rule.id)) {
        const item = makeRequirementCase(nextId, rule)
        design.cases.push(item)
        coveredFormal.add(rule.id)
        addedCases.push(item.id)
      }
    }

    // 检查既有 trace.lines 是否出现空行/越界或与更新后的 task basis 行号失配（避免隐藏错误延迟到只读阶段引爆）
    for (const t of design.trace) {
      if (!t?.rule || !ruleMap.has(t.rule)) continue
      const curLines = Array.isArray(t.lines) ? t.lines : []
      const invalidLines = curLines.filter(n => !Number.isInteger(n) || n < 1 || !lines[n - 1]?.trim())
      const basisLines = parseBasisLines(ruleMap.get(t.rule)?.basis)
      const sortedCur = [...new Set(curLines)].sort((a, b) => a - b)
      const mismatch = basisLines.length > 0 && basisLines.join(',') !== sortedCur.join(',')
      if (invalidLines.length || mismatch) {
        unalignedTraces.push({ rule: t.rule, currentLines: curLines, basisLines, invalidLines })
      }
    }

    if (unalignedTraces.length) {
      const detail = unalignedTraces.map(u =>
        `${u.rule}（当前 L[${u.currentLines.join(',')}]` +
        (u.basisLines.length ? ` vs basis L[${u.basisLines.join(',')}]` : '') +
        (u.invalidLines.length ? `，含空白/越界行 ${u.invalidLines.join('、')}` : '') + '）'
      ).join('；')
      todo.unshift(`以下既有规则的 trace.lines 尚未与最新需求/任务行号对齐，已保留旧基线快照（请核对并修正后运行 lint-plan）：${detail}`)
    }
    if (obsoleteRules.length) todo.push(`以下旧规则已从 tasks/${taskId}.md 移除，已暂留待人工确认清理：${obsoleteRules.join('、')}`)
    if (obsoleteExamples.length) todo.push(`以下旧 Feature 实例已失效，请核实对应历史用例：${obsoleteExamples.map(x => `${x.caseId}(${x.example})`).join('、')}`)
    todo.push('增量合入仅刷新骨架与摘要，请结合 lab impact 复核受需求变更影响的既有预期后再评审')
  }

  const yamlText = stringify(design, { lineWidth: 120 })
  if (!dryRun) {
    ensureDir(root, ['projects', project, 'plans'])
    writeFileSync(join(root, 'projects', project, 'plans', taskId + '.yaml'), yamlText)
    // 仅在首次创建或合并后所有既有规则行号均已对齐时刷新本机基线快照，防止未对齐时冲毁旧 impact 基线
    if (mode === 'created' || unalignedTraces.length === 0) {
      savePlanSnapshot(project, taskId, design, lines, summary, root)
    }
  }

  return {
    status: mode,
    dryRun,
    project, task_id: taskId,
    path: planRel,
    rules: design.trace.length,
    cases: design.cases.length,
    addedTraces,
    addedCases,
    unalignedTraces,
    obsoleteRules,
    obsoleteExamples,
    todo,
    ...(dryRun ? { preview: yamlText } : {}),
    execution_enabled: false
  }
}

// ============================================================================
// 4. analyzeImpact：Doorstop 式单条规则内容指纹 + 行号平移检测与安全 --rebase-lines
// ============================================================================
function resolveExternalOrRelFile(rawPath, root) {
  requireInput(typeof rawPath === 'string' && rawPath.trim(), '必须提供有效的旧版需求文件路径')
  const raw = rawPath.trim()
  if (isAbsolute(raw)) {
    requireInput(!/^[\\/]{2}/.test(raw) && !raw.slice(2).includes(':'), '外部基线文件路径不合法')
    const full = resolve(raw), drive = parse(full).root
    return inspect(drive, full.slice(drive.length).split(sep).filter(Boolean))
  }
  const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  requireInput(segs.length > 0 && segs.every(s => s !== '.' && s !== '..'), '相对路径不允许穿越目录')
  return inspect(root, segs)
}

function loadFeatureRawForDigest(root, project, taskId) {
  const binding = inspect(root, ['.local', 'projects', project, taskId + '.sources.json'], true)
  if (binding) return null
  const input = ['projects', project, 'requirements']
  const features = []
  const single = inspect(root, [...input, taskId + '.feature'], true)
  if (single) features.push({ name: taskId + '.feature', raw: text(single) })
  const dir = inspect(root, [...input, taskId], true, true)
  if (dir) {
    for (const e of readdirSync(dir, { withFileTypes: true }).filter(x => !x.isSymbolicLink() && x.isFile() && x.name.endsWith('.feature')).sort((a, b) => a.name.localeCompare(b.name))) {
      features.push({ name: e.name, raw: text(inspect(root, [...input, taskId, e.name])) })
    }
  }
  if (!features.length) return null
  return features.length === 1 ? features[0].raw : features.map(f => [f.name, f.raw])
}

function loadBaselineForImpact(root, project, taskId, design, fromPath) {
  if (fromPath) {
    const f = resolveExternalOrRelFile(fromPath, root)
    const oldLines = text(f).split('\n')
    const ruleTexts = new Map()
    for (const t of (design.trace || [])) {
      ruleTexts.set(t.rule, (t.lines || []).map(n => normalizeLine(oldLines[n - 1] ?? '')))
    }
    return { source: 'explicit_file', detail: toPosix(relative(root, f)) || fromPath, ruleTexts, exact: true }
  }

  // 检查 _history/<task>/*.md 与本机 .local/projects/<project>/plan-snapshots/<task>.json
  const histDir = inspect(root, ['projects', project, 'requirements', '_history', taskId], true, true)
  const histFiles = histDir
    ? readdirSync(histDir, { withFileTypes: true })
        .filter(e => !e.isSymbolicLink() && e.isFile() && e.name.endsWith('.md') && e.name !== 'changelog.md')
        .map(e => join(histDir, e.name)).sort().reverse()
    : []

  const featInput = loadFeatureRawForDigest(root, project, taskId)
  for (const hf of histFiles) {
    const raw = text(hf)
    if (digest([raw, featInput]) === design.source_digest || digest([raw, null]) === design.source_digest) {
      const oldLines = raw.split('\n')
      const ruleTexts = new Map()
      for (const t of (design.trace || [])) {
        ruleTexts.set(t.rule, (t.lines || []).map(n => normalizeLine(oldLines[n - 1] ?? '')))
      }
      return { source: 'history_exact_digest', detail: toPosix(relative(root, hf)), ruleTexts, exact: true }
    }
  }

  const snapPath = inspect(root, ['.local', 'projects', project, 'plan-snapshots', taskId + '.json'], true)
  let snap = null
  if (snapPath) {
    try { snap = JSON.parse(readFileSync(snapPath, 'utf8')) } catch {}
  }
  if (snap && snap.source_digest === design.source_digest && snap.rules) {
    const ruleTexts = new Map()
    for (const [rid, entry] of Object.entries(snap.rules)) {
      if (Array.isArray(entry?.texts)) ruleTexts.set(rid, entry.texts.map(normalizeLine))
    }
    return { source: 'local_snapshot_exact', detail: toPosix(relative(root, snapPath)), ruleTexts, exact: true }
  }

  if (histFiles.length) {
    const hf = histFiles[0]
    const oldLines = text(hf).split('\n')
    const ruleTexts = new Map()
    for (const t of (design.trace || [])) {
      ruleTexts.set(t.rule, (t.lines || []).map(n => normalizeLine(oldLines[n - 1] ?? '')))
    }
    return { source: 'history_latest', detail: toPosix(relative(root, hf)), ruleTexts, exact: false }
  }

  if (snap && snap.rules) {
    const ruleTexts = new Map()
    for (const [rid, entry] of Object.entries(snap.rules)) {
      if (Array.isArray(entry?.texts)) ruleTexts.set(rid, entry.texts.map(normalizeLine))
    }
    return { source: 'local_snapshot_latest', detail: toPosix(relative(root, snapPath)), ruleTexts, exact: false }
  }

  return null
}

function similarity(a, b) {
  const s1 = normalizeLine(a), s2 = normalizeLine(b)
  if (!s1 || !s2) return 0
  if (s1 === s2) return 1
  const bigrams = s => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    if (set.size === 0) set.add(s)
    return set
  }
  const g1 = bigrams(s1), g2 = bigrams(s2)
  let inter = 0
  for (const x of g1) if (g2.has(x)) inter++
  return (2 * inter) / (g1.size + g2.size)
}

function locateShiftedLines(oldLines, oldTexts, currentNormalized) {
  if (!oldLines.length || oldTexts.some(t => !t)) return { matched: false, reason: 'empty_baseline' }
  const isContiguous = oldLines.every((n, i) => i === 0 || n === oldLines[i - 1] + 1)
  if (isContiguous) {
    const hits = []
    for (let i = 0; i <= currentNormalized.length - oldTexts.length; i++) {
      let ok = true
      for (let j = 0; j < oldTexts.length; j++) {
        if (currentNormalized[i + j] !== oldTexts[j]) { ok = false; break }
      }
      if (ok) hits.push(i + 1)
    }
    if (hits.length === 1) {
      const start = hits[0]
      return { matched: true, newLines: oldTexts.map((_, idx) => start + idx), offset: start - oldLines[0] }
    }
    return { matched: false, reason: hits.length > 1 ? 'multiple_matches' : 'text_changed' }
  }
  // 非连续行号：每行必须在新文档中唯一出现且顺序保持一致
  const located = []
  for (const txt of oldTexts) {
    const hits = []
    for (let i = 0; i < currentNormalized.length; i++) {
      if (currentNormalized[i] === txt) hits.push(i + 1)
    }
    if (hits.length !== 1) return { matched: false, reason: hits.length > 1 ? 'multiple_matches' : 'text_changed' }
    located.push(hits[0])
  }
  for (let i = 1; i < located.length; i++) {
    if (located[i] <= located[i - 1]) return { matched: false, reason: 'reordered' }
  }
  return { matched: true, newLines: located, offset: located[0] - oldLines[0] }
}

function rebaseTaskBasis(root, project, taskId, shiftedMap) {
  const taskPath = inspect(root, ['projects', project, 'tasks', taskId + '.md'], true)
  if (!taskPath || !shiftedMap.size) return []
  const raw = text(taskPath)
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw)
  if (!m) return []
  const doc = parseDocument(m[1], { prettyErrors: false, stringKeys: true, uniqueKeys: true })
  if (doc.errors.length) return []
  const obj = doc.toJS({ maxAliasCount: 0 })
  if (!Array.isArray(obj?.rules)) return []
  const updatedRules = []
  for (const r of obj.rules) {
    const info = shiftedMap.get(r.id)
    if (!info || typeof r.basis !== 'string') continue
    const oldBasisLines = parseBasisLines(r.basis)
    const oldSorted = [...info.oldLines].sort((a, b) => a - b)
    if (!oldBasisLines.length || oldBasisLines.join(',') !== oldSorted.join(',')) continue
    let nextBasis = r.basis
    if (oldSorted.length === 1 && info.newLines.length === 1) {
      nextBasis = nextBasis
        .replace(new RegExp(`第\\s*${oldSorted[0]}\\s*行`, 'g'), `第${info.newLines[0]}行`)
        .replace(new RegExp(`(^|[^A-Za-z0-9_-])L${oldSorted[0]}(?=$|[^A-Za-z0-9_-])`, 'g'), `$1L${info.newLines[0]}`)
    } else {
      const oldContig = oldSorted.every((n, i) => i === 0 || n === oldSorted[i - 1] + 1)
      const newContig = info.newLines.every((n, i) => i === 0 || n === info.newLines[i - 1] + 1)
      if (oldContig && newContig) {
        const a = oldSorted[0], b = oldSorted.at(-1), na = info.newLines[0], nb = info.newLines.at(-1)
        nextBasis = nextBasis
          .replace(new RegExp(`第\\s*${a}\\s*[-~至到]\\s*第?\\s*${b}\\s*行`, 'g'), `第${na}-${nb}行`)
          .replace(new RegExp(`(^|[^A-Za-z0-9_-])L${a}\\s*[-~]\\s*L?${b}(?=$|[^A-Za-z0-9_-])`, 'g'), `$1L${na}-L${nb}`)
      }
    }
    if (nextBasis !== r.basis) {
      r.basis = nextBasis
      updatedRules.push(r.id)
    }
  }
  if (updatedRules.length) {
    writeFileSync(taskPath, '---\n' + stringify(obj, { lineWidth: 120 }).trimEnd() + '\n---\n' + m[2])
  }
  return updatedRules
}

export function analyzeImpact(project, taskId, { fromPath = null, rebaseLines = false, acceptShift = false, root = ROOT } = {}) {
  if (rebaseLines || acceptShift) workOnly(root)
  const { summary, lines, assessment } = intake(project, taskId, root)
  requireInput(assessment, '尚未整理项目配置或验收任务（tasks/' + taskId + '.md）')
  const planPath = inspect(root, ['projects', project, 'plans', taskId + '.yaml'], true)
  requireInput(planPath, '缺少计划文件 projects/' + project + '/plans/' + taskId + '.yaml')

  const { design, yamlErrors } = parsePlanRaw(text(planPath))
  requireInput(!yamlErrors.length && design && typeof design === 'object', '计划 YAML 解析失败：' + yamlErrors.join('；'))

  const sourceChanged = design.source_digest !== summary.source_digest
  const taskChanged = design.task_digest !== summary.task_digest
  const currentNormalized = lines.map(normalizeLine)
  const baseline = loadBaselineForImpact(root, project, taskId, design, fromPath)

  const casesByRule = new Map()
  for (const c of (design.cases || [])) {
    if (!c?.rule) continue
    if (!casesByRule.has(c.rule)) casesByRule.set(c.rule, [])
    casesByRule.get(c.rule).push({ id: c.id, title: c.title, priority: c.priority, readiness: c.readiness })
  }

  const unchanged = []
  const shifted = []
  const suspect = []
  const shiftedMap = new Map()

  for (const t of (design.trace || [])) {
    const oldLines = Array.isArray(t.lines) ? t.lines : []
    const curTextsAtOld = oldLines.map(n => currentNormalized[n - 1] ?? '')
    const affectedCases = casesByRule.get(t.rule) || []

    if (!baseline || !baseline.ruleTexts.has(t.rule)) {
      const invalid = oldLines.filter(n => !currentNormalized[n - 1])
      if (!sourceChanged && !invalid.length) {
        unchanged.push({ rule: t.rule, lines: oldLines, affectedCasesCount: affectedCases.length })
      } else {
        suspect.push({
          rule: t.rule, oldLines, reason: invalid.length ? 'line_out_of_range' : 'no_baseline_snapshot',
          beforeTexts: [], currentAtOldLines: curTextsAtOld, affectedCases
        })
      }
      continue
    }

    const oldTexts = baseline.ruleTexts.get(t.rule)
    const exactSame = oldLines.length === oldTexts.length &&
      oldLines.every((n, i) => currentNormalized[n - 1] === oldTexts[i] && oldTexts[i] !== '')
    if (exactSame) {
      unchanged.push({ rule: t.rule, lines: oldLines, affectedCasesCount: affectedCases.length })
      continue
    }

    const moved = locateShiftedLines(oldLines, oldTexts, currentNormalized)
    if (moved.matched) {
      const item = { rule: t.rule, oldLines, newLines: moved.newLines, offset: moved.offset, affectedCasesCount: affectedCases.length }
      shifted.push(item)
      shiftedMap.set(t.rule, item)
    } else {
      // 寻找最相近的候选行用于辅助人工 diff
      let best = null
      const joinedBefore = oldTexts.join(' ')
      for (let i = 0; i < currentNormalized.length; i++) {
        if (!currentNormalized[i]) continue
        const score = similarity(joinedBefore, currentNormalized[i])
        if (score >= 0.35 && (!best || score > best.score)) best = { line: i + 1, score: Number(score.toFixed(2)), text: excerptOf(currentNormalized[i]) }
      }
      suspect.push({
        rule: t.rule,
        oldLines,
        reason: moved.reason,
        beforeTexts: oldTexts.map(s => excerptOf(s)),
        currentAtOldLines: curTextsAtOld.map(s => excerptOf(s)),
        nearestCandidate: best,
        affectedCases
      })
    }
  }

  // 任务规则增删 & Feature 示例增删
  const taskRuleIds = new Set(assessment.task.rules.map(r => r.id))
  const traceRuleIds = new Set((design.trace || []).map(t => t.rule))
  const addedRules = [...taskRuleIds].filter(id => !traceRuleIds.has(id))
  const removedRules = [...traceRuleIds].filter(id => !taskRuleIds.has(id))

  const mappedExKeys = new Set((design.cases || []).map(c => c?.example).filter(Boolean))
  const currentExKeys = new Set(summary.examples.map(e => e.key))
  const addedExamples = summary.examples.filter(e => !mappedExKeys.has(e.key)).map(e => ({ key: e.key, source: e.source, line: e.exampleLine ?? e.line }))
  const removedExamples = [...mappedExKeys].filter(k => !currentExKeys.has(k))

  let rebased = null
  if (rebaseLines && shifted.length) {
    for (const t of design.trace) {
      const s = shiftedMap.get(t.rule)
      if (s) t.lines = [...s.newLines]
    }
    const updatedTaskBasis = rebaseTaskBasis(root, project, taskId, shiftedMap)
    const pureShiftSafe = suspect.length === 0 && addedRules.length === 0 && removedRules.length === 0 &&
      addedExamples.length === 0 && removedExamples.length === 0 && baseline?.exact === true

    let digestUpdated = false
    if (acceptShift && pureShiftSafe) {
      const refreshed = intake(project, taskId, root).summary
      design.source_digest = refreshed.source_digest
      design.task_digest = refreshed.task_digest
      digestUpdated = true
    } else if (updatedTaskBasis.length && !taskChanged && !sourceChanged) {
      design.task_digest = intake(project, taskId, root).summary.task_digest
    }

    writeFileSync(planPath, stringify(design, { lineWidth: 120 }))
    if (digestUpdated) {
      savePlanSnapshot(project, taskId, design, lines, intake(project, taskId, root).summary, root)
    }
    rebased = {
      updatedPlanTraces: shifted.map(s => ({ rule: s.rule, from: s.oldLines, to: s.newLines })),
      updatedTaskBasis,
      digestUpdated,
      note: digestUpdated
        ? '已确认 0 条实质变更且仅发生纯行号平移，已同步刷新 plan.yaml 摘要。'
        : acceptShift
          ? '存在实质变更、增删规则/Feature 或非精确基线，已拒绝自动刷新 source_digest，请人工复核 suspect 用例后再更新。'
          : '仅安全平移了未变规则的行号，未改动 source_digest（如需同步刷新纯平移摘要可加 --accept-shift）。'
    }
  }

  const affectedCaseIds = [...new Set(suspect.flatMap(s => s.affectedCases.map(c => c.id)))]
  return {
    project, task_id: taskId,
    sourceChanged, taskChanged,
    baseline: baseline ? { source: baseline.source, detail: baseline.detail, exact: baseline.exact } : null,
    summary: {
      unchanged: unchanged.length,
      shifted: shifted.length,
      suspect: suspect.length,
      addedRules: addedRules.length,
      removedRules: removedRules.length,
      addedExamples: addedExamples.length,
      removedExamples: removedExamples.length,
      affectedCases: affectedCaseIds.length
    },
    unchanged, shifted, suspect,
    addedRules, removedRules, addedExamples, removedExamples,
    affectedCaseIds,
    rebased,
    execution_enabled: false
  }
}

// ============================================================================
// 5. generatePairwise：零依赖 Microsoft PICT 风格 All-Pairs（两两正交）组合生成器
// ============================================================================
export function loadPairwiseSpec(filePath, root = ROOT) {
  const f = resolveExternalOrRelFile(filePath, root)
  const ext = extname(f).toLowerCase()
  const raw = text(f)
  if (ext === '.json') {
    try { return JSON.parse(raw) } catch { throw new InputError('Pairwise 规格 JSON 解析失败') }
  }
  requireInput(ext === '.yaml' || ext === '.yml', 'Pairwise 规格文件仅支持 .json / .yaml / .yml')
  const doc = parseDocument(raw, { prettyErrors: false, stringKeys: true, uniqueKeys: true })
  requireInput(!doc.errors.length && !doc.warnings.length, 'Pairwise 规格 YAML 解析失败')
  try {
    return doc.toJS({ maxAliasCount: 0 })
  } catch {
    throw new InputError('Pairwise 规格 YAML 不允许使用锚点别名或存在非法结构')
  }
}

export function generatePairwise(rawSpec, { format = 'json' } = {}) {
  requireInput(rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec), 'Pairwise 参数规格必须为对象')
  requireInput(['json', 'markdown', 'gherkin', 'yaml'].includes(format), 'format 仅支持 json、markdown、gherkin、yaml')

  const hasFactors = rawSpec.factors && typeof rawSpec.factors === 'object' && !Array.isArray(rawSpec.factors)
  const factorsObj = hasFactors ? rawSpec.factors : rawSpec
  const excludeRaw = hasFactors && Array.isArray(rawSpec.exclude) ? rawSpec.exclude : []

  const origNames = Object.keys(factorsObj)
  requireInput(origNames.length >= 2 && origNames.length <= 12, 'Pairwise 维度数量须在 2 到 12 之间')

  const origFactors = origNames.map(name => {
    const vals = factorsObj[name]
    requireInput(Array.isArray(vals) && vals.length >= 1 && vals.length <= 20, `维度「${name}」的候选值须为 1~20 项数组`)
    const unique = [...new Set(vals.map(v => String(v)))]
    return { name, values: unique }
  })

  // 按取值数量降序排列内部维度（经典 IPO/PICT 启发式，压缩率更高）
  const ordered = [...origFactors].sort((a, b) => b.values.length - a.values.length || a.name.localeCompare(b.name))
  const dimIndex = new Map(ordered.map((f, i) => [f.name, i]))

  const excludes = excludeRaw.map((rule, idx) => {
    requireInput(rule && typeof rule === 'object' && !Array.isArray(rule), `exclude[${idx}] 必须为键值对象`)
    const entries = Object.entries(rule)
    requireInput(entries.length >= 1, `exclude[${idx}] 不能为空`)
    return entries.map(([k, v]) => {
      requireInput(dimIndex.has(k), `exclude[${idx}] 引用了未知维度：${k}`)
      const di = dimIndex.get(k)
      const valStr = String(v)
      const vi = ordered[di].values.indexOf(valStr)
      requireInput(vi >= 0, `exclude[${idx}] 中维度「${k}」不存在取值「${valStr}」`)
      return [di, vi]
    })
  })

  const violates = row => excludes.some(conds => conds.every(([di, vi]) => row[di] !== -1 && row[di] === vi))

  // 检查一个部分赋值是否至少能扩展出 1 条合法完整行（带搜索预算防极端全冲突约束卡死）
  function canExtend(row, pos = 0, budget = { left: 20000 }) {
    if (violates(row)) return false
    if (--budget.left <= 0) return false
    while (pos < ordered.length && row[pos] !== -1) pos++
    if (pos === ordered.length) return true
    for (let v = 0; v < ordered[pos].values.length; v++) {
      row[pos] = v
      if (canExtend(row, pos + 1, budget)) { row[pos] = -1; return true }
      if (budget.left <= 0) { row[pos] = -1; return false }
    }
    row[pos] = -1
    return false
  }

  const pairKey = (i, vi, j, vj) => `${i}:${vi}|${j}:${vj}`
  const uncovered = new Map()
  let excludedPairs = 0
  let totalRawPairs = 0

  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      for (let vi = 0; vi < ordered[i].values.length; vi++) {
        for (let vj = 0; vj < ordered[j].values.length; vj++) {
          totalRawPairs++
          requireInput(totalRawPairs <= 5000, '参数对规模超过 5000 上限，请精简维度或枚举值')
          const probe = new Array(ordered.length).fill(-1)
          probe[i] = vi
          probe[j] = vj
          if (excludes.length ? canExtend(probe) : true) {
            uncovered.set(pairKey(i, vi, j, vj), [i, vi, j, vj])
          } else {
            excludedPairs++
          }
        }
      }
    }
  }

  const totalReachablePairs = uncovered.size
  requireInput(totalReachablePairs > 0, '当前 exclude 互斥约束导致无任何合法组合可达（0 条可用组合），请检查并修正冲突规则')
  const rows = []
  const valUsage = ordered.map(f => new Array(f.values.length).fill(0))

  while (uncovered.size > 0 && rows.length < 500) {
    const [si, svi, sj, svj] = uncovered.values().next().value
    const row = new Array(ordered.length).fill(-1)
    row[si] = svi
    row[sj] = svj

    for (let d = 0; d < ordered.length; d++) {
      if (row[d] !== -1) continue
      let bestV = -1, bestGain = -1, bestUsage = Infinity
      for (let v = 0; v < ordered[d].values.length; v++) {
        row[d] = v
        if (excludes.length && !canExtend(row)) { row[d] = -1; continue }
        let gain = 0
        for (let k = 0; k < ordered.length; k++) {
          if (k === d || row[k] === -1) continue
          const key = d < k ? pairKey(d, v, k, row[k]) : pairKey(k, row[k], d, v)
          if (uncovered.has(key)) gain++
        }
        if (gain > bestGain || (gain === bestGain && valUsage[d][v] < bestUsage)) {
          bestGain = gain
          bestUsage = valUsage[d][v]
          bestV = v
        }
        row[d] = -1
      }
      requireInput(bestV >= 0, '无法在当前 exclude 约束下构造合法组合行')
      row[d] = bestV
    }

    rows.push(row)
    for (let i = 0; i < ordered.length; i++) {
      valUsage[i][row[i]]++
      for (let j = i + 1; j < ordered.length; j++) {
        uncovered.delete(pairKey(i, row[i], j, row[j]))
      }
    }
  }

  // 还原原始列顺序
  const cases = rows.map(row => {
    const obj = {}
    for (const name of origNames) {
      const di = dimIndex.get(name)
      obj[name] = ordered[di].values[row[di]]
    }
    return obj
  })

  const fullCartesian = origFactors.reduce((acc, f) => acc * f.values.length, 1)
  requireInput(cases.length > 0, '无法在当前 exclude 约束下构造合法组合行')
  const reductionPercent = fullCartesian > 0 ? Number((((fullCartesian - cases.length) / fullCartesian) * 100).toFixed(1)) : 0
  const coveredPairs = totalReachablePairs - uncovered.size
  const pairCoverage = totalReachablePairs > 0 ? Number(((coveredPairs / totalReachablePairs) * 100).toFixed(1)) : 0

  let rendered = null
  const escPipe = s => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  if (format === 'markdown') {
    const head = '| # | ' + origNames.map(escPipe).join(' | ') + ' |'
    const sepRow = '|---:|' + origNames.map(() => '---').join('|') + '|'
    const bodyRows = cases.map((r, idx) => `| ${idx + 1} | ${origNames.map(k => escPipe(r[k])).join(' | ')} |`)
    rendered = [head, sepRow, ...bodyRows].join('\n')
  } else if (format === 'gherkin') {
    const head = '  | ' + origNames.map(escPipe).join(' | ') + ' |'
    const bodyRows = cases.map(r => '  | ' + origNames.map(k => escPipe(r[k])).join(' | ') + ' |')
    rendered = ['例子:', head, ...bodyRows].join('\n')
  } else if (format === 'yaml') {
    rendered = stringify({ combinations: cases }, { lineWidth: 120 }).trimEnd()
  }

  return {
    factors: origNames,
    stats: {
      factorsCount: origNames.length,
      fullCartesian,
      generated: cases.length,
      reductionPercent,
      totalReachablePairs,
      coveredPairs,
      pairCoverage,
      excludedPairs
    },
    cases,
    ...(rendered !== null ? { rendered } : {}),
    execution_enabled: false
  }
}
