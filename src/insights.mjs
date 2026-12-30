import { actions, kinds, reasons, phases, errorKinds } from './activity.mjs'

const select=(rows,type)=>rows.filter(r=>r.type===type)
const sum=(items,key)=>items.reduce((n,x)=>n+(x[key]??0),0)
const tally=keys=>{
  const counts={}
  for(const key of keys)counts[key]=(counts[key]??0)+1
  return counts
}
const ratio=(n,d)=>d?n+'/'+d+'（'+Math.round(100*n/d)+'%）':'无可用分母'
const reasonsText=map=>Object.entries(map).map(([k,n])=>reasons[k]+' × '+n).join('、')||'无记录'
const labels={confirmed:'已确认',suspected:'疑似',requirement:'需求不清',ux:'体验',environment:'环境',
  data:'数据',script:'脚本',blocked:'阻塞',yes:'已复现',no:'未复现',unsafe:'不宜复现',unknown:'未核实',
  new:'新建',reused:'直接复用',adapted:'修改后复用',complete:'已结束',interrupted:'中断',open:'未收尾',damaged:'记录不完整'}

export function runSummary(rows,damaged=false,verifiedEvidence=null){
  const first=rows[0],last=rows.at(-1)
  const end=last.type==='end'&&!damaged?last:null
  const status=damaged?'damaged':end?.status??'open'
  const results=select(rows,'result'),different=results.filter(r=>!r.ok)
  const problems=new Set(different.map(r=>r.caseNo))
  const latest=(type,field)=>[...new Map(select(rows,type).filter(r=>problems.has(r.caseNo))
    .map(r=>[r.caseNo,r[field]])).values()]
  const classify=latest('triage','category'), replay=latest('reproduce','outcome')
  const failed=rows.filter(r=>r.type==='step'&&!r.ok)
  const retry=select(rows,'retry'), human=select(rows,'manual'), usage=select(rows,'usage')
  const network=rows.find(r=>r.type==='network')
  const signals=rows.filter(r=>['retry','manual','adjust'].includes(r.type)).map(r=>r.reason)
  signals.push(...failed.map(r=>r.reason??'unknown'),...classify.filter(c=>Object.hasOwn(reasons,c)))
  if(end?.reason)signals.push(end.reason)
  if(network?.failed)signals.push('network')
  if(network?.blocked)signals.push('guard')
  if(verifiedEvidence && !verifiedEvidence.ok)signals.push('evidence')
  const counts=tally(rows.map(r=>r.type))
  const withEvidence=verifiedEvidence&&typeof verifiedEvidence.verifiedDiffWithEvidence==='number'
    ? verifiedEvidence.verifiedDiffWithEvidence
    : different.filter(r=>r.shots>0).length
  return {id:first.id,project:first.project,task:first.task,framework:first.framework,at:first.at,status,ms:end?.ms??null,
    last:last.type,lastAction:last.action??null,planned:first.planned,ready:first.ready,executed:results.length,
    passed:results.length-different.length,differences:different.length,
    withEvidence,classification:tally(classify),reproduction:tally(replay),
    steps:counts.step??0,stepFailures:failed.length,failedActions:tally(failed.map(r=>r.action)),
    retries:retry.length,retryReasons:tally(retry.map(r=>r.reason)),
    manual:human.length,manualReasons:tally(human.map(r=>r.reason)),adjustments:counts.adjust??0,recovered:counts.recovered??0,
    mode:rows.find(r=>r.type==='asset')?.mode??null,signals:[...new Set(signals)],
    calls:usage.length?sum(usage,'calls'):null,tokens:usage.length&&usage.every(r=>r.tokens!==undefined)?sum(usage,'tokens'):null,
    firstPass:status==='complete'&&results.length===first.ready&&first.ready>0&&!different.length&&!failed.length&&!retry.length,
    network:network?{reads:network.reads,failed:network.failed,blocked:network.blocked,exceptions:network.exceptions}:null}
}

