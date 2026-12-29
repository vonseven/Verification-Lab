import { createHash } from 'node:crypto'
import { isAbsolute, parse, resolve, sep } from 'node:path'
import { generateMessages } from '@cucumber/gherkin'
import { prepare } from './admission.mjs'
import { ROOT, isId, requireInput, InputError, inspect, text, yaml } from './config.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// 外部文件只从操作者的私有精确绑定读取。任务、计划和 Markdown 中的链接都不能指定文件。
function external(path, suffix) {
  requireInput(typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path) &&
    !path.slice(2).includes(':') && path.endsWith(suffix), '外部资料须为本机绝对路径 ' + suffix)
  const file = resolve(path), base = parse(file).root
  const source=inspect(base, file.slice(base.length).split(sep), true)
  requireInput(source,'本机绑定的 '+suffix+' 资料已移走或缺失。请核对本任务的 .sources.json。不会自动使用其他资料或历史结果。')
  return text(source)
}

function sources(root, project, task) {
  const binding = inspect(root, ['.local','projects',project,task + '.sources.json'], true)
  if (binding) {
    let s
    try { s = JSON.parse(text(binding)) } catch { throw new InputError('本机资料绑定格式错误') }
    requireInput(s?.project === project && s.task_id === task &&
      Object.keys(s).every(k => ['project','task_id','prd','feature'].includes(k)), '本机资料绑定与任务不匹配')
    return [external(s.prd, '.md'), s.feature === undefined ? null : external(s.feature, '.feature')]
  }
  const input = ['projects', project, 'requirements']
  const file = inspect(root, [...input, task+'.feature'], true)
  return [text(inspect(root, [...input, task+'.md'])), file ? text(file) : null]
}

// 使用官方编译结果关联示例行。只返回稳定编号与行号，不导出 Feature 正文及测试值。
function examples(raw) {
  let seq = 0
  const messages = generateMessages(raw, 'input.feature', 'text/x.cucumber.gherkin+plain',
    { includePickles: true, includeGherkinDocument: true, newId: () => String(++seq) })
  const failure = messages.find(m => m.parseError)?.parseError
  requireInput(!failure, 'Feature 解析失败，请检查行 ' + (failure?.source.location?.line ?? '?'))
  const scenarios = new Map(), ids = new Set(), rows = new Map()
  function visit(children) {
    for (const { rule, scenario } of children) {
      if (rule) visit(rule.children)
      if (!scenario) continue
      const tags = scenario.tags.map(t => t.name.slice(1)).filter(t => /^[\w.-]+-\d+$/.test(t))
      const id = tags[0] ?? 'L'+scenario.location.line
      requireInput(tags.length <= 1 && !ids.has(id), 'Feature 场景编号重复或不唯一，见第 '+scenario.location.line+' 行')
      ids.add(id)
      scenarios.set(scenario.id, { id, line: scenario.location.line, count: 0 })
      for (const group of scenario.examples) {
        requireInput(group.tableBody.length, 'Feature 示例表没有数据行')
        for (const row of group.tableBody) rows.set(row.id, row.location.line)
      }
    }
  }
  visit(messages.find(m => m.gherkinDocument)?.gherkinDocument.feature?.children ?? [])
  const result = []
  for (const { pickle } of messages) {
    if (!pickle) continue
    const [scenarioId, row] = pickle.astNodeIds
    const s = scenarios.get(scenarioId)
    requireInput(s, '无法定位 Feature 示例')
    s.count++
    result.push({ key: s.id+'#'+s.count, scenario: s.id, line: s.line, exampleLine: rows.get(row) ?? null })
  }
  requireInput(result.length && [...scenarios.values()].every(s => s.count), 'Feature 没有完整的场景实例')
  return result
}

