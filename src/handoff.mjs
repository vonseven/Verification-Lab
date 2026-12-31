import { readdirSync, statSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ROOT, isId, requireInput, inspect, ensureDir, text } from './config.mjs'
import { intake, plan } from './planning.mjs'
import { prepare } from './admission.mjs'
import { verifyEvidence } from './results.mjs'
import { workOnly } from './status.mjs'

const next={
  new:'查看本轮附件或 inbox 中获准的需求。没有材料时一次询问范围、版本、预期及允许操作。',
  choose:'发现多个任务，请按用户指定的项目和任务运行 status <project> <task>，不可按时间猜选。',
  requirements:'补齐获准的需求正文，明确预期后再 intake。不要创建重复任务。',
  design:'根据已有需求整理项目配置与验收任务，再 intake 取得摘要并设计用例。',
  plan:'任务已整理，请补齐用例设计并核对依据。',
  publish:'当前设计尚无完整评审包，请运行 plan 并提交评审。',
  pending_review:'沿用现有评审包，列明待确认与阻塞项，等待用户评审。不要接入网站。',
  changed:'来源、任务或计划校验已变化。重新核对设计并提交新评审，不继承旧结论。',
  blocked:'资料或配置无法核实。核对当前任务的原件、绑定和格式，保留现有记录。',
  environment:'已记录历史评审。请确认本次范围并补充获准的测试环境，账号由用户登录。',
  login:'待用户在 Ego 登录。先确认本次授权与工作区，不使用历史登录或其他浏览器代替。',
  adapter:'核对本次授权、身份、样本与项目适配。只在已授权的 Ego 页面走查。',
  paused:'任务已暂停。先核对暂停原因，收到明确继续指令后再推进。',
  verify:'重新确认执行范围、部署、Ego 能力、登录和只读保护。先核对样本，缺失项保留阻塞。',
  unsupported:'当前执行入口仅支持已适配的 Ego Web/H5 端。保留规划，说明其他端限制。',
  interrupted:'上批未完整结束。先核对最后事件及现有进程，不重复操作。确认安全后另开新批。',
  repeat:'已有一次完整批次。先核对差异和证据，可输出单轮阶段报告，同设计同构建的安全复跑需当次授权。',
  report:'找到候选复跑记录。用 report 校验批次、构建与证据后再输出正式双轮报告。',
  regression:'已有对应报告。先阅读结论和未覆盖项，按新指令复用资产或对需求变更重新评审。'
}
const statePath=(p,t)=>['.local','projects',p,'handoff',t]
const safeDigest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s)
// 剥离纯展示字段 project_name，避免仅修改项目中文显示名导致既有评审包和历史试跑批次失配（OPT-08）
const stripDisplay=o=>{
  if(!o||typeof o!=='object')return o
  const {project_name,...rest}=o
  return rest
}
const samePlan=(a,b)=>JSON.stringify(stripDisplay(a))===JSON.stringify(stripDisplay(b))
function directories(root,parts){
  const dir=inspect(root,parts,true,true)
  return dir?readdirSync(dir,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()):[]
}
function discover(root){
  const keys=new Map()
  function add(p,t){if(isId(t))keys.set(p+'/'+t,{project:p,task_id:t})}
  for(const base of [['projects'],['.local','projects']]){
    for(const e of directories(root,base)){
      const p=e.name
      if(!e.isDirectory()||!isId(p))continue
      if(base.length===1){
        for(const [folder,ext] of [['requirements',/\.(md|feature)$/],['tasks',/\.md$/],['plans',/\.yaml$/]]){
          for(const f of directories(root,[...base,p,folder]))if(f.isFile()&&ext.test(f.name))add(p,f.name.replace(ext,''))
        }
      }else{
        for(const f of directories(root,[...base,p]))if(f.isFile()&&f.name.endsWith('.sources.json'))add(p,f.name.slice(0,-13))
        for(const f of directories(root,[...base,p,'handoff']))if(f.isDirectory())add(p,f.name)
      }
    }
  }
  return [...keys.values()]
}