export function reviewText(rows){
  const r=runSummary(rows)
  const timeline=rows.filter(x=>x.type!=='begin').map(x=>{
    const detail=[actions[x.action],reasons[x.reason],labels[x.category??x.outcome??x.status??x.mode],
      x.ok===true?'通过':x.ok===false?(x.type==='result'?'差异待复核':'失败'):'',
      x.type==='capture'?'第 '+x.index+' 张':'',x.type==='usage'?x.calls+' 次调用':''].filter(Boolean).join(' · ')
    return '| '+[x.seq,x.at.slice(11,23),x.caseNo??'—',kinds[x.type],detail||'—',x.ms??'—'].join(' | ')+' |'
  })
  return ['# 本次执行复盘','',r.at+' · V'+r.framework+' · '+labels[r.status]+' · '+r.ms+' ms · '+r.id,
    '项目代号 '+r.project+' · 任务代号 '+r.task,'',
    '计划 '+r.planned+' 条，可排期 '+r.ready+' 条，已记录 '+r.executed+' 条，通过 '+r.passed+' 条，差异 '+r.differences+' 条。',
    '差异附图 '+ratio(r.withEvidence,r.differences)+'。脚本来源'+(labels[r.mode]??'未登记')+'。',
    '重试 '+r.retries+' 次（'+reasonsText(r.retryReasons)+'），人工介入 '+r.manual+' 次（'+reasonsText(r.manualReasons)+'）。',
    '操作失败 '+r.stepFailures+' 次，调整 '+r.adjustments+' 次，恢复 '+r.recovered+' 次。模型调用 '+(r.calls??'未登记')+'，Token '+(r.tokens??'未知')+'。',
    '','序号对应 [事件流水](events.jsonl)。用例号是 [计划](plan.json) 中从 1 起的顺序。只统计已登记操作。开始事件见流水。','',
    '| 序号 | UTC | 用例 | 事件 | 内容 | 毫秒 |','|---:|---|---:|---|---|---:|',...timeline,''].join('\n')
}

function totals(runs){
  const closed=runs.filter(r=>r.ms!==null)
  const attempts=closed.filter(r=>r.ready>0)
  const tagged=runs.filter(r=>r.mode), replay=runs.map(r=>r.reproduction)
  return {runs:runs.length,closed:closed.length,completed:runs.filter(r=>r.status==='complete').length,
    interrupted:runs.filter(r=>r.status==='interrupted').length,unfinished:runs.length-closed.length,
    durationMs:sum(closed,'ms'),firstPass:sum(attempts,'firstPass'),eligible:attempts.length,
    planned:sum(runs,'planned'),executed:sum(runs,'executed'),passed:sum(runs,'passed'),differences:sum(runs,'differences'),
    confirmed:sum(runs.map(r=>r.classification),'confirmed'),reproduced:sum(replay,'yes'),attempted:sum(replay,'yes')+sum(replay,'no'),
    withEvidence:sum(runs,'withEvidence'),scriptIssues:runs.filter(r=>r.signals.some(k=>['locator','script'].includes(k))).length,
    environmentIssues:runs.filter(r=>r.signals.some(k=>['environment','network'].includes(k))).length,
    reused:tagged.filter(r=>r.mode==='reused').length,tagged:tagged.length,steps:sum(runs,'steps'),stepFailures:sum(runs,'stepFailures'),
    manual:sum(runs,'manual'),retries:sum(runs,'retries'),adjustments:sum(runs,'adjustments'),recovered:sum(runs,'recovered'),
    calls:runs.some(r=>r.calls!==null)?sum(runs,'calls'):null,tokens:runs.some(r=>r.tokens!==null)?sum(runs,'tokens'):null,
    tokenRuns:runs.filter(r=>r.tokens!==null).length}
}

