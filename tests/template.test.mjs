import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync,readdirSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {root,save,rejects} from './workspace.mjs'
import {listProjects,ROOT} from '../src/config.mjs'
import {intake} from '../src/planning.mjs'
import {init,example} from '../src/start.mjs'
import {batch} from '../src/evidence.mjs'
import {loadTrial,compare} from '../src/results.mjs'
import {manifest,shipped} from '../scripts/template.mjs'

test('空目录、单文档、多任务及其他项目隔离',()=>{
  assert.deepEqual(listProjects(root),[])
  const entry=init('alpha','lookup',root)
  assert.equal(entry.status,'awaiting_requirements')
  rejects(()=>intake('alpha','lookup',root),/正文/)
  save(entry.path,'# 查询\n只有一条匹配时仅返回该行。')
  rejects(()=>init('alpha','lookup',root),/存在/)
  rejects(()=>init('../alpha','lookup',root),/标识/)
  const original=intake('alpha','lookup',root).summary
  assert.equal(original.mode,'document')
  init('alpha','second',root)
  init('beta','lookup',root)
  assert.deepEqual(intake('alpha','lookup',root).summary,original)
})
test('指定的原件移除时不回退、不输出绝对路径，不影响其他项目',()=>{
  save('.local/projects/absent/lookup.sources.json',JSON.stringify({project:'absent',task_id:'lookup',prd:join(root,'PRIVATE_CANARY.md')}))
  save('projects/absent/requirements/lookup.md','替代内容')
  rejects(()=>intake('absent','lookup',root),/移走或缺失/)
  rejects(()=>init('absent','lookup',root),/存在/)
  save('projects/available/requirements/lookup.md','正常内容')
  assert.equal(intake('available','lookup',root).summary.mode,'document')
})
test('合成示例不读取用户同名绑定，不登记活动项目',()=>{
  save('.local/projects/library/lookup.sources.json','PRIVATE_CANARY')
  const before=listProjects(root)
  const a=example(root), b=example(root)
  assert.deepEqual(listProjects(root),before)
  assert.notEqual(a.output,b.output)
  assert.equal(a.executed,0)
  assert.equal(a.rules,4)
  assert.equal(a.cases,5)
  assert.equal(a.examples,0)
  for(const f of ['plan.json','评审.html','测试计划.md','测试用例清单.md'])assert.ok(existsSync(join(root,a.output,f)))
})
test('结果目录可从空目录创建，两个合成批次离线读取与复核',()=>{
  const base=join(root,'empty')
  mkdirSync(base)
  const design={project:'sandbox',task_id:'query',baseline:'b1',design_digest:'offline',trace:[],
    cases:[{id:'Q-1',readiness:'可排期'}]}
  const run=()=>{
    const a=batch(design,'build',base)
    a.data.network={probe:true,blocked:[],reads:[{http:204,ok:true}]}
    a.record('Q-1',true,'合成观测')
    a.finish('complete')
    return loadTrial(a.data.run,base)
  }
  assert.equal(compare(run(),run()).stable,1)
  assert.equal(readdirSync(join(base,'runs')).length,2)
})
test('发行清单不依赖已接入项目、历史、私有目录或浏览器安装',()=>{
  assert.deepEqual(Object.keys(manifest().pkg.devDependencies),['@cucumber/gherkin','ajv','yaml'])
  assert.equal(new Set(shipped).size,shipped.length)
  for(const f of shipped){
    assert.doesNotMatch(f,/^(projects|runs|reports|example[s]?|dist|node_modules|\.local|\.git)\//)
    assert.ok(existsSync(join(ROOT,f)),f)
  }
  for(const f of shipped.filter(x=>x.endsWith('.md'))){
    for(const [,link] of readFileSync(join(ROOT,f),'utf8').matchAll(/\]\(([^)]+)\)/g)){
      assert.ok(shipped.includes(link),f+' → '+link)
    }
  }
})
