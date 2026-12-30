import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { root, read, rejects, linkDeps } from './workspace.mjs'
import { ROOT } from '../src/config.mjs'
import { init } from '../src/start.mjs'
import { intake, plan } from '../src/planning.mjs'
import { batch } from '../src/evidence.mjs'
import { publish } from '../src/review.mjs'
import { inspectTasks, progress, checkpoint } from '../src/handoff.mjs'
import { stage, shipped } from '../scripts/template.mjs'

const temp=()=>mkdtempSync(join(root,'case-'))
const put=(base,name,value)=>{
  const path=join(base,name)
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,value)
}
const p='library', t='lookup'
function sample(base){
  for(const [from,to] of Object.entries({
    'project.yaml':'project.yaml','requirement.md':'requirements/lookup.md','task.md':'tasks/lookup.md','plan.yaml':'plans/lookup.yaml'
  }))put(base,'projects/library/'+to,read('templates/web/'+from))
}
const call=(base,...args)=>execFileSync(process.execPath,['scripts/lab.mjs',...args,'--json'],{cwd:base,encoding:'utf8',stdio:'pipe'})

test('空发行副本无依赖也可自检，Git 维护目录禁止业务写入',()=>{
  const base=temp()
  for(const f of ['package.json','src/status.mjs','scripts/lab.mjs'])put(base,f,read(f))
  const empty=JSON.parse(call(base,'status'))
  assert.equal(empty.stage,'setup_required')
  assert.equal(empty.missing.length,3)
  assert.ok(!existsSync(join(base,'runs')))
  put(base,'.git','gitdir: local')
  assert.equal(JSON.parse(call(base,'status')).stage,'maintenance')
  assert.throws(()=>call(base,'init',p,t),e=>e.status===1&&/母版/.test(e.stdout))
  assert.throws(()=>init(p,t,base))
  assert.ok(!existsSync(join(base,'projects')))
})
test('登记母版保持只读，包含隐藏 Git 目录的普通副本可以直接建任务',()=>{
  const original=temp(),copy=temp()
  for(const base of [original,copy]){
    for(const f of ['package.json','src/status.mjs','scripts/lab.mjs'])put(base,f,read(f))
    put(base,'.git/HEAD','ref: refs/heads/main\n')
  }
  assert.equal(JSON.parse(call(original,'start')).stage,'maintenance')
  assert.equal(JSON.parse(call(original,'mark-master')).mode,'maintenance')
  const stamp='.git/verification-lab-master'
  put(copy,stamp,readFileSync(join(original,stamp)))
  assert.equal(JSON.parse(call(original,'start')).mode,'maintenance')
  assert.ok(!existsSync(join(original,'node_modules')))
  assert.throws(()=>init(p,t,original))
  assert.equal(JSON.parse(call(copy,'status')).mode,'workspace')
  assert.equal(init(p,t,copy).status,'awaiting_requirements')
  assert.equal(progress(p,t,copy).stage,'requirements')
  assert.throws(()=>call(copy,'mark-master'))
  assert.equal(JSON.parse(call(copy,'status')).mode,'workspace')
  put(copy,stamp,'corrupt')
  assert.equal(JSON.parse(call(copy,'start')).mode,'maintenance')
})
test('启动不会清空已有的不完整依赖目录',()=>{
  const base=temp()
  for(const f of ['package.json','src/status.mjs','scripts/lab.mjs'])put(base,f,read(f))
  put(base,'node_modules/keep.txt','keep')
  assert.throws(()=>call(base,'start'),e=>e.status===2&&JSON.parse(e.stdout).stage==='setup_required')
  assert.equal(readFileSync(join(base,'node_modules/keep.txt'),'utf8'),'keep')
})
test('无项目、单纯需求、多个候选和明确选定，状态查询不生成快照',()=>{
  const base=temp(),find=()=>inspectTasks(undefined,undefined,base)
  assert.equal(find().stage,'new')
  const entry=init(p,t,base)
  assert.equal(find().stage,'requirements')
  put(base,entry.path,'查询结果按时间升序')
  assert.equal(find().stage,'design')
  assert.ok(!existsSync(join(base,'.local')))
  put(base,'.local/projects/remote/other.sources.json','{}')
  assert.equal(find().stage,'choose')
  assert.equal(inspectTasks('remote','other',base).stage,'blocked')
  assert.equal(inspectTasks(p,t,base).stage,'design')
  rejects(()=>inspectTasks(p,'other',base),/没有找到/)
})
test('按当前设计评审，缺环境不冒充登录，变更、暂停和损坏提示均不授予执行权限',()=>{
  const base=temp(),now=()=>progress(p,t,base)
  sample(base)
  assert.equal(now().stage,'publish')
  publish(p,t,base)
  const {stage,plan,review,state}=checkpoint(p,t,base)
  assert.equal(stage,'pending_review')
  assert.equal(plan.cases,5)
  const mark=(what,digest=plan.digest)=>checkpoint(p,t,base,what,digest)
  rejects(()=>mark('login'),/尚未记录/)
  rejects(()=>mark('reviewed','0'.repeat(64)),/摘要/)
  assert.equal(mark('reviewed').stage,'environment')
  rejects(()=>mark('adapter'),/环境/)
  put(base,'.local/projects/library/test.yaml',read('templates/web/test.example.yaml'))
  assert.equal(mark('login').stage,'login')
  assert.equal(mark('adapter').stage,'adapter')
  assert.equal(mark('paused').stage,'paused')
  assert.equal(mark('resume').stage,'verify')
  assert.equal(now().execution_enabled,false)
  assert.doesNotMatch(readFileSync(join(base,state),'utf8'),/\.invalid|查询|https:|reader/)
  const file='projects/library/requirements/lookup.md'
  put(base,file,read('templates/web/requirement.md')+'\n新增范围')
  assert.equal(now().stage,'changed')
  assert.equal(now().reviewed,false)
  put(base,file,read('templates/web/requirement.md'))
  put(base,state,'PRIVATE_CANARY')
  assert.equal(now().stage,'pending_review')
  assert.match(now().warning,/损坏/)
  assert.doesNotMatch(JSON.stringify(now()),/PRIVATE_CANARY/)
  assert.equal(now().review,review)
})
test('无聊天记录时从真实批次文件识别中断、复跑和报告，发行不含进度',()=>{
  const base=temp()
  for(const f of [...shipped,'package-lock.json','package.json']){
    mkdirSync(dirname(join(base,f)),{recursive:true})
    copyFileSync(join(ROOT,f),join(base,f))
  }
  linkDeps(base)
  sample(base)
  const run=(...args)=>JSON.parse(call(base,...args))
  const review=run('plan',p,t)
  const now=()=>progress(p,t,base)
  assert.equal(review.output,now().review)
  const info=run('handoff',p,t,'reviewed',now().plan.digest)
  assert.equal(info.stage,'environment')
  const design=plan(p,t,base)
  let i=0
  function begin(){
    const b=batch(design,'test',base)
    b.data.start=new Date(1700000000000+1000*i++).toISOString()
    b.data.network={probe:true,reads:[],blocked:[]}
    b.save()
    return b
  }
  const broken=begin()
  assert.equal(now().stage,'interrupted')
  broken.finish('interrupted')
  assert.equal(now().stage,'interrupted')
  const first=begin()
  first.finish('complete')
  assert.equal(now().stage,'repeat')
  const second=begin()
  second.finish('complete')
  assert.equal(now().stage,'report')
  assert.deepEqual(now().compare,[first.data.run,second.data.run])
  execFileSync(process.execPath,['scripts/report.mjs',...now().compare],{cwd:base,stdio:'pipe'})
  assert.equal(now().stage,'regression')
  assert.equal(JSON.parse(readFileSync(join(base,info.state),'utf8')).report,now().report)
  put(base,'inbox/private.md','PRIVATE_CANARY')
  const clean=stage(base).target
  for(const name of ['runs','projects','.local','inbox'])assert.ok(!existsSync(join(clean,name)))
})

