import { readFileSync } from 'node:fs'
import { isAbsolute, parse, resolve, sep } from 'node:path'
import { ROOT, InputError, inspect, isId, requireInput } from './config.mjs'
import { prepare } from './admission.mjs'
import { plan } from './planning.mjs'
import { batch } from './evidence.mjs'
import { workOnly } from './status.mjs'

function getByPath(obj, pathStr) {
  const parts = String(pathStr).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  let cur = obj
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined
    cur = cur[p]
  }
  return cur
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  const ka = Object.keys(a), kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
}

// 纯函数断言引擎：校验状态码、耗时、类型、契约字段、精确值（对象键序无关）、长度与禁止内容
export function assertApiResponse(res, expect = {}) {
  const failures = []
  const expStatus = expect.status
  if (expStatus !== undefined) {
    const allowed = Array.isArray(expStatus) ? expStatus : [expStatus]
    if (!allowed.includes(res.status)) {
      failures.push(`HTTP 状态码预期为 ${allowed.join('/')}，实际返回 ${res.status}`)
    }
  }
  if (typeof expect.maxMs === 'number' && res.ms > expect.maxMs) {
    failures.push(`接口响应耗时 ${res.ms} ms 超过阈值 ${expect.maxMs} ms`)
  }
  if (typeof expect.contentType === 'string' && !String(res.contentType || '').toLowerCase().includes(expect.contentType.toLowerCase())) {
    failures.push(`Content-Type 预期包含 "${expect.contentType}"，实际为 "${res.contentType || '空'}"`)
  }
  const needsJson = expect.jsonEquals || expect.jsonHasKeys || expect.jsonIncludes || expect.jsonLength || expect.jsonNotContains
  if (needsJson && !res.jsonOk) {
    failures.push('响应正文不是合法 JSON，无法执行结构契约断言')
  }
  if (res.jsonOk) {
    if (expect.jsonEquals && typeof expect.jsonEquals === 'object') {
      for (const [k, expectedVal] of Object.entries(expect.jsonEquals)) {
        const actualVal = getByPath(res.json, k)
        if (!deepEqual(actualVal, expectedVal)) {
          failures.push(`字段 ${k} 预期为 ${JSON.stringify(expectedVal)}，实际为 ${JSON.stringify(actualVal)}`)
        }
      }
    }
    if (Array.isArray(expect.jsonHasKeys)) {
      for (const k of expect.jsonHasKeys) {
        if (getByPath(res.json, k) === undefined) failures.push(`响应缺少必填字段 ${k}`)
      }
    }
    if (expect.jsonIncludes && typeof expect.jsonIncludes === 'object') {
      for (const [k, needle] of Object.entries(expect.jsonIncludes)) {
        const val = getByPath(res.json, k)
        const ok = Array.isArray(val) ? val.includes(needle) : (typeof val === 'string' && val.includes(String(needle)))
        if (!ok) failures.push(`字段 ${k} 未包含预期内容 ${JSON.stringify(needle)}`)
      }
    }
    if (expect.jsonLength && typeof expect.jsonLength === 'object') {
      for (const [k, rule] of Object.entries(expect.jsonLength)) {
        const val = getByPath(res.json, k)
        const len = Array.isArray(val) || typeof val === 'string' ? val.length : null
        if (len === null) {
          failures.push(`字段 ${k} 不是数组或字符串，无法校验长度`)
        } else {
          if (typeof rule.exact === 'number' && len !== rule.exact) failures.push(`字段 ${k} 长度预期为 ${rule.exact}，实际为 ${len}`)
          if (typeof rule.min === 'number' && len < rule.min) failures.push(`字段 ${k} 长度预期不少于 ${rule.min}，实际为 ${len}`)
          if (typeof rule.max === 'number' && len > rule.max) failures.push(`字段 ${k} 长度预期不超过 ${rule.max}，实际为 ${len}`)
        }
      }
    }
    if (Array.isArray(expect.jsonNotContains)) {
      const rawJson = JSON.stringify(res.json)
      for (const forbidden of expect.jsonNotContains) {
        if (rawJson.includes(String(forbidden))) {
          failures.push(`响应中出现禁止内容 ${JSON.stringify(String(forbidden))}（数据隔离/防泄露断言失败）`)
        }
      }
    }
  }
  if (typeof expect.bodyMatches === 'string' && !new RegExp(expect.bodyMatches).test(res.text || '')) {
    failures.push(`响应正文未匹配预期模式 /${expect.bodyMatches}/`)
  }
  if (typeof expect.bodyNotMatches === 'string' && new RegExp(expect.bodyNotMatches).test(res.text || '')) {
    failures.push(`响应正文命中了禁止出现的模式 /${expect.bodyNotMatches}/`)
  }
  return { ok: failures.length === 0, failures }
}