// 仅有一份需求文档也能进入。由现有 Agent 在本地将语义整理成 S1 任务和用例设计。
export function intake(project, taskId, root = ROOT) {
  requireInput(isId(project) && isId(taskId), '项目或任务标识无效')
  const [prd, feature] = sources(root, project, taskId)
  const lines = prd.split('\n')
  requireInput(lines.some(l=>l.trim() && !l.trim().startsWith('#')), '需求缺少正文')
  const assessment = inspect(root, ['projects',project,'tasks',taskId+'.md'], true)
    ? prepare(project, taskId, { root }) : null
  const summary = {
    project, task_id: taskId, mode: feature === null ? 'document' : 'document+feature',
    source_digest: digest([prd, feature]), task_digest: assessment ? digest([assessment.project,assessment.task,assessment.body]) : null,
    sections: lines.flatMap((s,i)=>/^#{1,6}\s/.test(s)?[i+1]:[]),
    examples: feature === null ? [] : examples(feature),
    execution_enabled: false
  }
  return { summary, lines, assessment }
}

export function plan(project, taskId, root = ROOT) {
  const { summary, lines, assessment } = intake(project, taskId, root)
  requireInput(assessment, '请先根据需求整理项目配置及验收任务')
  const { task, project: config } = assessment
  const design = yaml('plan', text(inspect(root, ['projects',project,'plans',taskId+'.yaml'])))
  for (const key of ['project','task_id','baseline']) requireInput(design[key] === task[key], '计划 '+key+' 与任务不一致')
  for (const key of ['source_digest','task_digest']) {
    requireInput(design[key] === summary[key], key+' 已变化，需核对需求和用例后重新评审')
  }
  const rules = new Map(task.rules.map(r => [r.id,r]))
  const traces = new Map()
  for (const t of design.trace) {
    requireInput(rules.has(t.rule) && !traces.has(t.rule), '需求关联缺失或重复 '+t.rule)
    requireInput(t.lines.every(n => lines[n-1]?.trim()), '需求引用行不存在或为空 '+t.rule)
    traces.set(t.rule,t)
  }
  requireInput(traces.size === rules.size, '每条任务规则都要有需求出处')
  const mapped = new Set(), cases = new Set(), covered = new Set()
  for (const c of design.cases) {
    requireInput(!cases.has(c.id) && rules.has(c.rule), '用例编号重复或关联未知规则 '+c.id)
    cases.add(c.id)
    requireInput((c.readiness === '可排期') === !c.blocker, '阻塞原因与准备状态不符 '+c.id)
    requireInput(c.origin !== '探索' || c.readiness === '待确认', '探索项只能待确认 '+c.id)
    requireInput((c.origin === 'Feature') === !!c.example, 'Feature 用例必须关联实例，其他来源不能占用实例 '+c.id)
    if (c.example) {
      const f = summary.examples.find(e => e.key === c.example)
      requireInput(f && f.scenario === c.rule, 'Feature 实例与规则不匹配 '+c.id)
      mapped.add(c.example)
    }
    if (c.origin !== '探索') covered.add(c.rule)
  }
  requireInput(covered.size === rules.size, '存在未设计正式用例的验收规则')
  requireInput(mapped.size === summary.examples.length, '存在未映射的 Feature 实例，请逐行关联')
  const expanded = task.rules.map(r => ({
    ...r, ...traces.get(r.id), target: config.scopes[r.scope].target,
    cases: design.cases.filter(c => c.rule === r.id).map(c => c.id)
  }))
  const counts = {}
  for (const key of ['origin','priority','readiness']) {
    counts[key] = {}
    for (const c of design.cases) counts[key][c[key]] = (counts[key][c[key]] || 0)+1
  }
  return { ...design, stage:'S3', status:'pending_review', execution_enabled:false, executed:0,
    mode:summary.mode, examples:summary.examples, trace:expanded, counts, project_name:config.name,
    scope: task.scope.map(id=>config.scopes[id].title), targets: task.targets, actions:task.allowed_actions,
    evidence:task.evidence, design_digest:digest(design) }
}