test('OPT-04 & OPT-08：changed 阶段保持真实环境状态；改 project.name 后评审包与历史试跑批次不失配',()=>{
  const base=temp(),now=()=>progress(p,t,base)
  sample(base)
  const rev=publish(p,t,base)
  assert.equal(now().stage,'pending_review')

  // OPT-08：仅改 project.name 不使评审包失效
  put(base,'projects/library/project.yaml',read('templates/web/project.yaml').replace(/name:.*/,'name: "馆藏检索新展示名"'))
  assert.equal(now().stage,'pending_review')
  assert.equal(now().review,rev.output)

  // 评审并通过第一轮试跑后再改名，历史批次仍可复用并与新名第二轮配对
  checkpoint(p,t,base,'reviewed',now().plan.digest)
  put(base,'.local/projects/library/test.yaml',read('templates/web/test.example.yaml'))
  const d1=plan(p,t,base)
  const b1=batch(d1,'b1',base)
  b1.data.start=new Date(1700000001000).toISOString()
  b1.data.network={probe:true,reads:[],blocked:[]}
  b1.finish('complete')
  assert.equal(now().stage,'repeat')

  put(base,'projects/library/project.yaml',read('templates/web/project.yaml').replace(/name:.*/,'name: "馆藏检索二次改名"'))
  assert.equal(now().stage,'repeat')
  const d2=plan(p,t,base)
  const b2=batch(d2,'b1',base)
  b2.data.start=new Date(1700000002000).toISOString()
  b2.data.network={probe:true,reads:[],blocked:[]}
  b2.finish('complete')
  assert.equal(now().stage,'report')
  assert.deepEqual(now().compare,[b1.data.run,b2.data.run])

  // OPT-04：依据变更进入 changed 时，environment 仍准确反映真实绑定状态
  put(base,'projects/library/requirements/lookup.md',read('templates/web/requirement.md')+'\n新增一条变更')
  const changedWithEnv=now()
  assert.equal(changedWithEnv.stage,'changed')
  assert.equal(changedWithEnv.environment,'binding_checked')

  rmSync(join(base,'.local/projects/library/test.yaml'))
  const changedNoEnv=now()
  assert.equal(changedNoEnv.stage,'changed')
  assert.equal(changedNoEnv.environment,'awaiting_environment')
})

