import {test} from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {Script} from 'node:vm'
import {execFileSync} from 'node:child_process'
import {allowRequest,guarded,probeScript} from '../src/ego-read.mjs'
import {compileReads} from '../src/policy.mjs'
import {summarize,summarizeSingle,compare,loadTrial} from '../src/results.mjs'
import {batch} from '../src/evidence.mjs'
import {startWalkthrough,recordWalkthrough,finishWalkthrough,projectReport,recordFeedback} from '../src/walkthrough.mjs'
import {ROOT} from '../src/config.mjs'
import {shipped} from '../scripts/template.mjs'
import {root,read,linkDeps} from './workspace.mjs'

const policy=compileReads({scopes:{search:{target:'web',reads:[{path:'list',method:'POST',query:['t']}]}}},
  {targets:['web'],scope:['search']},{targets:{web:{api_base:'https://example.invalid/api/'}}})
const env={policy,doc:'https://example.invalid/ui',asset:(url,type)=>type==='Image'&&url==='https://example.invalid/item.png'}
const req={resourceType:'XHR',request:{method:'POST',url:'https://example.invalid/api/list?t=xyz',hasPostData:true,postData:'{}'}}
test('请求阶段只接纳选中范围和已检查的请求体',()=>{
  assert.equal(allowRequest(env,req),true)
  for(const patch of [{method:'DELETE'},{method:'PUT'},{postData:'{"a":1}'},{postData:undefined},{url:'https://example.invalid/api/change'},{url:'https://other.invalid/api/list'}]){
    assert.equal(allowRequest(env,{...req,request:{...req.request,...patch}}),false)
  }
  assert.equal(allowRequest(env,{...req,redirectedRequestId:'x'}),false)
  assert.equal(allowRequest(env,{...req,resourceType:'Document'}),false)
})
test('文档和静态资源不授予应用接口访问权限',()=>{
  const get=(resourceType,url)=>allowRequest(env,{resourceType,request:{url,method:'GET'}})
  assert.equal(get('Document',env.doc),true)
  assert.equal(get('Document',env.doc+'?next=1'),false)
  assert.equal(get('Image','https://example.invalid/item.png'),true)
  assert.equal(get('XHR','https://example.invalid/item.png'),false)
  assert.equal(get('Image','https://example.invalid/api/list'),false)
})
const design={design_digest:'sample',trace:[{id:'A'}],cases:['可排期','待数据','待权限','待确认','可排期'].map((readiness,i)=>({id:'T'+i,rule:'A',priority:'P0',readiness}))}
const data={run:'one',design_digest:'sample',network:{probe:true,blocked:[],reads:[]},context:{},status:'complete',evidence:[{path:'s'}],
  cases:[{id:'T0',outcome:'pass',actual:'符合',shots:['s']}]}
test('未执行、已阻塞和待确认均不进入已测分母',()=>{
  assert.deepEqual(summarize(design,data).totals,{total:5,executed:1,pass:1,difference:0,blocked:2,envBlocked:0,envBlocksCount:0,pending:1,missed:1,p0Blocked:2})
})
test('同批、断点和重复结果不能冒充两轮通过',()=>{
  assert.throws(()=>compare({data,design},{data,design}))
  for(const variant of [{status:'interrupted'},{network:{probe:false}},{cases:data.cases.concat(data.cases)},{evidence:[]},{cases:[{...data.cases[0],id:'T1'}]}])
    assert.throws(()=>summarize(design,{...data,...variant}))
})
test('首轮差异复跑消失必须保留，不自动确认业务缺陷',()=>{
  const result=compare({design,data:{...data,cases:[{...data.cases[0],outcome:'difference',actual:'观察到差异'}]}},{design,data:{...data,run:'two'}})
  assert.equal(result.issues.length,1)
  assert.equal(result.issues[0].category,'差异待复核')
  assert.equal(result.stable,0)
})

