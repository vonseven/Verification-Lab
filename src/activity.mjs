import { appendFileSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ROOT, ensureDir, inspect, isId, requireInput } from './config.mjs'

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
export const phases={init:'建立任务',check:'检查任务',intake:'索引需求',preflight:'环境预检',plan:'计划评审',report:'报告输出'}
const oneOf=items=>v=>items.includes(v)
const count=v=>Number.isSafeInteger(v)&&v>=0
const positive=v=>count(v)&&v>0
const optional=f=>v=>v===undefined||f(v)
const code=v=>typeof v==='string'&&/^[a-f0-9]{16}$/.test(v)
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v)
const reason=oneOf(Object.keys(reasons)), action=oneOf(Object.keys(actions))
const note={reason,caseNo:optional(positive),action:optional(action),ms:optional(count)}
const actor={id:uuid,project:code,task:code}
const shape={
  start:{...actor,planned:count,ready:count,framework:v=>typeof v==='string'&&/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v)},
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
  phase:{...actor,operation:oneOf(Object.keys(phases)),outcome:oneOf(['ok','blocked','rejected']),ms:count},
  note:{...actor,operation:oneOf(['manual','adjust','retry','recovered']),reason}
}
export const MAX_BYTES=16*1024*1024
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

// 批次外的命令和人工交接按 UTC 月份分文件。只记录已声明的阶段，不收集命令行及异常文本。
export function activity(project,task,fields,base=ROOT){
  requireInput(isId(project)&&isId(task)&&['phase','note'].includes(fields.type),'缺少有效的项目、任务或事件类型')
  const row={...fields,...identity(project,task),v:1,at:new Date().toISOString()}
  append(ensureDir(base,['runs','activity']),row.at.slice(0,7)+'.jsonl',row)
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
