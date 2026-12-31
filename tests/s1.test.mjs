import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse, stringify } from 'yaml'
import { readProject, readTask, readBinding } from '../src/config.mjs'
import { prepare } from '../src/admission.mjs'
import { read, save, root, rejects } from './workspace.mjs'

const projectText = read('templates/project.yaml')
const taskText = read('templates/task.md')
const bindingText = read('templates/test.example.yaml')
const projectFile = 'projects/library/project.yaml'
const taskFile = 'projects/library/tasks/lookup.md'
const bindingFile = '.local/projects/library/test.yaml'
const open = () => prepare('library', 'lookup', { root, preflight: true })
const fixture = () => {
  save(projectFile, projectText)
  save(taskFile, taskText)
  save(bindingFile, bindingText)
}
test('仅有项目和任务时预检停在等待环境，不沿用别的项目绑定', () => {
  save(projectFile, projectText)
  save(taskFile, taskText)
  save('.local/projects/other/test.yaml', bindingText)
  assert.equal(open().summary.status, 'awaiting_environment')
  assert.equal(open().policy.allows({ target: 'api', method: 'GET', url: 'https://library.invalid/queries/holdings' }), false)
})

test('异构模板仅用配置即可接入，无源码、无 Feature、仅 API', () => {
  fixture()
  const { summary, policy } = open()
  assert.equal(summary.status, 'binding_checked')
  assert.equal(summary.execution_enabled, false)
  assert.deepEqual(summary.targets, ['api'])
  assert.ok(!JSON.stringify(summary).includes('library.invalid'))
  assert.ok(policy.allows({ target: 'api', method: 'GET', url: 'https://library.invalid/queries/holdings?page=2' }))
})

test('任务不能指定本机地址，check 不因本机环境损坏而读取私有信息', () => {
  fixture()
  save(bindingFile, 'credential: PRIVATE_CANARY')
  assert.equal(prepare('library', 'lookup', { root }).summary.status, 'validated')
  rejects(open, /environment/)
  save(taskFile, taskText.replace('project: library', 'project: library\napi_base: https://PRIVATE_CANARY.invalid/'))
  rejects(open, /协议外字段/)
})

for (const [title, from, to, error] of [
  ['生产环境', 'environment: test', 'environment: prod', /environment/],
  ['任务越权', '[read]', '[read, update]', /allowed_actions/],
  ['空操作集', '[read]', '[]', /allowed_actions/],
  ['跨项目', 'project: library', 'project: other', /所属项目/],
  ['篡改任务编号', 'task_id: lookup', 'task_id: other', /任务标识/],
  ['不支持的版本', '"1.0"', '"2.0"', /version/],
  ['跨冲刺', 'edition-1', 'edition-2', /baseline/],
  ['目标端不匹配', '[api]', '[api, web]', /targets/],
  ['未知范围', 'scope: [holdings]', 'scope: [other]', /scope/],
  ['跨范围关联', 'scope: holdings', 'scope: other', /scope/],
  ['未授权账号', 'reader', 'other', /account/],
  ['无效取证类型', 'redacted', 'invalid_mode', /evidence/],
  ['缺少依据', 'basis:', 'other:', /basis/],
  ['空预期', '未借出的在架图书应显示可借。', '"  "', /expected/],
  ['未确认预期', '未借出的在架图书应显示可借。', '待确认', /expected/],
  ['重复字段', 'account: reader', 'account: reader\naccount: PRIVATE_CANARY', /YAML/],
  ['禁止 YAML 别名', 'account: reader', 'account: &a reader\nextra: *a', /YAML/],
  ['错误头部', '---', 'foo', /YAML/]
]) {
  test('拒绝任务 · ' + title, () => {
    fixture()
    const changed = taskText.replace(from, to)
    assert.notEqual(changed, taskText)
    save(taskFile, changed)
    rejects(open, error)
  })
}

test('支持 Windows BOM、CRLF，拒绝无正文和重复规则', () => {
  fixture()
  save(taskFile, '\uFEFF' + taskText.replace(/\r?\n/g, '\r\n'))
  assert.equal(open().summary.rules, 1)
  const [, header, body] = taskText.split('---')
  save(taskFile, '---' + header + '---\n  ')
  rejects(open, /正文/)
  const task = parse(header)
  task.rules.push({ ...task.rules[0] })
  save(taskFile, '---\n' + stringify(task) + '---' + body)
  rejects(open, /重复/)
})

for (const [title, from, to, error] of [
  ['错误项目', 'project: library', 'project: other', /项目/],
  ['未授权环境', 'environment: test', 'environment: production', /environment/],
  ['不同交付版本', 'edition-1', 'edition-2', /baseline/],
  ['未授权身份', '[reader]', '[other]', /account/],
  ['未授权范围', '[holdings]', '[other]', /scope/],
  ['协议外密钥', 'accounts:', 'password: PRIVATE_CANARY\naccounts:', /协议外/],
  ['地址嵌入凭证', 'https://', 'https://PRIVATE_CANARY@', /api_base/],
  ['基址存在参数', '/queries/', '/queries/?key=PRIVATE_CANARY', /api_base/],
  ['基址跨目录', '/queries/', '/queries/../', /api_base/],
  ['禁止文件协议', 'https://', 'file://', /api_base/]
]) {
  test('拒绝绑定 · ' + title, () => {
    fixture()
    const changed = bindingText.replace(from, to)
    assert.notEqual(changed, bindingText)
    save(bindingFile, changed)
    rejects(open, error)
  })
}

