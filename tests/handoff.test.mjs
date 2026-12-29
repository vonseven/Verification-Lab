import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { root, read, rejects } from './workspace.mjs'
import { ROOT } from '../src/config.mjs'
import { init } from '../src/start.mjs'
import { plan } from '../src/planning.mjs'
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
