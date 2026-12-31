import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv'
import { parseDocument } from 'yaml'

export const ROOT = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
export class InputError extends Error {}
export function requireInput(ok, message) {
  if (!ok) throw new InputError(message)
}

// 文件标识只接受可跨 Windows / POSIX 迁移的单段小写名称。
export function isId(s) {
  return typeof s === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(s) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|constructor|prototype)$/.test(s)
}

const apiPath = s => /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(s)
function isBase(s) {
  try {
    const u = new URL(s)
    return ['http:', 'https:'].includes(u.protocol) && !!u.hostname &&
      !u.username && !u.password && !u.hostname.endsWith('.') &&
      s === u.origin + u.pathname && u.pathname.endsWith('/') &&
      (u.pathname === '/' || apiPath(u.pathname.slice(1, -1)))
  } catch { return false }
}
const meaningful = s => !!s.trim() && !/^(待确认|待定|未知|[?？-]+|tbd|todo|null|unknown)$/i.test(s.trim())
const formats = {
  'lab-id': isId,
  'lab-text': meaningful,
  'lab-version': s => meaningful(s) && /^[\p{L}\p{N}][\p{L}\p{N}_.+-]{0,63}$/u.test(s),
  'lab-api-path': apiPath,
  'lab-base': isBase,
  'lab-reference': s => s.split('/').every(part => part.trim() && part !== '.' &&
    part !== '..' && !/[\\:*?"<>|\x00-\x1f]/.test(part))
}

const ajv = new Ajv({ strict: true, allErrors: true, ownProperties: true, formats })
const validators = {}
for (const name of ['project', 'task', 'environment', 'plan']) {
  const schema = JSON.parse(readFileSync(join(ROOT, 'schemas', name + '.schema.json'), 'utf8'))
  validators[name] = ajv.compile(schema)
}

const hints = {
  'lab-id': '请使用小写字母开头的短标识，仅含小写字母、数字、横线或下划线',
  'lab-text': '请填写已明确的内容，不能留空或待确认',
  'lab-version': '请提供不带地址、空格和凭证的短版号',
  'lab-api-path': '请使用不带前导斜线、查询参数或通配符的相对接口路径',
  'lab-base': '请使用带末尾斜线的规范 HTTP(S) 基址，不带用户信息、参数或片段',
  'lab-reference': '请使用外部资料目录内的相对路径'
}
function explain(e) {
  const location = e.instancePath || '/'
  switch (e.keyword) {
    case 'required': return location + ' 缺少 ' + e.params.missingProperty
    case 'additionalProperties': return location + ' 出现协议外字段，请删除多余配置'
    case 'type': return location + ' 类型应为 ' + e.params.type
    case 'enum': return location + ' 仅支持 ' + e.params.allowedValues.join('、')
    case 'const': return location + ' 必须为 ' + JSON.stringify(e.params.allowedValue)
    case 'format': return location + ' ' + hints[e.params.format]
    case 'uniqueItems': return location + ' 存在重复项'
    case 'minItems': case 'minProperties': return location + ' 不得为空'
    default: return location + ' 格式不符合协议'
  }
}

export function validateAll(name, data) {
  const check = validators[name]
  if (check(data)) return []
  return [...new Set(check.errors.map(explain))]
}

export function validate(name, data) {
  const issues = validateAll(name, data)
  if (issues.length) {
    throw new InputError(name + ' ' + issues.slice(0, 6).join(' | '))
  }
  return data
}

export function yaml(name, text) {
  let value
  try {
    const doc = parseDocument(text, { prettyErrors: false, stringKeys: true, uniqueKeys: true })
    if (doc.errors.length || doc.warnings.length) throw Error()
    value = doc.toJS({ maxAliasCount: 0 })
  } catch {
    throw new InputError(name + ' YAML 无效，请检查缩进、重复键、标签或别名')
  }
  return validate(name, value)
}

// 不跟随配置树中的链接或目录联接。未绑定的测试环境允许缺席，损坏的配置要报错。
export function inspect(base, segments, optional = false, directory = false, maxBytes = 512 * 1024) {
  let path = base
  for (const [i, part] of segments.entries()) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && optional) return null
    requireInput(stat, '缺少文件或目录 ' + segments.join('/'))
    requireInput(!stat.isSymbolicLink(), '配置路径不能经过符号链接或目录联接')
    if (directory || i < segments.length - 1) {
      requireInput(stat.isDirectory(), '项目配置目录无效')
    } else {
      requireInput(stat.isFile() && stat.size <= maxBytes && stat.nlink === 1,
        '文件必须是 '+(maxBytes/1024)+' KiB 以内的独立普通文件')
    }
  }
  return path
}

export function text(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

export function listProjects(base = ROOT) {
  const projects = inspect(base, ['projects'], true, true)
  if(!projects) return []
  return readdirSync(projects, { withFileTypes: true })
    .filter(e => e.isDirectory() && isId(e.name) &&
      inspect(projects, [e.name, 'project.yaml'], true))
    .map(e => e.name).sort()
}

export function listPendingProjects(base = ROOT) {
  const projects = inspect(base, ['projects'], true, true)
  if(!projects) return []
  return readdirSync(projects, { withFileTypes: true })
    .filter(e => e.isDirectory() && isId(e.name) &&
      !inspect(projects, [e.name, 'project.yaml'], true))
    .map(e => e.name).sort()
}

// 逐段创建框架目录，结果目录或项目根目录缺失时也可从空目录开始。
export function ensureDir(base, segments) {
  for(const name of segments){
    requireInput(name==='.local'||isId(name),'非法目录标识')
    if(!inspect(base,[name],true,true)) {
      try { mkdirSync(join(base,name)) } catch(e) { if(e.code!=='EEXIST')throw e }
    }
    base=inspect(base,[name],false,true)
  }
  return base
}

export function readProject(id, base = ROOT) {
  requireInput(isId(id), '非法项目标识')
  const project = yaml('project', text(inspect(base, ['projects', id, 'project.yaml'])))
  requireInput(project.project === id, '项目标识与目录不一致')
  return project
}

export function readTask(id, taskId, base = ROOT) {
  requireInput(isId(id) && isId(taskId), '非法项目或任务标识')
  const raw = text(inspect(base, ['projects', id, 'tasks', taskId + '.md']))
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw)
  requireInput(m && m[2].trim(), '任务需要 YAML 头、分隔线和非空 Markdown 正文')
  const task = yaml('task', m[1])
  requireInput(task.task_id === taskId && task.project === id, '任务标识或所属项目与目录不符')
  return { task, body: m[2].trim() }
}

export function readBinding(id, base = ROOT) {
  requireInput(isId(id), '非法项目标识')
  const file = inspect(base, ['.local', 'projects', id, 'test.yaml'], true)
  return file ? yaml('environment', text(file)) : null
}