test('拒绝项目中的未知配置、危险路径、非查询方法与歧义路由', () => {
  fixture()
  for (const path of ['/all', '../data', '*', 'foo?x=1', 'https://other.invalid/', 'a%2Fb']) {
    save(projectFile, projectText.replace('path: holdings', 'path: "' + path + '"'))
    rejects(open, /path/)
  }
  save(projectFile, projectText.replace('method: GET', 'method: DELETE'))
  rejects(open, /method/)
  save(projectFile, projectText + '\napi_key: PRIVATE_CANARY\n')
  rejects(open, /协议外/)
  save(projectFile, projectText + '\n      - { method: GET, path: holdings }\n')
  rejects(open, /冲突/)
})

test('不接受各层路径穿越、Windows 设备名、盘符及备用数据流', () => {
  for (const id of ['../other', '..\\other', 'D:\\data', 'name:stream', 'user.', 'aux', 'nul', 'com1', 'Admin', 'constructor']) {
    rejects(() => readProject(id, root), /非法/)
    rejects(() => readTask('library', id, root), /非法/)
    rejects(() => readBinding(id, root), /非法/)
  }
})


test('一个工作区内两个项目互不授予权限，纯 H5 页面不需要虚构 API', () => {
  fixture()
  const mobile = { version: '1.0', project: 'guide', name: '办事指南', baselines: ['edition-1'], scopes: {
    browse: { title: '查看指南', target: 'h5', accounts: ['reader'], reads: [] }
  } }
  const binding = { ...parse(bindingText), project: 'guide', scope: ['browse'],
    targets: { h5: { entry: 'https://guide.invalid/' } } }
  save('projects/guide/project.yaml', stringify(mobile))
  save('projects/guide/tasks/lookup.md', taskText.replace('project: library', 'project: guide')
    .replace('[api]', '[h5]').replaceAll('holdings', 'browse'))
  save('.local/projects/guide/test.yaml', stringify(binding))
  const first = open()
  const second = prepare('guide', 'lookup', { root, preflight: true })
  assert.equal(second.summary.candidate_reads, 0)
  assert.equal(second.summary.status, 'binding_checked')
  const query = { target: 'api', method: 'GET', url: 'https://library.invalid/queries/holdings' }
  assert.ok(first.policy.allows(query))
  assert.equal(second.policy.allows(query), false)
  assert.equal(second.policy.allows({ ...query, target: 'h5' }), false)
  assert.equal(first.policy.allows({ ...query, url: 'https://guide.invalid/holdings' }), false)
})

test('未选择的同端范围不进入查询集，即使本机配置同时批准了两个范围', () => {
  fixture()
  const config = parse(projectText)
  config.scopes.archive = { ...structuredClone(config.scopes.holdings), reads: [{ method: 'GET', path: 'archive' }] }
  save(projectFile, stringify(config))
  const env = parse(bindingText)
  env.scope.push('archive')
  save(bindingFile, stringify(env))
  const { policy } = open()
  assert.equal(policy.count, 1)
  assert.equal(policy.allows({ target: 'api', method: 'GET', url: 'https://library.invalid/queries/archive' }), false)
})

test('OPT-09：默认拦截含 prod/production 标签段的疑似生产主机，配置 allowed_hosts 时严格按白名单放行', () => {
  fixture()
  // 未配置 allowed_hosts 时默认拦截独立 prod / production 段
  for (const host of ['prod.library.invalid', 'api-prod.library.invalid', 'production.example.invalid']) {
    save(bindingFile, bindingText.replace('library.invalid', host))
    rejects(open, /疑似生产/)
  }
  // 含 product 等非独立 prod 段的普通测试域不被误杀
  save(bindingFile, bindingText.replace('library.invalid', 'product-test.library.invalid'))
  assert.equal(open().summary.status, 'binding_checked')

  // 配置 allowed_hosts 白名单后仅精确主机或通配子域通过
  const cfg = parse(projectText)
  cfg.allowed_hosts = ['test.library.invalid', '*.staging.library.invalid']
  save(projectFile, stringify(cfg))

  save(bindingFile, bindingText.replace('library.invalid', 'test.library.invalid'))
  assert.equal(open().summary.status, 'binding_checked')
  save(bindingFile, bindingText.replace('library.invalid', 'api.staging.library.invalid'))
  assert.equal(open().summary.status, 'binding_checked')
  save(bindingFile, bindingText.replace('library.invalid', 'staging.library.invalid'))
  rejects(open, /测试域名白名单/)
  save(bindingFile, bindingText.replace('library.invalid', 'other.library.invalid'))
  rejects(open, /测试域名白名单/)
})

test('OPT-S02：本机测试环境显式声明 write_authorized 时透传摘要，默认显式返回 false', () => {
  fixture()
  assert.equal(open().summary.write_authorized, false)
  const env = parse(bindingText)
  env.write_authorized = true
  save(bindingFile, stringify(env))
  assert.equal(open().summary.write_authorized, true)
})
