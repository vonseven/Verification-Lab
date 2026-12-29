import { mkdtempSync, writeFileSync } from 'node:fs'
import { join,relative } from 'node:path'
import { ROOT, inspect, ensureDir, isId, text, requireInput } from './config.mjs'
import { publish } from './review.mjs'
import { workOnly } from './status.mjs'

// 仅建新资料入口。不能用省略的业务预期、账号或地址占位并跳过准入。
export function init(project, task, base=ROOT){
  workOnly(base)
  requireInput(isId(project)&&isId(task),'项目或任务标识无效')
  for(const parts of [
    ['projects',project,'requirements',task+'.md'],['projects',project,'requirements',task+'.feature'],
    ['projects',project,'tasks',task+'.md'],['projects',project,'plans',task+'.yaml'],
    ['.local','projects',project,task+'.sources.json']
  ])requireInput(!inspect(base,parts,true),'任务或资料已存在，请复用原任务或另选任务标识')
  const folder=ensureDir(base,['projects',project,'requirements'])
  const path=join(folder,task+'.md')
  writeFileSync(path,'# '+project+' / '+task+'\n\n',{flag:'wx'})
  return {project,task_id:task,status:'awaiting_requirements',path:relative(base,path).split('\\').join('/'),execution_enabled:false}
}

// 示例独立生成于 runs，永不加载用户项目、本机绑定或浏览器。
export function example(base=ROOT){
  const dir=mkdtempSync(join(ensureDir(base,['runs']),'example-'))
  const sample=ensureDir(dir,['projects','library'])
  for(const [from,to] of Object.entries({
    'project.yaml':'project.yaml','requirement.md':'requirements/lookup.md','task.md':'tasks/lookup.md','plan.yaml':'plans/lookup.yaml'
  })){
    const parts=to.split('/'), name=parts.pop()
    writeFileSync(join(ensureDir(sample,parts),name),text(inspect(ROOT,['templates','web',from])),{flag:'wx'})
  }
  const result=publish('library','lookup',dir)
  return {...result,example:true,output:relative(base,join(dir,result.output)).split('\\').join('/')}
}
