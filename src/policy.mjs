import { requireInput } from './config.mjs'

// S1 只判定应用 API 的离线请求描述。登录、跳转、静态资源及浏览器网络隔离另行处理。
export function compileReads(project, task, binding) {
  const routes = new Map()
  for (const scope of task.scope) {
    const { target, reads } = project.scopes[scope]
    const base = binding?.targets[target].api_base ?? ''
    for (const { method, path, query = [] } of reads) {
      const key = [target, method, base + path].join(' ')
      const fields = [...query].sort()
      const existing = routes.get(key)
      requireInput(!existing || existing.join() === fields.join(), '同一接口在选中范围内有冲突的查询参数约束')
      routes.set(key, fields)
    }
  }

  function allows(request) {
    if (!binding || !request || typeof request !== 'object' ||
        Object.keys(request).some(k => !['target', 'method', 'url', 'body'].includes(k))) return false
    const { target, method, url, body } = request
    if (!task.targets.includes(target) || !['GET', 'POST'].includes(method) || typeof url !== 'string') return false
    // 按原始路径精确匹配，禁止先规范化再放行其他路径、重定向或编码分隔符。
    const [address, ...suffix] = url.split('?')
    const fields = routes.get([target, method, address].join(' '))
    if (!fields || suffix.length > 1) return false
    if (suffix.length) {
      const seen = new Set()
      for (const pair of suffix[0].split('&')) {
        const m = /^([A-Za-z][A-Za-z0-9_-]*)=([A-Za-z0-9_-]{1,80})$/.exec(pair)
        if (!m || !fields.includes(m[1]) || seen.has(m[1])) return false
        seen.add(m[1])
      }
    }
    // 当前 POST 查询只接受空请求体或空 JSON 对象，携带参数的查询须单独评审。
    return body === undefined || body === null || body === '' ||
      (method === 'POST' && typeof body === 'string' && /^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(body))
  }
  return { count: routes.size, allows }
}
