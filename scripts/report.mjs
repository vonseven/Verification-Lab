import { mkdtempSync, writeFileSync } from 'node:fs'
import { join,basename } from 'node:path'
import { ROOT, inspect } from '../src/config.mjs'
import { loadTrial,compare } from '../src/results.mjs'
import { activity } from '../src/activity.mjs'
import { workOnly } from '../src/status.mjs'
import { checkpoint } from '../src/handoff.mjs'

workOnly()
const [a,b]=process.argv.slice(2)
const started=performance.now()
const first=loadTrial(a)
function logReport(outcome){
  activity(first.data.project,first.data.task,{type:'phase',operation:'report',outcome,ms:Math.round(performance.now()-started)})
}
process.once('exit',code=>{if(code)logReport('rejected')})
const r=compare(first,loadTrial(b))
const {totals:t,repeatTotals:q,cases,runs,issues}=r
const dir=mkdtempSync(join(inspect(ROOT,['runs'],false,true),'review-'))
const write=(file,content)=>writeFileSync(join(dir,file),content,{flag:'wx'})
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const cell=s=>esc(s).replaceAll('|','&#124;').replace(/\r?\n/g,' ')
const fmt=s=>new Date(s).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})
const file=(i,path)=>'../'+runs[i].id+'/'+path
const assets=c=>[...c.shots.map(p=>[0,p]),...c.repeatShots.map(p=>[1,p])]
const href=(c,i)=>assets(c).filter(([j])=>j===i).map(([j,p],k)=>'['+(j?'复跑':'首轮')+(k+1)+']('+file(j,p)+')').join(' ')
const inputs=runs.map((g,i)=>[i?'复跑':'首轮',fmt(g.start),Math.round((Date.parse(g.end)-Date.parse(g.start))/1000)+' 秒',
  g.network.reads.length+' 次查询，'+g.network.reads.filter(x=>x.ok).length+' 次成功',g.network.blocked.length+' 条非探针拦截',g.screens+' 张截图'])
const note=t.pass===t.executed&&t.executed>0&&r.stable===t.executed&&q.executed===t.executed&&!issues.length?
  '两轮已执行项全部通过，未发现可报告的业务缺陷。':'存在未复核结果，请逐项查看差异。'
const conclusion=note+(t.blocked+t.missed+t.pending?' 尚有未覆盖项，不作全范围通过结论。':'')
const scope=r.scope.join('、')
const context=runs[0].context??{}
const env=[r.project,'需求基线 '+r.baseline,'部署构建 '+r.build,context.browserTool,context.browser,context.screen?.join(' × '),context.script].filter(Boolean).join('  /  ')
const limits=['执行范围为 '+scope+'。页面与本次查询响应交叉核对，仍需独立资料验证上游业务事实。','前端文件名仅用于区分批次，不能证明部署与需求版本对应。','在已登录标签页执行。仅核对本页 HTTP(S) 请求。脱敏截图遮挡业务内容，字段比对在遮挡前完成。',...r.exclusions]
const mdTable=(head,rows)=>['| '+head.join(' | ')+' |','| '+head.map(()=> '---').join(' | ')+' |',...rows.map(x=>'| '+x.join(' | ')+' |')].join('\n')
const defects=['# '+r.title+' · 缺陷清单','',conclusion,'','待复核差异 '+issues.length+' 项。阻塞、需求待确认和执行器异常单列，不并入业务缺陷。','']
for(const x of issues)defects.push('## '+x.id+' · '+x.title,'',x.category+' · '+x.severity+' · '+x.case+' · '+x.rule+' · '+scope,
  '',x.setup,'',...x.steps.map((s,i)=>(i+1)+'. '+s),'','- 预期为 '+x.expected,'- 首轮为 '+x.actual,'- 复跑为 '+x.repeat,
  '- '+x.reproduction,'- '+href(x,0)+' '+href(x,1),'')
defects.push('[测试报告](测试报告.md) · [两轮网络摘要](result.json)')
write('缺陷清单.md',defects.join('\n'))
write('result.json',JSON.stringify({...r,conclusion,limits},null,2))
const md=['# '+r.title,'',conclusion,'',env,'',
  '计划 '+t.total+' 条，首轮执行 '+t.executed+' 条，通过 '+t.pass+' 条，差异 '+t.difference+' 条。复跑通过 '+q.pass+' 条，两轮状态一致 '+r.stable+' 条。',
  '阻塞 '+t.blocked+' 条，其中 P0 共 '+t.p0Blocked+' 条。待确认 '+t.pending+' 条，其他未执行 '+t.missed+' 条。','',
  '[交互报告](报告.html) · [缺陷清单](缺陷清单.md) · [结构化结果](result.json) · [计划快照]('+file(0,'plan.json')+')','',
  '## 运行记录（北京时间）','',mdTable(['批次','开始时间','时长','只读请求','拦截','证据'],inputs),'',
  ...runs.map((g,i)=>'- ['+(i?'复跑':'首轮')+'观测、截图摘要及脱敏网络记录]('+file(i,'observations.json')+')'),'',
  '## 待补条件','',mdTable(['用例','优先级','状态','缺少条件'],cases.filter(x=>!x.outcome).map(c=>[c.id,c.priority,c.state,cell(c.actual)])),'',
  '## 已执行用例','',mdTable(['用例','场景','需求','首轮 / 复跑','首轮观测','证据'],cases.filter(c=>c.outcome).map(c=>
    [c.id,cell(c.title),c.rule,c.state+' / '+c.repeat,cell(c.actual),href(c,0)+' '+href(c,1)])),'',
  '## 需求映射','',mdTable(['需求','依据','首轮已执行 / 设计','首轮通过'],r.coverage.map(x=>[x.rule,cell(x.basis),x.executed+' / '+x.total,x.passed])),
  '','分母为计划内用例，不表示完整业务需求验收比例。','','## 边界','',...limits.map(x=>'- '+x)]
