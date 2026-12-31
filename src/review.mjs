import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ROOT, ensureDir } from './config.mjs'
import { intake, plan } from './planning.mjs'
import { savePlanSnapshot } from './plan-assist.mjs'
import { workOnly } from './status.mjs'

const states = ['可排期','待权限','待数据','待确认']
const categoryLabels = { functional: '功能', boundary: '边界', ui_interaction: 'UI交互', api_contract: '接口契约', permission: '权限隔离', performance: '性能基线' }
const catLabel = c => categoryLabels[c.category || 'functional'] || c.category
const lines = t => t.lines.map(n=>'L'+n).join('、')
const md = s => String(s).replace(/[<>|\\\x60*_[\]]/g, c=>'\\'+c).replace(/[\r\n]+/g,' ')
const html = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
const feature = (p,c) => {
  const f=p.examples.find(e=>e.key===c.example)
  if (!f) return ''
  const src = f.source ? f.source + ' ' : ''
  const title = f.scenarioTitle ? '「' + f.scenarioTitle + '」' : ''
  return f.key + ' · ' + src + 'L' + f.line + (f.exampleLine ? ' / 示例 L' + f.exampleLine : '') + (title ? ' ' + title : '')
}
const count = (p,s) => p.counts.readiness[s] ?? 0
const pick = (p,s) => p.cases.filter(c=>c.readiness===s)
const ids = rows => rows.map(c=>c.id).join('、') || '—'
const mode = p => p.mode==='document' ? '仅需求文档' : '需求文档与 Feature'
const topics = {prerequisites:'启动条件',method:'测试方法与判定',data:'样本与替代条件',exclusions:'排除范围',questions:'待确认事项'}
const intro = p => [p.project_name, '基线 '+p.baseline, p.targets.join(' / '), mode(p), '只读 · 待评审 · 已执行 0 条'].join(' ｜ ')
const risk = p => p.cases.filter(c=>c.priority==='P0' && c.readiness!=='可排期')
const coverage = p => p.trace.length+' 条规则，'+(p.examples.length?p.examples.length+' 个 Feature 实例，':'')+p.cases.length+' 条用例。准备度只说明计划条件，不代表执行通过。'
function batchOrder(p) {
  const ready = pick(p, '可排期')
  const base = ['P0', 'P1', 'P2'].map(k => '- ' + k + '　' + ids(ready.filter(c => c.priority === k))).join('\n')
  if (ready.length > 0) return base
  const planned = ['P0', 'P1', 'P2'].map(k => {
    const group = p.cases.filter(c => c.priority === k && c.readiness !== '待确认')
    return '- ' + k + '（' + group.length + ' 条）　' + ids(group.slice(0, 12)) + (group.length > 12 ? ' 等' : '')
  }).join('\n')
  return base + '\n\n当前尚无立即可排期项；解除前置阻塞后建议按以下优先级分批推进：\n' + planned
}
function planMd(p) {
  const hasCat = p.cases.some(c => c.category && c.category !== 'functional')
  const catSummary = hasCat
    ? '测试类别分布：' + Object.entries(categoryLabels)
        .map(([k, lbl]) => [lbl, p.cases.filter(c => (c.category || 'functional') === k).length])
        .filter(([, n]) => n > 0).map(([lbl, n]) => lbl + ' ' + n + ' 条').join(' · ') + '。'
    : null
  const chunks = ['# '+md(p.title)+' · 测试计划',md(intro(p)),md(p.objective),md(coverage(p)),...(catSummary ? [catSummary] : []),
    '范围为 '+md(p.scope.join('、'))+'。计划经用户确认后才可进入 S4。',
    '| 准备度 | 数量 | 用例编号 |\n|---|---:|---|\n'+states.map(s=>'| '+s+' | '+count(p,s)+' | '+ids(pick(p,s))+' |').join('\n'),
    '### 高优先级阻塞项（'+risk(p).length+'）',
    risk(p).map(c=>'- '+c.id+' '+md(c.title).replace(/[。.]+$/,'')+'。'+md(c.blocker)).join('\n')||'无。',
    '### 建议分批顺序',
    batchOrder(p),
    'P0 优先处理权限与核心正确性，P1 关注功能完整性，P2 补充边界和探索。以上为测试优先级。']
  for(const [k,name] of Object.entries(topics)) chunks.push('## '+name,p[k].map(v=>'- '+md(v)).join('\n')||'无。')
  chunks.push('## 需求与用例对应关系',
    '| 规则 | 依据及需求行号 | 用例 | 未覆盖部分或边界 |\n|---|---|---|---|\n'+p.trace.map(t=>'| '+t.id+' | '+md(t.basis)+' · '+lines(t)+' | '+t.cases.join('、')+' | '+md(t.limit||'—')+' |').join('\n'))
  if(p.examples.length) chunks.push('## Feature 展开对照',
    p.examples.map(f=>'- '+feature(p,{example:f.key})+' → '+ids(p.cases.filter(c=>c.example===f.key))).join('\n'))
  chunks.push('## 后续结果口径','逐条保留首次结果、证据和复核记录。主动排除、阻塞、待确认和未执行分别统计。受阻的 P0 未解除时，保留该项风险，不出具全范围通过结论。只关联部分步骤的规则不得整条判通过。',
    '[测试用例清单](测试用例清单.md) · [交互评审](评审.html) · [结构化计划](plan.json)',
    '设计版本 '+p.design_digest.slice(0,12)+' · 资料版本 '+p.source_digest.slice(0,12))
  return chunks.join('\n\n')+'\n'
}
function casesMd(p) {
  const hasPage = p.cases.some(c => c.page)
  const head = hasPage ? '| 编号 | 优先级 | 所在页面 | 场景 | 规则 | 来源 | 准备度 |\n|---|---|---|---|---|---|---|'
    : '| 编号 | 优先级 | 场景 | 规则 | 来源 | 准备度 |\n|---|---|---|---|---|---|'
  const rows = p.cases.map(c => hasPage
    ? '| ' + [c.id, c.priority, md(c.page || '—'), md(c.title), c.rule, c.origin, c.readiness].join(' | ') + ' |'
    : '| ' + [c.id, c.priority, md(c.title), c.rule, c.origin, c.readiness].join(' | ') + ' |').join('\n')
  const chunks=['# '+md(p.title)+' · 测试用例清单',md(intro(p)),md(coverage(p)),
    '[返回测试计划](测试计划.md) · [交互评审](评审.html)', head + '\n' + rows]
  for(const c of p.cases) {
    const t=p.trace.find(t=>t.id===c.rule)
    const detail = ['## '+c.id+'　'+md(c.title),
      [c.priority,t.target,catLabel(c),c.readiness,c.origin,c.rule,lines(t),feature(p,c)].filter(Boolean).join(' · ')]
    if(c.page) detail.push('**所在页面**　'+md(c.page))
    detail.push('**依据**　'+md(t.basis),
      '**前置与数据**　'+md(c.setup),
      c.steps.map((s,i)=>(i+1)+'. '+md(s)).join('\n'),
      (c.origin==='探索'?'**观察口径**　':'**预期结果**　')+md(c.expected),'**证据**　'+md(c.evidence))
    if(c.blocker) detail.push('**暂缓原因**　'+md(c.blocker))
    if(t.limit) detail.push('**范围限制**　'+md(t.limit))
    chunks.push(...detail)
  }
  return chunks.join('\n\n')+'\n'
}