// 历史状态只作提示，不从中加载路径、命令或授权。阶段始终按原件及批次重算。
function previous(root,p,t){
  const file=inspect(root,[...statePath(p,t),'state.json'],true)
  if(!file)return {}
  try{
    const s=JSON.parse(text(file))
    if(s.schema!==1||s.project!==p||s.task_id!==t)throw Error()
    return {reviewed:safeDigest(s.reviewed)?s.reviewed:null,
      hint:['login','adapter','paused'].includes(s.hint)?s.hint:null}
  }catch{return {warning:'接续文件损坏或不匹配，已忽略其提示。请核对原始资料。'}}
}
function history(root,d){
  const out={trials:0}, trials=[],reports=[]
  const suffix='[A-Za-z0-9_-]{6}$'
  const related=new RegExp('^(s3|trial)-'+d.project+'-'+d.task_id+'-'+suffix)
  const review=new RegExp('^review-'+suffix)
  for(const e of directories(root,['runs'])){
    if(!e.isDirectory()||!(related.test(e.name)||review.test(e.name)))continue
    const folder='runs/'+e.name
    const file=n=>inspect(root,['runs',e.name,n],true,false,4*1024*1024)
    const isReport=review.test(e.name),trial=e.name.startsWith('trial-')
    try{
      const meta=file(isReport?'result.json':trial?'observations.json':'plan.json')
      if(!meta){
        if(trial)out.warning='历史批次缺少观测，请先核查中断情况。'
        continue
      }
      const record=JSON.parse(text(meta))
      if(trial&&record.context?.mode==='chaos')continue
      if(record.design_digest!==d.design_digest)continue
      const time=statSync(meta).mtimeMs
      if(isReport){
        if(file('报告.html')&&file('测试报告.md')&&file('缺陷清单.md'))reports.push({folder,time,mode:record.mode,ids:record.runs.map(x=>x.id)})
      }else if(record.project===d.project&&trial&&record.task===d.task_id&&record.run===e.name){
        if(!Array.isArray(record.cases)||!samePlan(JSON.parse(text(file('plan.json'))),d))throw Error()
        const evCheck=verifyEvidence(e.name,record,root)
        if(!evCheck.ok)out.warning='存在声明附件缺失或已变化的历史批次，请先核查证据完整性。'
        // 仅记录安全前置拦截且零执行的审计批，不把正常已审任务锁死在 interrupted
        if(record.status==='interrupted'&&record.endReason==='guard'&&record.cases.length===0)continue
        trials.push({id:e.name,folder,time:Date.parse(record.start)||time,status:record.status,build:record.build,
          script:record.context?.script,executed:record.cases.length,evidenceOk:evCheck.ok})
      }else if(!trial&&record.task_id===d.task_id&&record.project===d.project&&
        samePlan(record,d)&&file('评审.html')&&file('测试计划.md')&&file('测试用例清单.md')){
        if(!out.review||time>out.review.time)out.review={folder,time}
      }
    }catch{if(!isReport)out.warning='有历史批次无法读取，请核查后再接续。'}
  }
  out.review=out.review?.folder
  out.trials=trials.length
  const latestSingle=reports.filter(x=>x.ids.length===1).sort((a,b)=>b.time-a.time)[0]
  if(latestSingle)out.single_report=latestSingle.folder
  trials.sort((a,b)=>b.time-a.time)
  const last=trials[0]
  if(!last)return out
  out.run=last.folder
  out.executed=last.executed
  if(last.status!=='complete')return {...out,phase:'interrupted'}
  if(!last.evidenceOk)return {...out,phase:'repeat'}
  const pair=trials.find(x=>x!==last&&x.status==='complete'&&x.evidenceOk&&x.build===last.build&&x.script===last.script)
  if(!pair)return {...out,phase:'repeat'}
  out.compare=[pair.id,last.id]
  const report=reports.find(x=>x.ids.length===2&&x.ids[1]===last.id&&
    trials.some(r=>r!==last&&r.id===x.ids[0]&&r.status==='complete'&&r.evidenceOk&&r.build===last.build&&r.script===last.script))
  return {...out,report:report?.folder,phase:report?'regression':'report'}
}

