import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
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
  rmSync(join(root,path),{force:true})
})

test('OPT-01：最小范围 task_digest 对新增基线、修改展示名和无关 scope 免疫，改依赖 scope 或白名单精确失效',()=>{
  const d=fixture()
  assert.equal(build().cases.length,1)
  const cfg=parse(read('templates/project.yaml'))
  cfg.name='展示名称已更新'
  cfg.baselines.push('edition-2')
  cfg.scopes.unrelated={title:'无关范围',target:'web',accounts:['reader'],reads:[]}
  save('projects/library/project.yaml',stringify(cfg))
  assert.equal(entry().summary.task_digest,d.task_digest)
  assert.equal(build().cases.length,1)

  // 修改当前任务所选 scope 的 reads 立即失效
  cfg.scopes.holdings.reads.push({method:'GET',path:'extra'})
  save('projects/library/project.yaml',stringify(cfg))
  assert.notEqual(entry().summary.task_digest,d.task_digest)
  rejects(build,/task_digest/)

  // 恢复 reads，修改 allowed_hosts 亦触发失效
  const cfg2=parse(read('templates/project.yaml'))
  cfg2.allowed_hosts=['test.library.invalid']
  save('projects/library/project.yaml',stringify(cfg2))
  assert.notEqual(entry().summary.task_digest,d.task_digest)
  rejects(build,/task_digest/)
})

test('OPT-05 & OPT-R01 & OPT-S05b：缺正式用例点名规则 ID、阻塞项去双句号、输出 page 与零可排期建议分批顺序',()=>{
  const d=fixture()
  d.cases[0].origin='探索'
  d.cases[0].readiness='待确认'
  d.cases[0].blocker='规则未定。'
  save(designFile,stringify(d))
  rejects(build,/LIB-001/)

  const d2=fixture()
  d2.cases[0].page='馆藏管理 - 书目查询页 → 结果表格'
  d2.cases[0].priority='P0'
  d2.cases[0].readiness='待数据'
  d2.cases[0].blocker='缺少两馆测试样本。'
  d2.cases.push({...structuredClone(d2.cases[0]),id:'T-2',priority:'P2',title:'次要校验',blocker:'等待二级权限。'})
  save(designFile,stringify(d2))
  const out=report()
  const planMd=readFileSync(join(root,out.output,'测试计划.md'),'utf8')
  const casesMd=readFileSync(join(root,out.output,'测试用例清单.md'),'utf8')
  const html=readFileSync(join(root,out.output,'评审.html'),'utf8')
  assert.doesNotMatch(planMd,/。。/)
  assert.match(planMd,/解除前置阻塞后建议按以下优先级分批推进/)
  assert.match(casesMd,/馆藏管理 - 书目查询页 → 结果表格/)
  assert.match(html,/馆藏管理 - 书目查询页 → 结果表格/)
})

test('OPT-S03：单任务支持目录多 .feature 文件与本机绑定数组聚合解析，保留来源文件名和场景名',()=>{
  const d=fixture()
  const taskTwoRules=read('templates/task.md').replace(
    '    expected: 未借出的在架图书应显示可借。',
    '    expected: 未借出的在架图书应显示可借。\n  - id: LIB-002\n    scope: holdings\n    basis: 第3行\n    expected: 无馆藏时提示未找到。'
  )
  save('projects/library/tasks/lookup.md',taskTwoRules)
  const featA='# language: zh-CN\n功能: 在架查询\n  @LIB-001\n  场景大纲: 在架状态\n    当 查<书>\n    那么 显可借\n    例子:\n      | 书 |\n      | A |\n'
  const featB='# language: zh-CN\n功能: 空结果处理\n  @LIB-002\n  场景大纲: 空结果提示\n    当 查<空书>\n    那么 显未找到\n    例子:\n      | 空书 |\n      | Z |\n'
  save('projects/library/requirements/lookup/01-basic.feature',featA)
  save('projects/library/requirements/lookup/02-empty.feature',featB)
  const s=entry().summary
  assert.deepEqual(s.feature_files,['01-basic.feature','02-empty.feature'])
  assert.equal(s.examples.length,2)
  assert.equal(s.examples[0].source,'01-basic.feature')
  assert.equal(s.examples[0].scenarioTitle,'在架状态')
  assert.equal(s.examples[1].source,'02-empty.feature')
  assert.equal(s.examples[1].scenarioTitle,'空结果提示')

  d.source_digest=s.source_digest
  d.task_digest=s.task_digest
  d.trace=[{rule:'LIB-001',lines:[3]},{rule:'LIB-002',lines:[3]}]
  d.cases=[
    {...structuredClone(d.cases[0]),id:'T-1',rule:'LIB-001',origin:'Feature',example:'LIB-001#1'},
    {...structuredClone(d.cases[0]),id:'T-2',rule:'LIB-002',title:'无结果检查',origin:'Feature',example:'LIB-002#1'}
  ]
  save(designFile,stringify(d))
  const out=report()
  const casesMd=readFileSync(join(root,out.output,'测试用例清单.md'),'utf8')
  assert.match(casesMd,/01-basic\.feature/)
  assert.match(casesMd,/02-empty\.feature/)
  assert.match(casesMd,/在架状态/)
  rmSync(join(root,'projects/library/requirements/lookup'),{recursive:true,force:true})

  // 同时验证 .sources.json 支持 feature 路径数组
  const f1=join(root,'inputs','multi-a.feature'), f2=join(root,'inputs','multi-b.feature'), prdFile=join(root,'inputs','multi.md')
  save('inputs/multi.md',prd)
  save('inputs/multi-a.feature',featA)
  save('inputs/multi-b.feature',featB)
  save('.local/projects/multifeat/lookup.sources.json',JSON.stringify({project:'multifeat',task_id:'lookup',prd:prdFile,feature:[f1,f2]}))
  const ms=intake('multifeat','lookup',root).summary
  assert.deepEqual(ms.feature_files,['multi-a.feature','multi-b.feature'])
  assert.equal(ms.examples.length,2)
})
