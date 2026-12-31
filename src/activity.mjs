import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ROOT, InputError, ensureDir, inspect, isId, requireInput } from './config.mjs'

const framework=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version

// 日志协议只接收枚举、序号和计数。不得传入实际值、错误原文、页面内容、定位器或对话。
export const reasons = {
  login:'登录或会话',permission:'权限',data:'测试数据',environment:'环境',network:'网络',
  locator:'元素定位',timeout:'等待超时',script:'脚本',requirement:'需求歧义',evidence:'取证',
  guard:'访问保护',input:'准入资料',user:'用户接管',unknown:'原因未判定'
}
export const actions = {
  navigate:'导航',click:'点击',fill:'输入',select:'选择',hover:'悬浮',key:'按键',scroll:'滚动',
  inspect:'观察',query:'查询',wait:'等待',assert:'断言',login:'登录检查',capture:'取证',guard:'只读保护'
}
export const kinds = {
  start:'开始',end:'结束',begin:'操作开始',step:'操作结果',result:'用例结果',capture:'截图已保存',
  retry:'准备重试',manual:'人工介入',adjust:'调整适配',recovered:'已恢复',triage:'差异分类',
  reproduce:'复现核对',asset:'脚本来源',usage:'模型用量',network:'网络汇总'
}
export const phases={
  init:'建立任务',check:'检查任务',intake:'索引需求',preflight:'环境预检',plan:'计划评审',
  inspect_req:'需求拆解',lint_plan:'计划体检',scaffold_plan:'骨架生成',impact:'变更影响',pairwise:'正交组合',
  handoff:'状态交接',report:'报告输出',
  walkthrough_start:'开启走查',walkthrough_record:'走查记账',walkthrough_finish:'收尾走查',
  project_report:'项目总报告',ingest:'资料入库',index:'索引重建',diff_reports:'跨日对比',
  api_run:'接口测试',boundaries:'边界字典',chaos_check:'暴力预检',
  feedback:'框架反馈',logs:'日志诊断'
}
export const errorKinds={
  input_schema:'协议或格式不合规',digest_drift:'需求或任务摘要已变化',missing_source:'原件或附件缺失',
  policy_guard:'安全或防伪护栏拦截',state_mismatch:'阶段或批次状态不匹配',env_unready:'环境或依赖未就绪',
  internal_bug:'框架内部未预期异常',unknown:'其他校验拒绝'
}
const oneOf=items=>v=>items.includes(v)
const count=v=>Number.isSafeInteger(v)&&v>=0
const positive=v=>count(v)&&v>0
const optional=f=>v=>v===undefined||f(v)
const semver=v=>typeof v==='string'&&/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v)
const code=v=>typeof v==='string'&&/^[a-f0-9]{16}$/.test(v)
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v)
const reason=oneOf(Object.keys(reasons)), action=oneOf(Object.keys(actions))
const note={reason,caseNo:optional(positive),action:optional(action),ms:optional(count)}
const actor={id:uuid,project:code,task:code}
const shape={
  start:{...actor,planned:count,ready:count,framework:semver},
  end:{status:oneOf(['complete','interrupted']),reason:optional(reason),ms:count},
  begin:{action,caseNo:optional(positive)},
  step:{action,caseNo:optional(positive),ref:positive,ok:v=>typeof v==='boolean',ms:count,reason:optional(reason)},
  result:{caseNo:positive,ok:v=>typeof v==='boolean',shots:count},
  capture:{index:positive},
  retry:note,manual:note,adjust:note,recovered:note,
  asset:{mode:oneOf(['new','reused','adapted'])},
  usage:{calls:positive,tokens:optional(count)},
  triage:{caseNo:positive,category:oneOf(['confirmed','suspected','requirement','ux','environment','data','script','blocked'])},
  reproduce:{caseNo:positive,outcome:oneOf(['yes','no','unsafe','unknown'])},
  network:{reads:count,failed:count,blocked:count,exceptions:count},
  phase:{...actor,operation:oneOf(Object.keys(phases)),outcome:oneOf(['ok','blocked','rejected']),ms:count,
    framework:optional(semver),errorKind:optional(oneOf(Object.keys(errorKinds)))},
  note:{...actor,operation:oneOf(['manual','adjust','retry','recovered']),reason}
}
export const MAX_BYTES=16*1024*1024
const ERROR_LOG_MAX_BYTES=2*1024*1024
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,16)
const identity=(project,task)=>({id:randomUUID(),project:hash(project),task:hash(project+'/'+task)})
function valid(row){
  if(!row || row.v!==1 || typeof row.type!=='string'|| !Object.hasOwn(shape,row.type)||
    typeof row.at!=='string'|| !Number.isFinite(Date.parse(row.at))|| new Date(row.at).toISOString()!==row.at)return false
  const phase=['phase','note'].includes(row.type)
  const fields=shape[row.type]
  return (phase?!Object.hasOwn(row,'seq'):positive(row.seq)) &&
    Object.keys(row).every(k=>['v','type','seq','at'].includes(k)||Object.hasOwn(fields,k))&&
    Object.entries(fields).every(([k,test])=>test(row[k]))
}
function append(dir,name,row){
  requireInput(valid(row),'运行事件格式无效，拒绝写入自由文本或未知字段')
  const file=inspect(dir,[name],true,false,MAX_BYTES)
  appendFileSync(file??join(dir,name),JSON.stringify(row)+'\n',{flag:file?'a':'ax',mode:0o600,flush:true})
}