export function progress(p,t,root=ROOT,override){
  requireInput(isId(p)&&isId(t),'项目或任务标识无效')
  const row={project:p,task_id:t,reviewed:false,environment:'unverified',state:statePath(p,t).join('/')+'/state.json'}
  const at=stage=>({...row,stage,next:next[stage],authorization:'required',execution_enabled:false})
  try{
    const prev=override??previous(root,p,t)
    if(prev.warning)row.warning=prev.warning
    const local=inspect(root,['.local','projects',p,t+'.sources.json'],true)
    const prd=inspect(root,['projects',p,'requirements',t+'.md'],true)
    if(!local&&(!prd||!text(prd).split('\n').some(l=>l.trim()&&!l.trim().startsWith('#')))){
      if(inspect(root,['projects',p,'plans',t+'.yaml'],true))return at('blocked')
      return at('requirements')
    }
    const {summary,assessment}=intake(p,t,root)
    row.input=summary.mode
    if(!assessment)return at('design')
    row.baseline=assessment.task.baseline
    if(!inspect(root,['projects',p,'plans',t+'.yaml'],true))return at('plan')
    try{row.environment=prepare(p,t,{root,preflight:true}).summary.status}
    catch{row.environment='invalid'}
    let d
    try{d=plan(p,t,root)}catch{return at('changed')}
    row.plan={digest:d.design_digest,cases:d.cases.length,readiness:d.counts.readiness,questions:d.questions.length}
    const {phase,...details}=history(root,d)
    Object.assign(row,details)
    if(details.warning)return at('blocked')
    if(!row.review)return at('publish')
    row.reviewed=prev.reviewed===d.design_digest
    if(phase==='interrupted')return at(phase)
    if(prev.hint==='paused')return at('paused')
    if(phase)return at(phase)
    if(!row.reviewed)return at('pending_review')
    const needsBrowser=d.targets.some(x=>x==='web'||x==='h5')
    const supported=d.targets.every(x=>['web','h5','api'].includes(x))&&(!needsBrowser||assessment.project.browser==='ego-browser')
    if(!supported)return at('unsupported')
    if(row.environment!=='binding_checked')return at('environment')
    return at(prev.hint??'verify')
  }catch{return at('blocked')}
}
export function inspectTasks(p,t,root=ROOT){
  const tasks=discover(root)
  if(p!==undefined){
    requireInput(tasks.some(x=>x.project===p&&x.task_id===t),'没有找到指定任务')
    return progress(p,t,root)
  }
  if(tasks.length===1)return progress(tasks[0].project,tasks[0].task_id,root)
  const stage=tasks.length?'choose':'new'
  return {tasks,stage,next:next[stage]}
}

// 单一可替换进度快照，不保存需求、网址、账号、对话或可执行授权。
export function checkpoint(p,t,root=ROOT,marker,digest){
  workOnly(root)
  const current=progress(p,t,root)
  const prev=previous(root,p,t)
  if(marker!==undefined){
    requireInput(['reviewed','login','adapter','paused','resume'].includes(marker),'不支持的交接标记')
    requireInput(current.review&&safeDigest(digest)&&current.plan.digest===digest,'只能交接完整评审包，需匹配本次计划摘要')
    requireInput(['reviewed','paused','resume'].includes(marker)||current.reviewed,'尚未记录用户对本版计划的评审')
    requireInput(!['login','adapter'].includes(marker)||current.environment==='binding_checked','本机测试环境尚未核验')
  }
  const reviewed=marker==='reviewed'||current.reviewed?current.plan.digest:null
  const hint=marker?(['login','adapter','paused'].includes(marker)?marker:null):(prev.hint==='paused'||reviewed?prev.hint:null)
  const folder=ensureDir(root,statePath(p,t))
  inspect(folder,['state.json'],true)
  const save=data=>{
    const path=join(folder,randomUUID()+'.tmp')
    writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600})
    renameSync(path,join(folder,'state.json'))
  }
  const state={schema:1,project:p,task_id:t,reviewed,hint,updated:new Date().toISOString()}
  const live=marker?progress(p,t,root,state):current
  save({...state,stage:live.stage,next:live.next,digest:live.plan?.digest,review:live.review,run:live.run,report:live.report})
  return live
}