test('离线模拟请求暂停，拦截非空写入并在中止后解除本页设置',async()=>{
  const calls=[],pending=[]
  const staticUrl='https://example.invalid/front/main.mjs'
  const page={
    url:async()=>env.doc,
    cdp:async(method,args)=>{
      calls.push([method,args?.requestId])
      if(method==='Fetch.failRequest')pending.push({method:'Network.loadingFailed',params:{requestId:args.requestId}})
    },
    events:async()=>pending.splice(0),
    evaluate:async(fn,arg)=>{
      if(!arg)return [staticUrl]
      pending.push({method:'Fetch.requestPaused',params:{requestId:'probe',networkId:'probe',resourceType:'Fetch',request:{url:staticUrl,method:'GET'}}})
    }
  }
  const fake={...env,entry:'https://example.invalid/',api_base:'https://example.invalid/api/',asset:u=>u===staticUrl,decode:()=>({ok:false})}
  assert.equal(probeScript({...fake,asset:()=>true},['https://other.invalid/app.js',staticUrl]),staticUrl)
  await assert.rejects(guarded(page,fake,async({drain,log})=>{
    assert.equal(log.probe,true)
    pending.push({method:'Fetch.requestPaused',params:{...req,requestId:'mock-write',request:{...req.request,postData:'{"change":true}'}}})
    await drain()
  }),/GUARD_STOP/)
  assert.deepEqual(calls.filter(x=>x[0]==='Fetch.failRequest').map(x=>x[1]),['probe','mock-write'])
  assert.ok(!calls.some(([name])=>name==='Fetch.continueRequest'))
  assert.deepEqual(calls.slice(-3).map(x=>x[0]),['Fetch.disable','Log.disable','Network.disable'])
})

test('复跑才出现的差异也必须列入清单',()=>{
  const result=compare({design,data},{design,data:{...data,run:'two',cases:[{...data.cases[0],outcome:'difference',actual:'新出现差异'}]}})
  assert.equal(result.issues[0].repeat,'新出现差异')
  assert.equal(result.stable,0)
})

const validPng=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex')

test('OPT-06：复制历史批次并改名但保留相同 events.jsonl UUID 冒充复跑时被 compare 拒绝',()=>{
  const base=mkdtempSync(join(root,'dup-'))
  const d={project:'alpha',task_id:'lookup',baseline:'b1',design_digest:'dup-check',trace:[{id:'R-1',basis:'第1行'}],
    cases:[{id:'C-1',rule:'R-1',priority:'P0',readiness:'可排期',title:'基础查询',setup:'登录',steps:['查询'],expected:'返回结果'}]}
  const b=batch(d,'build-1',base)
  b.data.network={probe:true,reads:[],blocked:[]}
  b.record('C-1',true,'符合')
  b.finish('complete')

  const srcDir=join(base,'runs',b.data.run)
  const fakeRun='trial-alpha-lookup-Fake01'
  const dstDir=join(base,'runs',fakeRun)
  mkdirSync(join(dstDir,'evidence'),{recursive:true})
  for(const name of ['plan.json','events.jsonl','review.md']){
    copyFileSync(join(srcDir,name),join(dstDir,name))
  }
  const clonedObs=JSON.parse(readFileSync(join(srcDir,'observations.json'),'utf8'))
  clonedObs.run=fakeRun
  writeFileSync(join(dstDir,'observations.json'),JSON.stringify(clonedObs,null,2))

  assert.throws(()=>compare(loadTrial(b.data.run,base),loadTrial(fakeRun,base)),/事件流水标识相同/)
})

