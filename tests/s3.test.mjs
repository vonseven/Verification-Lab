import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { parse, stringify } from 'yaml'
import { intake, plan } from '../src/planning.mjs'
import { publish } from '../src/review.mjs'
import { read, save, root, rejects } from './workspace.mjs'

const prd = '# 阅览\n\n本馆读者可查看状态。\n'
const feature = '# language: zh-CN\n@Web\n功能: 查询\n  规则: 范围\n    @LIB-001\n    场景大纲: 状态\n      当 输入<查询>\n      那么 查看状态\n      例子:\n        | 查询 |\n        | 一 |\n        | 二 |\n'
const scope = (id,task='lookup')=>'projects/'+id+'/requirements/'+task
const designFile='projects/library/plans/lookup.yaml'
const entry=()=>intake('library','lookup',root)
const build=()=>plan('library','lookup',root)
const report=()=>publish('library','lookup',root)
function fixture() {
  save(scope('library')+'.md',prd)
  save('projects/library/project.yaml',read('templates/project.yaml'))
  save('projects/library/tasks/lookup.md',read('templates/task.md'))
  const {source_digest,task_digest}=entry().summary
  const d = {
    version:'1.0',project:'library',task_id:'lookup',baseline:'edition-1',source_digest,task_digest,
    title:'查阅状态',objective:'核对本馆条目',method:['对照授权清单'],prerequisites:['测试身份'],
    data:['脱敏示例'],exclusions:['新增'],questions:[],trace:[{rule:'LIB-001',lines:[3]}],
    cases:[{id:'T-1',rule:'LIB-001',title:'查询状态',priority:'P1',origin:'需求',readiness:'可排期',
      setup:'本馆身份',steps:['打开列表','查看目标行'],expected:'显示可借',evidence:'状态摘要'}]
  }
  save(designFile,stringify(d))
  return d
}

test('单一自然语言文档可以先入场，不依赖项目配置、Feature、源码或环境',()=>{
  save(scope('single')+'.md', '\uFEFF'+prd.replaceAll('\n','\r\n'))
  const {summary:s}=intake('single','lookup',root)
  assert.equal(s.mode,'document')
  assert.deepEqual(s.sections,[1])
  assert.equal(s.task_digest,null)
  assert.equal(s.execution_enabled,false)
  assert.ok(!JSON.stringify(s).includes('本馆'))
  rejects(()=>publish('single','lookup',root), /整理项目/)
  rejects(()=>intake('../single','lookup',root), /标识/)
})

test('纯需求设计生成四份材料，保留旧批次、待评审状态和转义后的输出',()=>{
  const d=fixture()
  d.cases[0].title='<img src=x onerror=alert(1)>'
  save(designFile,stringify(d))
  const a=report(), b=report()
  assert.notEqual(a.output,b.output)
  assert.equal(a.status,'pending_review')
  assert.equal(a.execution_enabled,false)
  assert.equal(a.executed,0)
  const file=name=>readFileSync(join(root,a.output,name),'utf8')
  assert.ok(file('测试计划.md').includes('仅需求文档'))
  assert.ok(file('测试用例清单.md').includes('T-1'))
  const html=file('评审.html')
  assert.doesNotMatch(html,/<img src=x/)
  assert.match(html,/&lt;img/)
  assert.doesNotThrow(()=>new Script(html.match(/<script>([\s\S]+)<\/script>/)[1]))
  assert.equal(JSON.parse(file('plan.json')).trace[0].cases[0],'T-1')
})

test('外部资料经本机精确绑定读取，不允许跨任务、未声明类型或无正文',()=>{
  const binding=(o)=>save('.local/projects/external/lookup.sources.json',JSON.stringify(o))
  const lookup=()=>intake('external','lookup',root)
  const file=join(root,'inputs','small.md')
  save('inputs/small.md',prd)
  const source={project:'external',task_id:'lookup',prd:file}
  binding(source)
  assert.equal(lookup().summary.mode,'document')
  binding({...source,task_id:'other'})
  rejects(lookup,/不匹配/)
  binding({...source,prd:'../../x.md'})
  rejects(lookup,/绝对路径/)
  binding({...source,prd:file+'.js'})
  rejects(lookup,/绝对路径/)
  binding(source)
  save('inputs/small.md','# 空标题\n')
  rejects(lookup,/正文/)
})

for(const [name,change,error] of [
  ['旧任务摘要',d=>d.task_digest='a'.repeat(64),/task_digest/],
  ['换项目',d=>d.project='other',/project/],
  ['换基线',d=>d.baseline='A',/baseline/],
  ['外来规则',d=>d.cases[0].rule='UNKNOWN',/未知规则/],
  ['重复用例',d=>d.cases.push({...structuredClone(d.cases[0]),title:'另一个标题'}),/重复/],
  ['无效行号',d=>d.trace[0].lines=[200],/行/],
  ['空白行',d=>d.trace[0].lines=[2],/行/],
  ['未给出预期',d=>d.cases[0].expected='待确认',/expected/],
  ['阻塞无原因',d=>d.cases[0].readiness='待权限',/阻塞原因/],
  ['探索冒充验收',d=>d.cases[0].origin='探索',/待确认/],
  ['设计声明执行',d=>d.execution_enabled=true,/协议外/],
  ['缺失 Feature',d=>Object.assign(d.cases[0],{origin:'Feature',example:'LIB-001#1'}),/不匹配/],
  ['未覆盖正式规则',d=>Object.assign(d.cases[0],{origin:'探索',readiness:'待确认',blocker:'规格未定'}),/正式用例/]
]) {
  test('拒绝计划 · '+name,()=>{
    const d=fixture()
    change(d)
    save(designFile,stringify(d))
    rejects(report,error)
  })
}

test('真实改动文档或预期后旧计划失效',()=>{
  fixture()
  save(scope('library')+'.md',prd+'补充规则')
  rejects(build,/source_digest/)
  fixture()
  save('projects/library/tasks/lookup.md',read('templates/task.md').replace('可借','借出'))
  rejects(build,/task_digest/)
})

test('Gherkin 正式解析中文规则、两个示例和缺行，拒绝重复 ID、坏语法及错配',()=>{
  const d=fixture()
  const path=scope('library')+'.feature'
  save(path,feature)
  const s=entry().summary
  assert.deepEqual(s.examples.map(x=>[x.key,x.exampleLine]),[['LIB-001#1',11],['LIB-001#2',12]])
  d.source_digest=s.source_digest
  Object.assign(d.cases[0],{origin:'Feature',example:'LIB-001#1'})
  save(designFile,stringify(d))
  rejects(build,/未映射/)
  d.cases.push({...structuredClone(d.cases[0]),id:'T-2',example:'LIB-001#2'})
  save(designFile,stringify(d))
  assert.equal(build().examples.length,2)
  save(path,feature+feature.slice(feature.indexOf('    @LIB-001')))
  rejects(entry,/重复/)
  save(path,feature.replace('| 二 |','| 二 | 三 |'))
  rejects(entry,/解析失败/)
  save(path,feature.replace('@LIB-001','@LIB-002'))
  d.source_digest=entry().summary.source_digest
  save(designFile,stringify(d))
  rejects(build,/不匹配/)
})