function reviewHtml(p) {
  const bullets = items => '<ul>'+items.map(s=>'<li>'+html(s)+'</li>').join('')+'</ul>'
  const row = (name,value) => value ? '<p><b>'+name+'</b>'+html(value)+'</p>' : ''
  const cards = p.cases.map(c=>{
    const t=p.trace.find(t=>t.id===c.rule)
    return '<details class="case" data-state="'+c.readiness+'" data-priority="'+c.priority+'" data-origin="'+c.origin+'" data-rule="'+c.rule+'">'+
      '<summary><code>'+c.id+'</code><small>'+c.priority+'</small><strong>'+html(c.title)+(c.page?' <small>['+html(c.page)+']</small>':'')+'</strong><small>'+c.origin+' · '+c.rule+'</small><em>'+c.readiness+'</em></summary>'+
      '<section>'+row('所在页面',c.page)+row('依据',[t.basis,lines(t),feature(p,c)].filter(Boolean).join(' · '))+row('规则',t.expected)+row('暂缓原因',c.blocker)+row('前置与数据',c.setup)+
      '<ol>'+c.steps.map(s=>'<li>'+html(s)+'</li>').join('')+'</ol>'+row(c.origin==='探索'?'观察口径':'预期结果',c.expected)+row('证据',c.evidence)+row('范围限制',t.limit)+'</section></details>'
  }).join('')
  const filters = Object.entries({state:'准备度',priority:'优先级',origin:'来源',rule:'规则'}).map(([key,label])=>{
    const values=new Set(p.cases.map(c=>c[key==='state'?'readiness':key]))
    return '<select aria-label="'+label+'" data-filter="'+key+'"><option value="">全部'+label+'</option>'+[...values].map(x=>'<option>'+html(x)+'</option>').join('')+'</select>'
  }).join('')
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
    '<title>'+html(p.title)+' · 评审</title><style>'+
    '*{box-sizing:border-box}body{margin:0;font:15px/1.7 "Microsoft YaHei",sans-serif;background:#f4f6f8;color:#203045}main{max-width:1100px;margin:auto;padding:28px 16px 60px}header{background:#112c42;color:white;border-radius:14px;padding:25px 30px}h1{font-size:26px;margin:8px 0}header small{color:#b3dfdc}h2{font-size:19px;margin-top:26px}nav{display:flex;gap:10px;margin:16px 0;flex-wrap:wrap}button,select{font:inherit;border:1px solid #cdd9df;background:white;border-radius:8px;padding:6px 10px;color:#21435b;cursor:pointer}button:hover,select:hover{border-color:#02847b}nav button{flex:1;min-width:109px;text-align:left;padding:12px 18px}button strong{display:block;font-size:24px}details{background:white;border:1px solid #dce3e8;border-radius:8px;margin:7px 0;overflow:hidden}summary{cursor:pointer;padding:12px 16px}section{padding:1px 20px 12px;border-top:1px solid #e2e9ef}ul,ol{padding-left:24px}li{margin:6px 0}b{margin-right:12px;color:#235476}.note{color:#884714;background:#fff5e6;padding:12px 16px;border-radius:9px}.bar{display:flex;align-items:center;flex-wrap:wrap;gap:7px;padding:10px 0;position:sticky;top:0;background:#f4f6f8}.case summary{display:grid;grid-template-columns:73px 34px 1fr 164px 70px;align-items:center;gap:10px}.case summary:hover{background:#f0faf8}em{font-style:normal;color:#934911;background:#fff1df;border-radius:6px;text-align:center;font-size:13px;padding:3px}[data-state="可排期"] em{color:#006456;background:#def5ee}small{color:#54677b}code{font-size:14px;color:#17506e}output{margin-left:auto}a{color:#005c65}@media(max-width:720px){.case summary{grid-template-columns:1fr auto auto}.case strong{grid-column:1/-1;grid-row:1}.case small:nth-last-child(2){grid-column:1/-1;grid-row:2}header{padding:18px}h1{font-size:21px}.bar{position:static}}@media print{.bar,nav{display:none}details{break-inside:avoid}}'+
    '</style><main><header><small>VERIFICATION LAB　/　S3　·　计划评审</small><h1>'+html(p.title)+'</h1>'+html(intro(p))+'<p>'+html(p.objective)+'</p></header><nav>'+
    [['',p.cases.length],...states.map(s=>[s,count(p,s)])].map(([s,n])=>'<button data-pick="'+s+'">'+(s||'全部用例')+'<strong>'+n+'</strong></button>').join('')+
    '</nav><p>'+html(coverage(p))+'</p><div class="note">P0 暂缓 '+risk(p).length+' 条　'+ids(risk(p))+'。按准备度筛选可查看原因。</div>'+
    '<h2>测试计划</h2>'+Object.entries(topics).map(([k,v])=>'<details><summary>'+v+'</summary>'+bullets(p[k])+'</details>').join('')+
    '<details><summary>需求追溯与部分覆盖</summary>'+bullets(p.trace.map(t=>t.id+' · '+lines(t)+'　'+t.expected+' → '+t.cases.join('、')+(t.limit?'　'+t.limit:'')))+'</details>'+
    '<h2>测试用例清单</h2><div class="bar">'+filters+'<button id="toggle">展开当前</button><output id="counter"></output></div>'+cards+
    '<p>只读评审　·　设计版本 '+p.design_digest.slice(0,12)+'　·　无执行入口</p></main>'+
    '<script>const cards=[...document.querySelectorAll(".case")],filters=[...document.querySelectorAll("select")],button=document.querySelector("#toggle");function update(){let n=0;for(const card of cards){card.hidden=filters.some(f=>f.value&&card.dataset[f.dataset.filter]!==f.value);if(!card.hidden)n++}document.querySelector("#counter").textContent=n+" / "+cards.length+" 条";button.textContent=cards.filter(c=>!c.hidden).some(c=>!c.open)?"展开当前":"收起当前"}filters.forEach(f=>f.onchange=update);document.querySelectorAll("[data-pick]").forEach(b=>b.onclick=()=>{filters.forEach(f=>f.value=f.dataset.filter==="state"?b.dataset.pick:"");update()});button.onclick=()=>{const open=button.textContent==="展开当前";cards.filter(c=>!c.hidden).forEach(c=>c.open=open);update()};cards.forEach(c=>c.ontoggle=update);update()</script></html>'
}

export function publish(project, task, root = ROOT) {
  workOnly(root)
  const result = plan(project, task, root)
  const { lines, summary } = intake(project, task, root)
  savePlanSnapshot(project, task, result, lines, summary, root)
  const output = {'测试计划.md':planMd(result),'测试用例清单.md':casesMd(result),
    '评审.html':reviewHtml(result),'plan.json':JSON.stringify(result,null,2)+'\n'}
  const folder = mkdtempSync(join(ensureDir(root,['runs']),'s3-'+project+'-'+task+'-'))
  for(const [name,body] of Object.entries(output)) writeFileSync(join(folder,name),body,{flag:'wx'})
  return { status:result.status,execution_enabled:false,executed:0,output:relative(root,folder).split('\\').join('/'),
    design_digest:result.design_digest,rules:result.trace.length,examples:result.examples.length,cases:result.cases.length,counts:result.counts }
}