test('OPT-R01：确认 Bug 强制校验判定说明与复现步骤，输出完整 8 要素人类可读结构',()=>{
  const base=mkdtempSync(join(root,'r01-'))
  const d={project:'alpha',task_id:'lookup',baseline:'b1',design_digest:'r01',project_name:'示例系统',title:'检索验收',scope:['search'],
    trace:[{id:'R-1',basis:'需求第3行',lines:[3]}],
    cases:[
      {id:'C-1',rule:'R-1',priority:'P0',readiness:'可排期',title:'清空检索条件',page:'检索页 → 顶部筛选区',setup:'已有历史查询结果',steps:['点击重置按钮'],expected:'列表与筛选框恢复默认'},
      {id:'C-2',rule:'R-1',priority:'P1',readiness:'可排期',title:'导出按钮文案',page:'检索页 → 右上角操作栏',setup:'列表非空',steps:['查看按钮文案'],expected:'显示“导出结果”'}
    ]}
  const b=batch(d,'v1',base)
  b.data.context={mode:'walkthrough'}
  // 确认 Bug 缺 reason 或 repro.steps 立即拒绝
  assert.throws(()=>b.record('C-1',false,'未清空',{},[],{verdict:'bug',reason:'只写原因没写复现步骤'}),/复现步骤/)
  assert.throws(()=>b.record('C-1',false,'未清空',{},[],{verdict:'bug',repro:{steps:['步骤1']}}),/判定说明/)

  b.record('C-1',false,'点击重置后列表仍残留上一次查询结果',{},[],{
    page:'检索页 → 顶部筛选区',
    verdict:'bug',
    kind:'状态未重置',
    severity:'P0 · 阻塞主流程',
    expectedPlain:'点击“重置”后，输入框清空且下方表格重新加载默认数据',
    actualPlain:'输入框清空了，但表格里依然显示刚才搜索的旧结果',
    reason:'前端重置按钮只清空了表单字段，没有触发列表重新查询，导致展示数据与筛选条件不一致。',
    repro:{preconditions:'进入检索页并输入关键词“测试”完成一次查询',steps:['点击右上角“重置”按钮','观察下方表格内容是否恢复为默认全量列表']}
  })
  b.record('C-2',false,'页面按钮文字为“下载表格”',{},[],{
    verdict:'diff_to_confirm',
    kind:'文案差异',
    expectedPlain:'按钮文案应为“导出结果”',
    actualPlain:'按钮实际显示为“下载表格”',
    reason:'需求文案与页面实际文案措辞不一致，需请产品确认是否需要统一。'
  })
  b.finish('complete')

  const rep=summarizeSingle(loadTrial(b.data.run,base))
  assert.equal(rep.confirmedBugs,1)
  assert.equal(rep.issues.length,2)
  assert.equal(rep.issues[0].category,'已确认 Bug')
  assert.equal(rep.issues[0].page,'检索页 → 顶部筛选区')
  assert.match(rep.issues[0].basisRef,/需求第3行/)
  assert.equal(rep.issues[0].repro?.steps?.length || rep.issues[0].steps.length,2)
  assert.equal(rep.issues[1].category,'差异待确认')
})