function loadSpec(specInput, base) {
  if (specInput && typeof specInput === 'object') return specInput
  requireInput(typeof specInput === 'string' && specInput.trim(), '必须提供有效的接口测试规格 JSON 文件路径')
  const raw = specInput.trim()
  let file
  if (isAbsolute(raw)) {
    requireInput(!/^[\\/]{2}/.test(raw) && !raw.slice(2).includes(':'), '规格文件路径不合法')
    const full = resolve(raw), drive = parse(full).root
    file = inspect(drive, full.slice(drive.length).split(sep).filter(Boolean), false, false, 1024 * 1024)
  } else {
    const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean)
    requireInput(segs.length > 0 && segs.every(s => s !== '.' && s !== '..'), '规格文件路径不允许穿越')
    file = inspect(base, segs, false, false, 1024 * 1024)
  }
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { requireInput(false, '接口测试规格文件不是合法 JSON') }
}

function buildTargetUrl(apiBase, relPath, query) {
  requireInput(typeof relPath === 'string' && !relPath.startsWith('/') && !relPath.includes('..') && !/^https?:/i.test(relPath),
    '接口用例路径必须为相对于 api_base 的安全路径：' + relPath)
  const url = new URL(relPath, apiBase)
  requireInput(url.href.startsWith(apiBase), '拼接后的接口地址越出本机授权的 api_base 边界')
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.append(k, String(v))
    }
  }
  return url.href
}