test('OPT-02：历史批次声明的截图缺失时发出告警且不进入可对比复跑',()=>{
  const base=temp(),now=()=>progress(p,t,base)
  sample(base)
  // 将 L-01 设为可排期并写回 plan.yaml，保证批内计划与磁盘设计一致
  const schedulablePlan=read('templates/web/plan.yaml')
    .replace('    readiness: "待数据"\n    blocker: "需两馆同书号的已核对清单。"','    readiness: "可排期"')
  put(base,'projects/library/plans/lookup.yaml',schedulablePlan)
  publish(p,t,base)
  checkpoint(p,t,base,'reviewed',now().plan.digest)
  const d=plan(p,t,base)
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex')
  const b1=batch(d,'b1',base)
  b1.data.start=new Date(1700000001000).toISOString()
  b1.data.network={probe:true,reads:[],blocked:[]}
  b1.addShot('shot1',png,true)
  b1.record(d.cases[0].id,false,'有差异',{},['evidence/shot1.png'])
  b1.finish('complete')

  const b2=batch(d,'b1',base)
  b2.data.start=new Date(1700000002000).toISOString()
  b2.data.network={probe:true,reads:[],blocked:[]}
  b2.addShot('shot2',png,true)
  b2.record(d.cases[0].id,false,'有差异',{},['evidence/shot2.png'])
  b2.finish('complete')
  // 删除第二批磁盘截图
  rmSync(join(base,'runs',b2.data.run,'evidence','shot2.png'))
  const st=now()
  assert.equal(st.stage,'blocked')
  assert.equal(st.compare,undefined)
  assert.match(st.warning,/附件缺失/)
})

test('OPT-S04a & V1.5：H5 与独立 API 端评审后均进入环境阶段，未配置 ego-browser 的 Web 任务仍为 unsupported',()=>{
  const base=temp()
  const h5Project=read('templates/web/project.yaml').replace('target: web','target: h5')
  const h5Task=read('templates/web/task.md').replace('targets: [web]','targets: [h5]')
  put(base,'projects/library/project.yaml',h5Project)
  put(base,'projects/library/tasks/lookup.md',h5Task)
  put(base,'projects/library/requirements/lookup.md',read('templates/web/requirement.md'))
  const h5Intake=intake('library','lookup',base).summary.task_digest
  put(base,'projects/library/plans/lookup.yaml',read('templates/web/plan.yaml').replace(/task_digest:.*/,'task_digest: '+h5Intake))
  publish(p,t,base)
  checkpoint(p,t,base,'reviewed',progress(p,t,base).plan.digest)
  assert.equal(progress(p,t,base).stage,'environment')

  // V1.5：独立 API 端已内置原生执行器，评审后进入 environment
  const apiBase=temp()
  put(apiBase,'projects/library/project.yaml',read('templates/project.yaml'))
  put(apiBase,'projects/library/tasks/lookup.md',read('templates/task.md'))
  put(apiBase,'projects/library/requirements/lookup.md','# 阅览\n\n本馆读者可查看状态。\n')
  const apiSum=intake('library','lookup',apiBase).summary
  put(apiBase,'projects/library/plans/lookup.yaml',[
    'version: "1.0"','project: library','task_id: lookup','baseline: edition-1',
    'source_digest: "'+apiSum.source_digest+'"','task_digest: "'+apiSum.task_digest+'"',
    'title: "API验收"','objective: "独立接口验证"','method: ["核对"]','prerequisites: ["无"]',
    'data: ["示例"]','exclusions: ["写入"]','questions: []','trace: [{"rule":"LIB-001","lines":[3]}]',
    'cases:','  - id: "A-1"','    rule: "LIB-001"','    title: "查询"','    priority: "P0"','    origin: "需求"',
    '    readiness: "可排期"','    setup: "读者"','    steps: ["调用"]','    expected: "返回可借"','    evidence: "响应"'
  ].join('\n'))
  publish(p,t,apiBase)
  checkpoint(p,t,apiBase,'reviewed',progress(p,t,apiBase).plan.digest)
  assert.equal(progress(p,t,apiBase).stage,'environment')

  // 未配置 ego-browser 的 Web 任务仍为 unsupported
  const noBrowserBase=temp()
  put(noBrowserBase,'projects/library/project.yaml',read('templates/web/project.yaml').replace(/browser:.*\r?\n/,''))
  put(noBrowserBase,'projects/library/tasks/lookup.md',read('templates/web/task.md'))
  put(noBrowserBase,'projects/library/requirements/lookup.md',read('templates/web/requirement.md'))
  const nbDigest=intake('library','lookup',noBrowserBase).summary.task_digest
  put(noBrowserBase,'projects/library/plans/lookup.yaml',read('templates/web/plan.yaml').replace(/task_digest:.*/,'task_digest: '+nbDigest))
  publish(p,t,noBrowserBase)
  checkpoint(p,t,noBrowserBase,'reviewed',progress(p,t,noBrowserBase).plan.digest)
  assert.equal(progress(p,t,noBrowserBase).stage,'unsupported')
})