// 批次外的命令和人工交接按 UTC 月份分文件。只记录已声明的阶段与受控错误类别，不收集命令行及异常文本。
export function activity(project,task,fields,base=ROOT){
  requireInput(isId(project)&&isId(task)&&['phase','note'].includes(fields.type),'缺少有效的项目、任务或事件类型')
  const extra=fields.type==='phase'&&fields.framework===undefined?{framework}:{}
  const row={...fields,...extra,...identity(project,task),v:1,at:new Date().toISOString()}
  append(ensureDir(base,['runs','activity']),row.at.slice(0,7)+'.jsonl',row)
}

// 归类失败原因，明确区分用户协议/策略拦截与框架代码内部未预期异常（internal_bug）
export function classifyError(error){
  if(!error)return 'unknown'
  if(error.code==='ERR_MODULE_NOT_FOUND'||error.message==='maintenance')return 'env_unready'
  if(!(error instanceof InputError))return 'internal_bug'
  const msg=String(error.message||'')
  if(/digest|已变化|不匹配|计划与执行/.test(msg))return 'digest_drift'
  if(/缺失|移走|缺少文件|证据已变化|缺少/.test(msg))return 'missing_source'
  if(/白名单|疑似生产|禁止|越界|事件流水标识相同|母版|符号链接|目录联接|穿越|重定向|阻断|安全路径|仅适用于|脱敏|masked|不允许/.test(msg))return 'policy_guard'
  if(/已结束|尚未记录|未绑定|未就绪|状态|环境|完整批次/.test(msg))return 'state_mismatch'
  if(/YAML|JSON|协议外|格式|必填|有效|标识|重复|正式用例|行|不合法|必须为|不能|互斥约束|死锁|维度数量|候选值|未知|截图/.test(msg))return 'input_schema'
  return 'unknown'
}