const advice={
  locator:'对照失败前后的控件状态，优先核对稳定定位与显式等待。',login:'核对登录有效期、交接时机和复用条件。',
  permission:'核对获准身份及独立授权矩阵，不能扩大权限。',environment:'对照部署版本、环境可用性与请求状态。',
  data:'补充脱敏且可重复使用的既有数据条件。',script:'检查脚本与页面版本的对应关系，保留原业务断言。',
  timeout:'检查等待条件与真实加载状态，避免增加盲目重试。',network:'核对请求失败与测试环境健康状况。',
  guard:'暂停涉及该路径的批量执行，人工核对授权及保护规则。',input:'检查输入模板、来源版本和准入提示。',
  requirement:'列出含糊预期并请产品确认。',evidence:'检查脱敏范围和失败时的取证时机。',
  user:'区分必要接管和可以减少的重复操作。',unknown:'回看最后一个有记录的操作并补充分类。'
}
function group(rows,key){
  const result=new Map()
  for(const row of rows){
    const id=key(row)
    if(!result.has(id))result.set(id,[])
    result.get(id).push(row)
  }
  return [...result.entries()].sort(([a],[b])=>a.localeCompare(b))
}
export function analyze({runs,history,quality}){
  const sorted=[...runs].sort((a,b)=>a.at.localeCompare(b.at))
  const groups=group(sorted,r=>r.project).map(([project,list])=>({project,...totals(list)}))
  const trend=group(sorted,r=>r.at.slice(0,7)).map(([month,list])=>({month,...totals(list)}))
  const versions=group(sorted,r=>r.framework).map(([framework,list])=>({framework,...totals(list)}))
  const notes=history.filter(x=>x.type==='note')
  const commands=history.filter(x=>x.type==='phase')
  const phasesByType=group(commands,r=>r.operation).map(([operation,list])=>({operation,ms:sum(list,'ms'),...tally(list.map(r=>r.outcome))}))
  const errorKindCounts=tally(commands.filter(r=>r.errorKind).map(r=>r.errorKind))
  const internalBugs=errorKindCounts.internal_bug??0
  const recommendations=[]
  for(const reason of Object.keys(reasons)){
    const hits=sorted.filter(r=>r.signals.includes(reason))
    const outside=notes.filter(n=>n.reason===reason&&n.operation!=='recovered')
    const projects=new Set([...hits,...outside].map(r=>r.project)).size
    if(!projects)continue
    recommendations.push({reason,projects,batches:hits.length,notes:outside.length,
      priority:reason==='guard'?'先核对访问保护':projects>1?'跨项目候选':hits.length>1?'项目内重复':'单项目观察',
      examples:hits.slice(-3).map(r=>r.id),suggestion:advice[reason]})
  }
  recommendations.sort((a,b)=>Number(b.reason==='guard')-Number(a.reason==='guard')||b.projects-a.projects||b.batches-a.batches)
  return {schema:'1.2',quality,totals:totals(sorted),groups,trend,versions,phases:phasesByType,errorKinds:errorKindCounts,internalBugs,notes,runs:sorted,recommendations}
}

