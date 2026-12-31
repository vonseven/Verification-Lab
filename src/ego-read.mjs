import { prepare } from './admission.mjs'
import { readBinding, requireInput } from './config.mjs'
import { plan } from './planning.mjs'
import { batch } from './evidence.mjs'
import { reasonOf } from './activity.mjs'
import { workOnly } from './status.mjs'

export function review(project, task, approved) {
  workOnly()
  const {summary,policy} = prepare(project,task,{preflight:true})
  const design = plan(project,task)
  requireInput(summary.status === 'binding_checked' && summary.browser === 'ego-browser' &&
    summary.actions.join() === 'read' && summary.targets.join() === 'web' &&
    design.design_digest === approved && ['redacted', 'raw'].includes(design.evidence),'环境或计划未经审核')
  const {build,targets} = readBinding(project)
  return {design,policy,build,...targets.web}
}

export function allowRequest({policy,doc,asset}, {request:r,resourceType:type,redirectedRequestId}) {
  if (redirectedRequestId || !r || r.hasPostData && typeof r.postData !== 'string') return false
  if (['XHR','Fetch'].includes(type))
    return policy.allows({target:'web',method:r.method,url:r.url,body:r.postData})
  if (r.method !== 'GET' || r.hasPostData || r.postData) return false
  return type === 'Document' ? r.url === doc : asset(r.url,type) === true
}

// 只在已加载的同源资源中挑选经项目适配确认的脚本，避免依赖项目的打包目录。
export function probeScript(env,urls){
  const origin=new URL(env.doc).origin
  return urls.find(url=>{
    if(!URL.canParse(url))return false
    const u=new URL(url)
    return u.origin===origin && !u.username && !u.password && !u.hash && env.asset(url,'Script')===true
  })
}

// 新适配使用此入口。先开始记录，保护或用例失败也有独立批次。绝不替调用方执行重试。
export async function guardedTrial(page,env,work,{mode,base}={}){
  const run=batch(env.design,env.build,base)
  try {
    if(mode)run.event('asset',{mode})
    const observed=run.watch(page)
    await guarded(page,env,async io=>{
      run.data.network=io.log
      await work({...io,run,page:observed})
    })
  } catch(error) {
    if(error.audit)run.data.network=error.audit
    run.finish('interrupted',reasonOf(error))
    throw error
  }
  run.finish('complete')
  return run.data.run
}

// 在当前 Ego 页的请求阶段拒绝未核准的 HTTP 访问。其他页、后台进程和操作系统不在此保护范围。
export async function guarded(page, env, work) {
  const {doc,api_base} = env
  requireInput(await page.url() === doc,'当前页不在所选范围')
  const log = {probe:false,reads:[],assets:0,blocked:[],failures:0,exceptions:0}
  const responses = new Map(), requests = new Map(), ended = new Set()
  let count = 0, probe, probeKey
  const start = Date.now()
  async function drain() {
    const events = await page.events()
    for (const {method,params:p} of events) {
      const id = p?.requestId
      if (method === 'Fetch.requestPaused') {
        const canary = probe && p.request.url === probe && p.request.method === 'GET' && ['XHR','Fetch'].includes(p.resourceType)
        const allowed = !canary && count++ < 220 && allowRequest(env,p)
        if (!allowed) {
          await page.cdp('Fetch.failRequest',{requestId:id,errorReason:'BlockedByClient'})
          if (canary) probeKey = p.networkId
          else {
            const u=new URL(p.request.url)
            log.blocked.push({type:p.resourceType,method:p.request.method,api:!!api_base&&p.request.url.startsWith(api_base),
              same:u.origin===new URL(doc).origin,protocol:u.protocol,query:!!u.search,redirect:!!p.redirectedRequestId,hasBody:!!p.request.hasPostData})
          }
        } else {
          if (['XHR','Fetch'].includes(p.resourceType)) {
            const row = {path:p.request.url.slice(api_base.length).split('?')[0],method:p.request.method,empty:true}
            requests.set(p.networkId,row)
            log.reads.push(row)
          } else log.assets++
          await page.cdp('Fetch.continueRequest',{requestId:id})
        }
      }
      if (method === 'Network.loadingFailed') {
        if (probeKey && id === probeKey) log.probe = true
        else log.failures++
      }
      if (method === 'Runtime.exceptionThrown' || method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source==='javascript') log.exceptions++
      if (method === 'Network.responseReceived' && requests.has(id)) requests.get(id).http = p.response.status
      if (method === 'Network.loadingFinished' && requests.has(id) && !ended.has(id)) {
        ended.add(id)
        const row = requests.get(id)
        try {
          const r = await page.cdp('Network.getResponseBody',{requestId:id})
          const body=r.base64Encoded ? Buffer.from(r.body,'base64').toString('utf8') : r.body
          const decoded=env.decode({path:row.path,method:row.method,http:row.http,body})
          row.ok = row.http>=200 && row.http<300 && decoded?.ok===true
          if (row.ok) responses.set(row.path,decoded.data)
        } catch { row.ok = false }
      }
    }
    if (log.blocked.length || log.reads.some(x=>x.ok===false) || Date.now()-start>150000) throw Error('GUARD_STOP')
    return events.length
  }
  async function until(check,limit=12000) {
    const before = Date.now()
    do {
      await drain()
      if (await check()) return
      if (!await drain()) await new Promise(resolve=>setTimeout(resolve,22)) // CDP 空队列轮询
    } while(Date.now()-before < limit)
    throw Error('WAIT_CONDITION')
  }
  await page.cdp('Network.enable')
  try {
    await page.cdp('Log.enable')
    await page.events()
    await page.cdp('Fetch.enable',{patterns:['http://*','https://*'].map(urlPattern=>({urlPattern,requestStage:'Request'}))})
    requireInput(!env.policy.count || (api_base&&typeof env.decode==='function'),'缺少项目的查询响应判定')
    const scripts=await page.evaluate(()=>performance.getEntriesByType('resource')
      .filter(x=>x.name.startsWith(location.origin+'/') && (x.initiatorType==='script'||/\.[cm]?js(?:\?|$)/i.test(x.name))).map(x=>x.name))
    probe=probeScript(env,scripts)
    requireInput(probe,'缺少已授权的同源静态对照')
    await page.evaluate(path=>{void fetch(path,{cache:'no-store'}).catch(()=>{});return true},probe)
    await until(()=>log.probe,3500)
    probe = null
    const result = await work({log,drain,until,responses})
    await drain()
    return result
  } catch(e) {
    e.audit = log
    throw e
  } finally {
    await page.cdp('Fetch.disable')
    await page.cdp('Log.disable')
    await page.cdp('Network.disable')
  }
}