// 独立接口测试执行器（零新增依赖，复用 Node 22 原生 fetch + 现有准入白名单 + 8 要素标准报告批次）
export async function runApiSuite(project, task, specInput, { build = 'api-local', headers = {}, fetchImpl = globalThis.fetch, base = ROOT } = {}) {
  workOnly(base)
  requireInput(isId(project) && isId(task), '项目或任务标识无效')
  requireInput(typeof fetchImpl === 'function', '当前 Node 运行时不支持 fetch')

  const prep = prepare(project, task, { root: base, preflight: true })
  requireInput(prep.summary.status === 'binding_checked' && prep.binding, '本机尚未绑定测试环境（test.yaml），禁止发起接口请求')
  const design = plan(project, task, base)
  const spec = loadSpec(specInput, base)
  requireInput(Array.isArray(spec.cases) && spec.cases.length > 0, '接口测试规格缺少非空 cases 数组')

  const targetKey = prep.binding.targets.api ? 'api' : (prep.task.targets.find(t => prep.binding.targets[t]?.api_base) || null)
  const apiBase = targetKey ? prep.binding.targets[targetKey]?.api_base : null
  requireInput(apiBase, '本机绑定中缺少接口基址 api_base')
  const writeAuthorized = prep.binding.write_authorized === true
  const defaultMaxMs = prep.project.perf_budget?.api_ms

  // 前置静态校验：路径穿越/绝对 URL 等低级规格错误在建批前直接拦截，不产生空垃圾目录
  for (const item of spec.cases) {
    requireInput(item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim(), '接口测试规格存在缺少 id 的用例')
    buildTargetUrl(apiBase, item.path, item.query)
  }

  const b = batch(design, build, base)
  b.data.context = { mode: 'api', target: targetKey, script: spec.name || 'api-runner', ...(spec.synthetic ? { synthetic: true } : {}) }
  b.data.network = { probe: true, reads: [], blocked: [] }
  b.save()

  let passed = 0, failed = 0
  try {
    for (const item of spec.cases) {
      const caseId = item.id
      const method = String(item.method || 'GET').toUpperCase()
      const url = buildTargetUrl(apiBase, item.path, item.query)
      const bodyStr = item.body === undefined ? undefined : (typeof item.body === 'string' ? item.body : JSON.stringify(item.body))
      const isWrite = item.isWrite === true || (!['GET', 'HEAD'].includes(method) && !(method === 'POST' && (!bodyStr || bodyStr === '{}')))

      if (isWrite) {
        requireInput(writeAuthorized, `用例 ${caseId} 试图执行写请求（${method} ${item.path}），但本机环境未显式授权 write_authorized: true`)
      } else {
        const allowed = prep.policy.allows({ target: targetKey, method, url, body: bodyStr })
        if (!allowed) {
          b.data.network.blocked.push({ method, path: item.path, reason: 'policy_denied' })
          b.save()
          requireInput(false, `只读接口用例 ${caseId}（${method} ${item.path}）未命中项目白名单，已拦截`)
        }
      }

      const reqHeaders = { Accept: 'application/json', ...(bodyStr !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers, ...(item.headers || {}) }
      const started = performance.now()
      let rawRes, textBody = '', elapsed = 0
      try {
        rawRes = await b.step('query', () => fetchImpl(url, {
          method,
          headers: reqHeaders,
          ...(bodyStr !== undefined && !['GET', 'HEAD'].includes(method) ? { body: bodyStr } : {}),
          redirect: 'manual'
        }), caseId)
        elapsed = Math.round(performance.now() - started)
        if (rawRes.status >= 300 && rawRes.status < 400) {
          b.data.network.blocked.push({ method, path: item.path, reason: 'redirect_blocked' })
          requireInput(false, `接口 ${method} ${item.path} 返回重定向 ${rawRes.status}，已按安全策略阻断跨跳`)
        }
        textBody = await rawRes.text()
      } catch (err) {
        elapsed = Math.round(performance.now() - started)
        if (err instanceof InputError) throw err
        b.recordBlocked({ category: '接口网络异常', reason: `${method} ${item.path} 请求未能完成（耗时 ${elapsed}ms）`, cases: [caseId] })
        continue
      }

      let parsedJson = null, jsonOk = false
      try { parsedJson = JSON.parse(textBody); jsonOk = true } catch {}
      const contentType = rawRes.headers?.get ? (rawRes.headers.get('content-type') || '') : ''
      const expectObj = { ...(defaultMaxMs ? { maxMs: defaultMaxMs } : {}), ...(item.expect || {}) }
      const check = assertApiResponse({ status: rawRes.status, ms: elapsed, contentType, text: textBody, json: parsedJson, jsonOk }, expectObj)

      b.data.network.reads.push({ method, path: item.path, http: rawRes.status, ms: elapsed, ok: rawRes.status >= 200 && rawRes.status < 400 })
      if (isWrite) {
        const summary = (typeof item.mutationSummary === 'string' && item.mutationSummary.trim())
          ? item.mutationSummary.trim()
          : `${method} ${item.path} 受控写操作`
        b.recordMutation({ action: `${method} ${item.path}`, module: task, summary, restored: Boolean(item.restored), cleanup: item.cleanup || '' })
      }

      const planCase = design.cases.find(c => c.id === caseId)
      const metrics = { http: rawRes.status, ms: elapsed, bytes: Buffer.byteLength(textBody, 'utf8') }
      if (check.ok) {
        passed++
        b.record(caseId, true, `HTTP ${rawRes.status}（${elapsed} ms），全部接口契约断言通过`, metrics, [])
      } else {
        failed++
        const reason = check.failures.join('；')
        b.record(caseId, false, `HTTP ${rawRes.status}（${elapsed} ms）：${reason}`, metrics, [], {
          page: planCase?.page || `API · ${method} ${item.path}`,
          verdict: item.verdictOnFail || 'bug',
          kind: '接口契约或边界异常',
          expectedPlain: planCase?.expected || JSON.stringify(expectObj),
          actualPlain: `实际返回 HTTP ${rawRes.status}（耗时 ${elapsed}ms），失败项：${reason}`,
          reason,
          repro: {
            preconditions: `使用已授权测试环境 api_base 及对应测试身份（请求头敏感凭据已脱敏）`,
            steps: [
              `向相对路径 ${method} ${item.path}${item.query ? '（附查询参数键：' + Object.keys(item.query).join('、') + '）' : ''} 发起请求`,
              `校验返回状态码、JSON 契约字段与响应耗时，观察到：${reason}`
            ]
          }
        })
      }
    }
    b.finish('complete')
    return {
      run: b.data.run,
      output: 'runs/' + b.data.run,
      project, task, build,
      mode: 'api',
      executed: passed + failed,
      passed, failed,
      blocked: b.data.envBlocks.length,
      mutations: b.data.dataMutations.length
    }
  } catch (err) {
    if (b.data.status === 'running') {
      const reason = err instanceof InputError ? 'guard' : 'network'
      try { b.finish('interrupted', reason, { skipCheckpoint: reason === 'guard' && passed + failed === 0 }) } catch {}
    }
    throw err
  }
}