test('OPT-S01 / R02 / S02 / S04b / S05c：端到端单轮交互走查、易读单轮报告、跨模块总报告与框架反馈',()=>{
  const base=mkdtempSync(join(root,'e2e-'))
  for(const f of [...shipped,'package-lock.json','package.json']){
    mkdirSync(dirname(join(base,f)),{recursive:true})
    copyFileSync(join(ROOT,f),join(base,f))
  }
  linkDeps(base)
  for(const [from,to] of Object.entries({
    'project.yaml':'project.yaml','requirement.md':'requirements/lookup.md','task.md':'tasks/lookup.md','plan.yaml':'plans/lookup.yaml'
  })){
    const dst=join(base,'projects/library',to)
    mkdirSync(dirname(dst),{recursive:true})
    copyFileSync(join(ROOT,'templates/web',from),dst)
  }

  // 1. 开启单轮交互走查
  const started=startWalkthrough('library','lookup','2026.05-rc1',{base})
  assert.equal(started.mode,'walkthrough')
  const shotSrc=join(base,'tmp-shot.png')
  writeFileSync(shotSrc,validPng)

  // 2. 记录通过、确认 Bug（含脱敏截图和 XSS 注入测试）、差异待确认、环境阻塞、测试数据变动台账
  recordWalkthrough(started.run,{id:'L-01',ok:true,actual:'仅返回本馆 A1、A2 两册'},base)
  recordWalkthrough(started.run,{
    id:'L-02',ok:false,actual:'两册图书被合并成一行展示',
    shots:[{label:'bug-merge',sourcePath:shotSrc,masked:true}],
    detail:{
      page:'馆藏检索 - 书目查询页 → 结果列表<script>alert(1)</script>',
      verdict:'bug',
      kind:'列表展示异常',
      severity:'P1 · 高优修复',
      expectedPlain:'同一书号的 A1、A2 两册应分别占两行，各自展示条码',
      actualPlain:'页面把 A1 和 A2 合并为同一行，A2 的条码完全看不到',
      reason:'页面按书号去重后直接覆盖了同书号多册记录，违背逐册展示规则。',
      repro:{preconditions:'使用本馆测试读者登录',steps:['在书号框输入样本书号 A 并点查询','查看结果列表行数与条码列']}
    }
  },base)
  recordWalkthrough(started.run,{
    id:'L-03',ok:false,actual:'在架图书显示“在馆”而非“可借”',
    detail:{
      verdict:'diff_to_confirm',kind:'状态文案口径',
      expectedPlain:'在架未借出应显示“可借”',
      actualPlain:'页面显示为“在馆”',
      reason:'状态标签用词与文档描述存在差异，请业务确认是否沿用“在馆”。'
    }
  },base)
  recordWalkthrough(started.run,{type:'env_block',category:'测试数据缺口',reason:'测试库暂无有效空结果书号样本 Z',cases:['L-04']},base)
  recordWalkthrough(started.run,{type:'mutation',action:'新增测试借阅记录',summary:'新增临时样本记录 T-9001 并已删除还原',restored:true,cleanup:'已在后台删除 T-9001'},base)

  // 3. 收尾走查并用 report.mjs --single 生成单轮可读报告
  const done=finishWalkthrough(started.run,'complete',undefined,base)
  assert.equal(done.executed,3)
  const reportOut=execFileSync(process.execPath,['scripts/report.mjs','--single',started.run],{cwd:base,encoding:'utf8',stdio:'pipe'})
  const reportName=reportOut.match(/review-[A-Za-z0-9_-]{6}/)[0]
  const reportDir=join(base,'runs',reportName)
  const defectsMd=readFileSync(join(reportDir,'缺陷清单.md'),'utf8')
  const reportMd=readFileSync(join(reportDir,'测试报告.md'),'utf8')
  const html=readFileSync(join(reportDir,'报告.html'),'utf8')

  for(const kw of ['已确认 Bug','差异待确认','在哪（所在页面）','需求依据','应该是什么样','页面上现在是什么样','为什么算差异','如何复现']){
    assert.ok(defectsMd.includes(kw),'缺陷清单缺少：'+kw)
  }
  for(const kw of ['阶段性单轮走查报告','环境不具备 / 外部阻塞','测试数据变动与还原台账','T-9001']){
    assert.ok(reportMd.includes(kw),'测试报告缺少：'+kw)
  }
  assert.match(html,/阶段性单轮走查/)
  assert.match(html,/测试数据变动与还原台账/)
  assert.match(html,/T-9001/)
  assert.match(html,/data-copy=/)
  assert.doesNotMatch(html,/<script>alert\(1\)<\/script>/)
  assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  const scriptBlock=html.match(/<script>([\s\S]+?)<\/script>/)
  assert.ok(scriptBlock)
  assert.doesNotThrow(()=>new Script(scriptBlock[1]))

  // 4. 跨模块项目级总报告
  const proj=projectReport('library',base)
  assert.equal(proj.modules,1)
  assert.equal(proj.bugs,1)
  assert.equal(proj.diffs,1)
  assert.ok(existsSync(join(base,proj.output,'项目总报告.md')))
  assert.ok(existsSync(join(base,proj.output,'项目总报告.html')))
  assert.ok(existsSync(join(base,proj.output,'summary.json')))

  // 5. 框架改进建议留档
  const fb=recordFeedback('library','lookup','增强报告筛选体验',base)
  assert.equal(fb.status,'created')
  assert.ok(existsSync(join(base,fb.path)))
  assert.match(readFileSync(join(base,fb.path),'utf8'),/框架优化建议 · 增强报告筛选体验/)
})
