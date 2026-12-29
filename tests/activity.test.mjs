import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,appendFileSync,existsSync,readdirSync,cpSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {batch} from '../src/evidence.mjs'
import {guardedTrial} from '../src/ego-read.mjs'
import {activity,parseEvents} from '../src/activity.mjs'
import {collect,publishInsights,archiveBefore} from '../scripts/insights.mjs'
import {stage,shipped} from '../scripts/template.mjs'
import {root} from './workspace.mjs'

const temp=()=>mkdtempSync(join(root,'work-'))
const design=(project='alpha')=>({project,task_id:'lookup',baseline:'b1',design_digest:'demo',scope:['demo'],
  cases:[{id:'Q-1',readiness:'可排期'},{id:'Q-2',readiness:'待权限'}]})
const begin=(base,project)=>batch(design(project),'private-build',base)
const dir=(base,run)=>join(base,'runs',run.data.run)
const events=(base,run)=>join(dir(base,run),'events.jsonl')
const read=p=>readFileSync(p,'utf8')
const canary='PRIVATE_CANARY'
const act=(base,project)=>activity(project,'lookup',{type:'note',operation:'manual',reason:'login'},base)

test('批次内即时追加，意外退出时保留最后一个未完成动作',async()=>{
  const base=temp(),run=begin(base)
  const saved=read(events(base,run))
  let release
  const work=run.step('query',()=>new Promise(resolve=>{release=resolve}),'Q-1')
  assert.ok(read(events(base,run)).startsWith(saved))
  const r=collect([base])
  assert.equal(r.runs[0].lastAction,'query')
  assert.equal(r.runs[0].status,'open')
  assert.equal(r.totals.firstPass,0)
  release(1)
  assert.equal(await work,1)
  run.record('Q-1',true,'ok')
  run.finish('complete')
  assert.equal(collect([base]).totals.firstPass,1)
  assert.throws(()=>run.event('manual',{reason:'login'}))
  assert.throws(()=>run.finish('complete'))
})
test('浏览器操作只记类别、计时和结果，敏感内容不能出现在流水、复盘或分析',async()=>{
  const base=temp(),run=begin(base)
  const observed=run.watch({async fill(selector,value){return value},async click(){throw Object.assign(Error(canary),{name:'ElementResolutionError'})}})
  assert.equal(await observed.fill('#'+canary,canary),canary)
  await assert.rejects(observed.click(canary),/PRIVATE_CANARY/)
  for(const fields of [{reason:canary},{reason:'login',secret:canary},{reason:'login',caseId:canary},{reason:'login',ms:-1}])
    assert.throws(()=>run.event('manual',fields))
  run.event('manual',{reason:'login',ms:320})
  run.event('retry',{reason:'locator',action:'click',caseId:'Q-1'})
  run.event('adjust',{reason:'locator'})
  run.event('recovered',{reason:'locator'})
  run.event('asset',{mode:'adapted'})
  run.event('usage',{calls:2,tokens:350})
  run.record('Q-1',true,canary,{legacy:canary})
  run.finish('complete')
  const r=collect([base])
  assert.equal(r.totals.steps,2)
  assert.deepEqual(r.runs[0].failedActions,{click:1})
  assert.equal(r.versions[0].framework,'1.2.0')
  assert.equal(r.totals.stepFailures,1)
  assert.equal(r.totals.firstPass,0)
  assert.equal(r.totals.tokens,350)
  assert.equal(r.totals.recovered,1)
  assert.equal(r.totals.retries,1)
  assert.equal(r.totals.manual,1)
  publishInsights(r,base)
  const p=join(base,'insights')
  for(const f of [events(base,run),join(dir(base,run),'review.md'),...readdirSync(p).map(f=>join(p,f))]){
    assert.doesNotMatch(read(f),/PRIVATE_CANARY|private-build|alpha|Q-1/)
  }
})
test('未安全复现不上复现分母，最新分类覆盖同批相同用例，差异不自动确认',()=>{
  const base=temp(),run=begin(base)
  run.record('Q-1',false,'合成差异')
  run.event('reproduce',{caseId:'Q-1',outcome:'unsafe'})
  run.event('triage',{caseId:'Q-1',category:'suspected'})
  run.finish('complete')
  const second=begin(base)
  second.record('Q-1',false,'合成差异')
  second.event('reproduce',{caseId:'Q-1',outcome:'yes'})
  second.event('triage',{caseId:'Q-1',category:'suspected'})
  second.event('triage',{caseId:'Q-1',category:'confirmed'})
  second.finish('complete')
  const t=collect([base]).totals
  assert.deepEqual([t.differences,t.confirmed,t.reproduced,t.attempted,t.withEvidence],[2,1,1,1,0])
  assert.equal(t.tokens,null)
})
test('跨项目建议按不同批次计数，复制目录和重复输入均不增加样本数',()=>{
  const a=temp(),b=temp(),copy=temp(),out=temp()
  for(const [base,project] of [[a,'alpha'],[b,'beta']]){
    const run=begin(base,project)
    run.event('asset',{mode:'reused'})
    run.event('retry',{reason:'timeout'})
    run.event('retry',{reason:'timeout'})
    run.finish('interrupted','timeout')
    act(base,project)
  }
  const source=join(a,'runs')
  for(const name of readdirSync(source,{recursive:true}).filter(n=>n.endsWith('.jsonl'))){
    cpSync(join(source,name),join(copy,'runs',name))
  }
  const r=collect([a,b,a,copy])
  assert.equal(r.groups.length,2)
  assert.equal(r.totals.runs,2)
  assert.equal(r.totals.reused,2)
  assert.equal(r.totals.retries,4)
  assert.equal(r.totals.interrupted,2)
  assert.equal(r.notes.length,2)
  assert.equal(r.quality.duplicates,4)
  const item=r.recommendations.find(x=>x.reason==='timeout')
  assert.deepEqual([item.batches,item.projects,item.priority],[2,2,'跨项目候选'])
  publishInsights(r,out)
  assert.match(read(join(out,'insights','母版优化建议.md')),/等待超时/)
  assert.equal(existsSync(join(a,'insights')),false)
  assert.equal(existsSync(join(b,'insights')),false)
})
test('截断、伪造字段和旧版无流水均不计完整通过',()=>{
  const base=temp(),run=begin(base)
  run.record('Q-1',true,'ok')
  run.finish('complete')
  const file=events(base,run)
  appendFileSync(file,'{"secret":"PRIVATE_CANARY')
  const lines=read(file).split('\n')
  assert.equal(parseEvents(lines[0]+'\n'+lines[2]+'\n').damaged,true)
  const dir=join(base,'runs','trial-legacy-query-k1Pa1Z')
  mkdirSync(dir)
  writeFileSync(join(dir,'observations.json'),canary)
  const r=collect([base])
  assert.equal(r.quality.missing,1)
  assert.equal(r.quality.damaged,1)
  assert.equal(r.totals.completed,0)
  assert.equal(r.totals.executed,1)
  assert.doesNotMatch(JSON.stringify(r),/PRIVATE_CANARY/)
  assert.equal(collect([temp()]).totals.runs,0)
})
test('归档只压缩已结束的旧流水，跳过活动批次，之后仍可读取且内容相同',()=>{
  const base=temp(),done=begin(base),open=begin(base)
  done.finish('complete')
  for(const run of [done,open]){
    const path=events(base,run)
    writeFileSync(path,read(path).replaceAll(/"at":"\d{4}/g,'"at":"2001'))
  }
  const old=collect([base])
  assert.throws(()=>archiveBefore('2050-04-31',base))
  assert.equal(archiveBefore('2002-01-01',base).compressed,1)
  assert.ok(existsSync(events(base,done)+'.gz')&&existsSync(events(base,open)))
  assert.ok(existsSync(join(dir(base,done),'observations.json')))
  assert.deepEqual(collect([base]),old)
})
test('受控执行自动保存成功和进入页面前中断，保护错误不能转为业务失败',async()=>{
  const base=temp(),doc='https://example.invalid/ui',asset=doc+'/app.js'
  const env={design:design(),build:'offline',doc,asset:u=>u===asset,policy:{count:0}}
  const queue=[]
  const page={url:async()=>doc,events:async()=>queue.splice(0),click:async()=>true,
    evaluate:async(fn,url)=>{
      if(!url)return [asset]
      queue.push({method:'Fetch.requestPaused',params:{resourceType:'Fetch',requestId:'1',networkId:'1',request:{url,method:'GET'}}})
    },
    cdp:async name=>{if(name==='Fetch.failRequest')queue.push({method:'Network.loadingFailed',params:{requestId:'1'}})}
  }
  await guardedTrial(page,env,async({run,page})=>{
    await page.click(canary)
    run.record('Q-1',true,'通过')
  },{mode:'new',base})
  await assert.rejects(guardedTrial({...page,url:async()=>''},env,()=>assert.fail(),{base}),/当前页/)
  const t=collect([base]).totals
  assert.deepEqual([t.steps,t.completed,t.interrupted,t.differences],[1,1,1,0])
})
test('发行目录实跑 CLI，规划、预检、手工补记、报告、重打包均不混入业务数据',()=>{
  const {target}=stageIntoTemporaryCopy()
  const run=(file,...args)=>execFileSync(process.execPath,['scripts/'+file+'.mjs',...args],{cwd:target,encoding:'utf8',stdio:'pipe'})
  run('lab','init','alpha','lookup')
  assert.throws(()=>run('lab','intake','alpha','lookup'))
  run('lab','note','alpha','lookup','manual','login')
  const plan=JSON.parse(run('lab','example','--json'))
  for(const [from,to] of [['project.yaml','project.yaml'],['task.md','tasks/lookup.md']])
    cpSync(join(target,'templates','web',from),join(target,'projects','library',to))
  assert.throws(()=>run('lab','preflight','library','lookup'),e=>e.status===2)
  const sample=join(target,plan.output,'plan.json')
  const d=JSON.parse(read(sample))
  d.cases[0].readiness='可排期'
  const fake=()=>{
    const b=batch(d,'synthetic',target)
    b.data.network={probe:true,reads:[],blocked:[]}
    b.record(d.cases[0].id,true,'合成结果')
    b.finish('complete')
    return b.data.run
  }
  const first=fake()
  assert.throws(()=>run('report',first,first))
  run('report',first,fake())
  run('insights')
  const summary=JSON.parse(read(join(target,'insights','summary.json')))
  assert.equal(summary.notes.length,1)
  assert.equal(summary.phases.find(p=>p.operation==='intake').rejected,1)
  assert.equal(summary.phases.find(p=>p.operation==='preflight').blocked,1)
  assert.equal(summary.phases.find(p=>p.operation==='report').ok,1)
  assert.equal(summary.phases.find(p=>p.operation==='report').rejected,1)
  const clean=stage(target).target
  assert.ok(!existsSync(join(clean,'runs'))&&!existsSync(join(clean,'insights'))&&!existsSync(join(clean,'projects')))
  assert.equal(JSON.parse(read(join(clean,'package.json'))).version,'1.2.0')
  assert.ok(!existsSync(join(clean,'.local'))&&!existsSync(join(clean,'inbox')))
  assert.equal(readdirSync(clean,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).length,shipped.length+2)
})
function stageIntoTemporaryCopy(){
  const base=temp()
  for(const f of [...shipped,'package-lock.json']){
    cpSync(join(import.meta.dirname,'..',f),join(base,f))
  }
  return stage(base)
}