export function render(report){
  const {totals:t,quality:q,groups,trend,recommendations,phases:commands,notes,errorKinds:ek={},internalBugs=0}=report
  const table=(key,list)=>['| '+key+' | 批次 | 中断 | 未收尾或损坏 | 通过 / 执行 | 操作失败 | 人工 | 重试 | 平均耗时（秒） |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...list.map(x=>'| '+[x.project??x.month??x.framework,x.runs,x.interrupted,x.unfinished,x.passed+' / '+x.executed,x.stepFailures,x.manual,x.retries,
      x.closed?(x.durationMs/1000/x.closed).toFixed(2):'—'].join(' | ')+' |'),'']
  const limits='只统计有记录的事件，未登记不代表未发生。项目和任务用标识摘要关联，同名项目合并。'
  const analysis=['# 项目运行分析','',limits,'',
    '共 '+groups.length+' 个有批次记录的项目，'+t.runs+' 批。完整结束 '+t.completed+'，中断 '+t.interrupted+'，未收尾或损坏 '+t.unfinished+'。已收尾耗时合计 '+(t.durationMs/1000).toFixed(2)+' 秒。',
    '计划执行 '+ratio(t.executed,t.planned)+'，用例通过 '+ratio(t.passed,t.executed)+'。有可排期用例的已收尾批次中，一次通过 '+ratio(t.firstPass,t.eligible)+'。',
    '脚本直接复用 '+ratio(t.reused,t.tagged)+'。脚本或定位异常涉及 '+t.scriptIssues+' 批，环境或网络异常涉及 '+t.environmentIssues+' 批。',
    '差异 '+t.differences+' 次，附图 '+ratio(t.withEvidence,t.differences)+'。人工标记确认缺陷 '+t.confirmed+' 次，已尝试的复现成功 '+ratio(t.reproduced,t.attempted)+'。按用例批次计数，未跨批去重缺陷。',
    '操作失败 '+t.stepFailures+' 次，重试 '+t.retries+' 次，人工介入 '+t.manual+' 次，适配调整 '+t.adjustments+' 次，恢复 '+t.recovered+' 次。',
    '已登记模型调用 '+(t.calls??'未知')+'，Token '+(t.tokens??'未知')+'，具备用量计数的批次 '+t.tokenRuns+'。','',
    '## 按项目','',...table('项目代号',groups),'## 按开始月份（UTC）','',...table('月份',trend),
    '## 按母版版本','',...table('版本',report.versions),
    '## 批次外记录','',...commands.map(x=>'- '+phases[x.operation]+'，成功 '+(x.ok??0)+'，阻塞 '+(x.blocked??0)+'，拒绝 '+(x.rejected??0)+'，耗时 '+x.ms+' ms'),
    '另有人工或 Agent 补记 '+notes.length+' 条（'+reasonsText(tally(notes.map(x=>x.reason)))+'），未混入批次统计。','',
    '## 框架健康度（轻日志统计）','',
    internalBugs?'**告警**：检测到 '+internalBugs+' 次框架内部未预期异常（`internal_bug`），请通过 `node scripts/lab.mjs logs --errors` 查看脱敏落点并排查修复。':'未检测到框架内部未预期异常（`internal_bug = 0`）。',
    Object.keys(ek).length?'失败分类分布：'+Object.entries(ek).map(([k,n])=>(errorKinds[k]||k)+' × '+n).join('、')+'。':'无命令失败分类记录。','',
    '## 数据质量','', '重复记录 '+q.duplicates+'，缺流水的旧批次 '+q.missing+'，损坏文件 '+q.damaged+'，拒读或超限 '+q.skipped+'，缺失或异常附件 '+(q.missingEvidence??0)+'。',
    '逐批原因、状态与用量见 [summary.json](summary.json)。未收尾也可能表示仍在执行。',''].join('\n')
  const suggestions=['# 母版优化建议','', '仅供人工评审。先验证是否跨项目重复，保留业务预期和原始结果。不自动修改代码或执行命令。','']
  if(internalBugs){
    suggestions.push('## 优先排查 · 框架内部异常（internal_bug）','','命令流水共记录 '+internalBugs+' 次非预期内部异常，请运行 `node scripts/lab.mjs logs --errors` 核对源码相对行号并优先补齐回归测试。','')
  }
  for(const x of recommendations){
    suggestions.push('## '+x.priority+' · '+reasons[x.reason],'',
      '涉及 '+x.projects+' 个项目、'+x.batches+' 个不同批次，另有批次外补记 '+x.notes+' 条。',x.suggestion,
      x.examples.length?'核对批次 '+x.examples.join('、')+'。':'只有补记，缺少关联执行证据。','')
  }
  if(!recommendations.length)suggestions.push('没有足够的已分类异常信号，暂不建议修改母版。')
  for(const x of commands.filter(x=>x.rejected||x.blocked)){
    suggestions.push('','- '+phases[x.operation]+'有 '+(x.rejected??0)+' 次拒绝、'+(x.blocked??0)+' 次阻塞。先核对输入、绑定或报告条件，不能据此认定框架故障。')
  }
  if(q.damaged||q.missing||q.skipped||q.missingEvidence||t.unfinished)suggestions.push('部分流水或附件缺失、异常、未结束或无法核实。优先补齐核实后再评估。')
  return {'项目运行分析.md':analysis,'母版优化建议.md':suggestions.join('\n'),'summary.json':JSON.stringify(report,null,2)+'\n'}
}