// 优先提取首个属于业务调用模块的框架源码相对路径与行号（跳过 src/config.mjs 校验包装帧），彻底剥离盘符与绝对路径
export function extractSafeFrame(error){
  const stack=String(error?.stack||'')
  let fallback=null
  for(const line of stack.split('\n')){
    const normalized=line.replace(/\\/g,'/')
    const m=/(?:^|[/(])((?:src|scripts)\/[A-Za-z0-9_.-]+\.mjs:\d+)/.exec(normalized)
    if(!m)continue
    if(!m[1].startsWith('src/config.mjs:'))return m[1]
    if(!fallback)fallback=m[1]
  }
  return fallback??'unknown'
}

// 仅在出错时按需写入本机 .local/logs/framework-errors-YYYY-MM.jsonl（平时 0 字节，单文件 2 MiB 上限，零业务文本）
export function logFrameworkError(cmd,error,base=ROOT){
  try{
    const safeCmd=typeof cmd==='string'&&/^[a-z0-9_-]{1,32}$/.test(cmd)?cmd:'unknown'
    const errorKind=classifyError(error)
    const errorName=typeof error?.name==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(error.name)?error.name:'Error'
    const row={v:1,at:new Date().toISOString(),framework,cmd:safeCmd,errorKind,errorName,frame:extractSafeFrame(error)}
    const dir=ensureDir(base,['.local','logs'])
    const name='framework-errors-'+row.at.slice(0,7)+'.jsonl'
    const existing=inspect(dir,[name],true,false,ERROR_LOG_MAX_BYTES)
    appendFileSync(existing??join(dir,name),JSON.stringify(row)+'\n',{flag:existing?'a':'ax',mode:0o600,flush:true})
    return row
  }catch{return null}
}

// 只读汇总使用流水与框架诊断日志，供 `lab logs` 一键排查
export function readLogs(base=ROOT,{errorsOnly=false,limit=30}={}){
  const byOp={}, byKind={}, byVersion={}
  let totalCommands=0
  const actDir=inspect(base,['runs','activity'],true,true)
  if(actDir){
    for(const e of readdirSync(actDir,{withFileTypes:true}).filter(x=>!x.isSymbolicLink()&&x.isFile()&&/^\d{4}-\d{2}\.jsonl$/.test(x.name)).sort((a,b)=>a.name.localeCompare(b.name))){
      const parsed=parseEvents(readFileSync(join(actDir,e.name),'utf8'),true)
      for(const r of parsed.rows){
        if(r.type!=='phase')continue
        totalCommands++
        byOp[r.operation]=byOp[r.operation]||{ok:0,blocked:0,rejected:0,ms:0}
        byOp[r.operation][r.outcome]=(byOp[r.operation][r.outcome]||0)+1
        byOp[r.operation].ms+=r.ms||0
        if(r.errorKind)byKind[r.errorKind]=(byKind[r.errorKind]||0)+1
        const ver=r.framework||'legacy'
        byVersion[ver]=(byVersion[ver]||0)+1
      }
    }
  }
  const errorRows=[]
  let internalBugs=0
  const logDir=inspect(base,['.local','logs'],true,true)
  if(logDir){
    for(const e of readdirSync(logDir,{withFileTypes:true}).filter(x=>!x.isSymbolicLink()&&x.isFile()&&/^framework-errors-\d{4}-\d{2}\.jsonl$/.test(x.name)).sort((a,b)=>a.name.localeCompare(b.name))){
      for(const line of readFileSync(join(logDir,e.name),'utf8').split('\n').filter(Boolean)){
        try{
          const row=JSON.parse(line)
          if(row.errorKind==='internal_bug')internalBugs++
          errorRows.push(row)
        }catch{}
      }
    }
  }
  const recentErrors=errorRows.slice(-Math.max(1,limit)).reverse()
  return {
    framework,
    totalCommands,
    internalBugs,
    ...(errorsOnly?{}:{operations:byOp,errorKinds:byKind,versions:byVersion}),
    recentErrorsCount:errorRows.length,
    recentErrors
  }
}
export function reasonOf(error){
  if(error?.message==='GUARD_STOP')return 'guard'
  if(error?.message==='WAIT_CONDITION'||error?.name==='TimeoutError')return 'timeout'
  if(error?.name==='ElementResolutionError')return 'locator'
  return 'unknown'
}
const operations={click:'click',fill:'fill',press:'key',selectOption:'select',hover:'hover',reload:'navigate',
  goto:'navigate',waitForSelector:'wait',waitForFunction:'wait',waitForURL:'wait',snapshot:'inspect'}
export function journal(dir,design){
  const rows=[]
  function log(type,fields={}){
    requireInput(rows.at(-1)?.type!=='end','已结束的批次不能继续写入')
    const row={...fields,type,v:1,at:new Date().toISOString(),seq:rows.length+1}
    append(dir,'events.jsonl',row)
    rows.push(row)
    return row.seq
  }
  log('start',{...identity(design.project,design.task_id),framework,planned:design.cases.length,
    ready:design.cases.filter(c=>c.readiness==='可排期').length})
  const number=id=>{
    const n=design.cases.findIndex(c=>c.id===id)+1
    requireInput(n>0,'事件关联的用例不在计划内')
    return n
  }
  function event(type,{caseId,...fields}={}){
    requireInput(['retry','manual','adjust','recovered','asset','usage','triage','reproduce'].includes(type)&&
      !['caseNo','at','v','seq','type'].some(k=>Object.hasOwn(fields,k)),'事件类型或字段不允许')
    if(caseId!==undefined)fields.caseNo=number(caseId)
    if(type==='asset')requireInput(!rows.some(r=>r.type==='asset'),'一个批次只记录一次脚本来源')
    log(type,fields)
  }
  async function step(action,work,caseId){
    const info={action,...(caseId===undefined?{}:{caseNo:number(caseId)})}
    const ref=log('begin',info), start=performance.now()
    const elapsed=()=>Math.round(performance.now()-start)
    let value
    try { value=await work() } catch (error) {
      log('step',{...info,ref,ok:false,reason:reasonOf(error),ms:elapsed()})
      throw error
    }
    log('step',{...info,ref,ok:true,ms:elapsed()})
    return value
  }
  // 仅包装现有操作，原参数和返回值从不传入日志。没有后台监听或自动重试。
  function watch(page){
    return new Proxy(page,{get(target,key){
      const value=Reflect.get(target,key,target)
      if(typeof value!=='function')return value
      if(!Object.hasOwn(operations,key))return value.bind(target)
      return (...args)=>step(operations[key],()=>value.apply(target,args))
    }})
  }
  return {rows,log,number,event,step,watch}
}

// 仅保留合法的已写入部分。首个损坏行之后不能再将该批判作完整。
export function parseEvents(text,monthly=false){
  const rows=[],pending=new Map(),done=new Set()
  let damaged=false
  const lines=text.split('\n')
  if(lines.pop()!=='')damaged=true
  for(const line of lines){
    let r
    try{r=JSON.parse(line)}catch{damaged=true;if(monthly)continue;break}
    if(!valid(r)||monthly!==['phase','note'].includes(r.type)){damaged=true;if(monthly)continue;break}
    if(!monthly){
      if(r.seq!==rows.length+1||rows.at(-1)?.type==='end'||(r.type==='start')!==(rows.length===0)||
        (r.caseNo&&r.caseNo>rows[0]?.planned)||r.ready>r.planned||
        (r.type==='result'&&done.has(r.caseNo))){damaged=true;break}
      if(r.type==='begin')pending.set(r.seq,r)
      if(r.type==='step'){
        const begin=pending.get(r.ref)
        if(!begin||r.action!==begin.action||r.caseNo!==begin.caseNo){damaged=true;break}
        pending.delete(r.ref)
      }
      if(r.type==='result')done.add(r.caseNo)
      if(r.type==='end'&&r.status==='complete'&&pending.size){damaged=true;break}
    }
    rows.push(r)
  }
  return {rows,damaged:damaged||!rows.length}
}
