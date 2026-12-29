import {test} from 'node:test'
import assert from 'node:assert/strict'
import {allowRequest,guarded,probeScript} from '../src/ego-read.mjs'
import {compileReads} from '../src/policy.mjs'
import {summarize,compare} from '../src/results.mjs'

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
  assert.deepEqual(summarize(design,data).totals,{total:5,executed:1,pass:1,difference:0,blocked:2,pending:1,missed:1,p0Blocked:2})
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
