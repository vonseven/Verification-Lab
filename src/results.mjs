import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { ROOT, inspect, requireInput, text } from './config.mjs'

export function loadTrial(run,base=ROOT){
  requireInput(/^trial-[a-z][a-z0-9_-]+-[0-9A-Za-z_-]{6}$/.test(run),'非法批次')
  const read=path=>inspect(base,['runs',run,...path.split('/')],false,false,path.endsWith('.png')?24*1024*1024:4*1024*1024)
  const design=JSON.parse(text(read('plan.json')))
  const data=JSON.parse(text(read('observations.json')))
  requireInput(run===data.run&&data.project===design.project&&data.task===design.task_id&&data.baseline===design.baseline&&
    data.design_digest===design.design_digest&&data.version===1,'计划与执行不匹配')
  for(const a of data.evidence){
    requireInput(/^evidence\/[A-Za-z0-9-]+\.png$/.test(a.path)&&a.masked===true,'截图路径或脱敏状态无效')
    const bytes=readFileSync(read(a.path))
    requireInput(bytes.readUInt32BE()===0x89504e47&&createHash('sha256').update(bytes).digest('hex')===a.sha256,'证据已变化')
  }
  return {data,design}
}
export function summarize(design,d){
  const found=new Map()
  requireInput(d.status==='complete'&&d.design_digest===design.design_digest,'只对相同计划的完整批次出具正式报告')
  requireInput(d.network.probe===true&&!d.network.blocked.length&&d.network.reads.every(x=>x.ok===true&&Number.isInteger(x.http)&&x.http>=200&&x.http<300),'网络核验未通过')
  const assets=new Set(d.evidence.map(e=>e.path))
  for(const row of d.cases){
    requireInput(design.cases.some(c=>c.id===row.id&&c.readiness==='可排期')&&!found.has(row.id),'非计划或重复结果')
    requireInput(['pass','difference'].includes(row.outcome)&&row.actual&&row.shots.every(x=>assets.has(x)),'无效结果或缺少证据')
    requireInput(row.outcome!=='difference'||row.shots.length>0,'差异必须附证据')
    found.set(row.id,row)
  }
  const cases=design.cases.map(c=>{
    const row=found.get(c.id)
    const state=row?(row.outcome==='pass'?'通过':'差异待复核'):
      c.readiness==='待确认'?'待确认':['待数据','待权限'].includes(c.readiness)?'阻塞':'未执行'
    return {...c,...row,state,actual:row?.actual||c.blocker||'没有执行结果',shots:row?.shots||[]}
  })
  const count=state=>cases.filter(x=>x.state===state).length
  const totals={total:cases.length,executed:found.size,pass:count('通过'),difference:count('差异待复核'),blocked:count('阻塞'),
    pending:count('待确认'),missed:count('未执行'),p0Blocked:cases.filter(c=>c.priority==='P0'&&c.state==='阻塞').length}
  const coverage=design.trace.map(r=>{
    const mapped=cases.filter(c=>c.rule===r.id)
    return {rule:r.id,basis:r.basis,passed:mapped.filter(c=>c.state==='通过').length,
      executed:mapped.filter(c=>found.has(c.id)).length,total:mapped.length}
  })
  return {cases,totals,coverage}
}

export function compare(first,next){
  requireInput(first.data.run!==next.data.run&&first.data.design_digest===next.data.design_digest&&
    first.data.build===next.data.build&&first.data.context?.script===next.data.context?.script&&
    JSON.stringify(first.design)===JSON.stringify(next.design),'独立批次、构建标记或设计不匹配')
  const a=summarize(first.design,first.data), b=summarize(next.design,next.data)
  const cases=a.cases.map((c,i)=>({...c,repeat:b.cases[i].state,repeatActual:b.cases[i].actual,
    repeatShots:b.cases[i].shots,consistent:b.cases[i].state===c.state}))
  const issues=cases.filter(c=>[c.state,c.repeat].includes('差异待复核')).map((c,i)=>({
    id:'OBS-'+String(i+1).padStart(3,'0'),case:c.id,rule:c.rule,title:c.title,category:'差异待复核',
    severity:'待核定',setup:c.setup,steps:c.steps,expected:c.expected,actual:c.actual,repeat:c.repeatActual,
    reproduction:c.consistent?'两批均有差异，仍需核对具体表现':'两批结果不一致',shots:c.shots,repeatShots:c.repeatShots
  }))
  return {version:1,project:first.design.project_name,title:first.design.title,scope:first.design.scope,
    baseline:first.design.baseline,build:first.data.build,design_digest:first.data.design_digest,
    totals:a.totals,repeatTotals:b.totals,coverage:a.coverage,cases,issues,exclusions:first.design.exclusions,
    stable:cases.filter(c=>c.consistent&&c.outcome).length,
    runs:[first,next].map(({data:d})=>({id:d.run,start:d.start,end:d.end,context:d.context,network:d.network,screens:d.evidence.length}))}
}
