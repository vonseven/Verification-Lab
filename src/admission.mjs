import { ROOT, readProject, readTask, readBinding, requireInput } from './config.mjs'
import { compileReads } from './policy.mjs'

function matchHost(hostname, pattern) {
  const host = hostname.toLowerCase(), pat = pattern.toLowerCase()
  return pat.startsWith('*.') ? host.endsWith(pat.slice(1)) && host.length > pat.length - 1 : host === pat
}

function isProdLikeHost(hostname) {
  return hostname.toLowerCase().split(/[.-]+/).some(seg => seg === 'prod' || seg === 'production')
}

function checkHost(project, url) {
  const host = new URL(url).hostname.toLowerCase()
  if (Array.isArray(project.allowed_hosts) && project.allowed_hosts.length) {
    requireInput(project.allowed_hosts.some(p => matchHost(host, p)), '本机绑定主机不在项目允许的测试域名白名单内')
  } else {
    requireInput(!isProdLikeHost(host), '禁止绑定疑似生产或生产镜像主机名')
  }
}

function checkScope(project, task) {
  requireInput(project.baselines.includes(task.baseline), '任务 baseline 未在项目中声明')
  const targets = new Set()
  for (const id of task.scope) {
    requireInput(Object.hasOwn(project.scopes, id), '任务 scope 超出项目范围')
    const scope = project.scopes[id]
    requireInput(scope.accounts.includes(task.account), '当前 account 别名不适用于所选范围')
    targets.add(scope.target)
  }
  requireInput(targets.size === task.targets.length && task.targets.every(t => targets.has(t)),
    '任务 targets 必须与所选 scope 对应的端完全一致')

  const ids = new Set()
  const covered = new Set()
  for (const [i, rule] of task.rules.entries()) {
    requireInput(!ids.has(rule.id), 'rules/' + i + '/id 重复')
    requireInput(task.scope.includes(rule.scope), 'rules/' + i + '/scope 未被本次任务选中')
    ids.add(rule.id)
    covered.add(rule.scope)
  }
  requireInput(covered.size === task.scope.length, '每个选中的 scope 都需要有依据和预期的验收规则')
}

function checkBinding(project, task, binding) {
  requireInput(binding.project === project.project && binding.environment === task.environment,
    '本机环境绑定与项目或环境不一致')
  requireInput(binding.baseline === task.baseline, '本机环境的交付基线与任务 baseline 不一致')
  requireInput(binding.accounts.includes(task.account), '本机环境未授权当前 account')
  requireInput(task.scope.every(id => binding.scope.includes(id)), '任务超出本机环境许可的 scope')
  for (const id of binding.scope) {
    requireInput(Object.hasOwn(project.scopes, id), '本机环境有未注册的 scope')
    const { target, reads } = project.scopes[id]
    const bound = binding.targets[target]
    requireInput(bound && (target === 'api' || bound.entry), '本机环境缺少目标端或应用入口 ' + target)
    requireInput(bound.api_base || (target !== 'api' && !reads.length), '本机环境缺少接口基址 api_base')
    if (bound.entry) checkHost(project, bound.entry)
    if (bound.api_base) checkHost(project, bound.api_base)
  }
}

// check 仅读项目和任务。preflight 额外读取项目独立的私有绑定，不启动执行器。
export function prepare(projectId, taskId, { root = ROOT, preflight = false } = {}) {
  const project = readProject(projectId, root)
  const { task, body } = readTask(projectId, taskId, root)
  checkScope(project, task)
  const binding = preflight ? readBinding(projectId, root) : null
  if (binding) checkBinding(project, task, binding)
  const policy = compileReads(project, task, binding)
  // 只允许 summary 经过 CLI 输出，环境、任务正文、接口和账号均不回显。
  const summary = {
    status: !preflight ? 'validated' : binding ? 'binding_checked' : 'awaiting_environment',
    project: project.project, task: task.task_id, baseline: task.baseline,
    ...(project.browser && task.targets.some(t => t !== 'api') ? { browser: project.browser } : {}),
    targets: task.targets, scope: task.scope, actions: task.allowed_actions,
    ...(binding ? { write_authorized: binding.write_authorized === true } : {}),
    rules: task.rules.length, candidate_reads: policy.count,
    execution_enabled: false
  }
  return { summary, project, task, body, policy, binding }
}