write('测试报告.md',md.join('\n'))
const htmlRows=cases.map(c=>{
  const status=c.state==='通过'&&c.consistent?'ok':c.outcome?'review':'hold'
  const photos=assets(c).map(([i,path])=>'<a href="'+file(i,path)+'" target="_blank"><img loading="lazy" alt="脱敏实测截图" src="'+file(i,path)+'">'+(i?'复跑':'首轮')+' · '+esc(path.slice(9,-4))+'</a>').join('')
  return '<details class="'+status+'"><summary><span>'+esc(c.id)+' · '+esc(c.priority)+'</span><b>'+esc(c.title)+'</b><small>'+esc(c.rule)+'</small><em>'+esc(c.state)+(c.consistent?'':' / '+esc(c.repeat))+'</em></summary><section><h3>条件</h3>'+esc(c.setup)+'<ol>'+c.steps.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ol><h3>预期</h3>'+esc(c.expected)+'<h3>'+(c.outcome?'首轮观测':'待补条件')+'</h3>'+esc(c.actual)+(c.outcome?'<h3>复跑观测</h3>'+esc(c.repeatActual):'')+'<div class="gallery">'+photos+'</div></section></details>'
}).join('')
const cards=[['计划',t.total],['首轮通过',t.pass+'/'+t.executed],['复跑通过',q.pass+'/'+q.executed],['差异',issues.length],['阻塞',t.blocked],['待确认',t.pending],['其他未执行',t.missed]]
write('报告.html','<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src \'self\' file:; style-src \'unsafe-inline\'"><title>'+esc(r.title)+'</title><style>'+
'body{background:#f5f7f8;color:#162f41;margin:0;font:15px/1.75 "Microsoft YaHei",sans-serif}main{max-width:1120px;margin:auto;padding:34px 5vw}header{background:#12394b;color:white;border-radius:16px;padding:28px}header small{color:#b5e3d9}h1{font-size:28px;line-height:1.4;margin:.45em 0}h2{margin:30px 0 10px;font-size:19px}h3{font-size:15px;margin:12px 0 2px}nav,article{display:flex;flex-wrap:wrap;gap:10px;margin:17px 0}a{color:#00675f;text-decoration:underline;text-underline-offset:4px}article div,details{background:white;border:1px solid #dae3e6;border-radius:10px;padding:12px}article div{flex:1;min-width:84px}strong{display:block;font-size:23px}details{margin:6px 0}summary{cursor:pointer;display:grid;grid-template-columns:135px 1fr 125px 130px;align-items:center;gap:6px}summary b:before{content:"＋ ";color:#72878c}details[open] summary b:before{content:"− "}em{font-style:normal;text-align:center;color:#96520c;background:#fff1d9;border-radius:6px}.ok em{background:#e0f6ed;color:#105d4c}.review em{background:#ffe9e6;color:#a72727}section{padding:6px 4% 12px;overflow-wrap:anywhere}.gallery{display:grid;grid-template-columns:1fr 1fr;gap:15px;margin-top:14px}img{width:100%;border:1px solid #ddd;display:block}#gap:checked~details.ok{display:none}small,span{color:#526879}label{cursor:pointer}@media(max-width:720px){summary{grid-template-columns:1fr 1.6fr}.gallery{grid-template-columns:1fr}h1{font-size:22px}}</style><main>'+
'<header><small>VERIFICATION LAB　 /　只读业务试用</small><h1>'+esc(r.title)+'</h1>'+esc(conclusion)+'<br><small>'+esc(env)+'</small></header><article>'+cards.map(([name,n])=>'<div>'+name+'<strong>'+n+'</strong></div>').join('')+'</article>'+
'<nav><a href="测试报告.md">测试报告</a><a href="缺陷清单.md">缺陷清单</a><a href="result.json">结构化结果</a></nav>'+
inputs.map((row,i)=>'<p><a href="'+file(i,'observations.json')+'">'+row[0]+'</a>　'+row.slice(1).map(esc).join('　')+'</p>').join('')+
'<h2>用例与证据</h2><p>展开查看操作、预期、两轮观测和脱敏实测截图。时间为北京时间。</p><input type="checkbox" id="gap"><label for="gap"> 仅看差异与未覆盖项</label>'+htmlRows+
'<h2>适用范围</h2><ul>'+limits.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul></main></html>')
checkpoint(first.data.project,first.data.task)
logReport('ok')
console.log(basename(dir),t,q,'consistent',r.stable,'issues',issues.length)
