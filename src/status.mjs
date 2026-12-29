import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { delimiter, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

// 首次解压时也应能自检。这里不能静态引入第三方包或运行被测项目的命令。
const home=fileURLToPath(new URL('../',import.meta.url))
export function maintenance(root=home){
  return !!lstatSync(join(root,'.git'),{throwIfNoEntry:false})
}
export function workOnly(root=home){
  if(maintenance(root))throw Error('请在不带 .git 的业务副本内操作')
}
function available(name){
  const suffixes=process.platform==='win32'?['.exe','.cmd','.bat']:['']
  return (process.env.PATH??'').split(delimiter).some(dir=>isAbsolute(dir)&&!dir.startsWith('\\\\')&&
    suffixes.some(ext=>existsSync(join(dir,name+ext))))
}
export function runtime(root=home){
  const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
  const missing=Object.entries(pkg.devDependencies).filter(([name,version])=>{
    try{return JSON.parse(readFileSync(join(root,'node_modules',name,'package.json'),'utf8')).version!==version}
    catch{return true}
  }).map(([name])=>name)
  return {version:pkg.version,mode:maintenance(root)?'maintenance':'workspace',node:process.versions.node,
    npm:available('npm'),missing,ego_cli:available('ego-browser')?'detected':'not_detected',
    browser:'unverified',authorization:'required',execution_enabled:false}
}
export async function status(args){
  const r=runtime()
  if(args.length!==0&&args.length!==2)throw Error('usage')
  if(r.mode==='maintenance')return {...r,stage:'maintenance',next:'当前是 Git 维护目录。业务测试请打开不含 .git 的工作副本。'+
    (r.missing.length?'母版打包前需先安装锁定依赖。':'')}
  if(Number(r.node.split('.')[0])<22)return {...r,stage:'runtime_required',next:'请安装 Node.js 22 或更新版本。'}
  if(r.missing.length)return {...r,stage:'setup_required',next:r.npm?'按 START_HERE.md 安装锁定依赖并自检。':'请检查 npm 环境。'}
  const {inspectTasks}=await import('./handoff.mjs')
  return {...r,...inspectTasks(...args)}
}
export function describe(r){
  return ['Verification Lab '+r.version+' · '+(r.mode==='maintenance'?'母版维护':'业务副本'),
    'Node '+r.node+' · npm '+(r.npm?'已发现':'未发现')+' · 依赖 '+(r.missing.length?'缺失或不匹配 '+r.missing.join(', '):'直接版本已匹配'),
    'Ego CLI '+(r.ego_cli==='detected'?'已发现':'未发现')+'，浏览器与身份未核实。无本次执行授权。',
    r.project?r.project+' / '+r.task_id:r.tasks?.map(x=>x.project+'/'+x.task_id).join('、'),
    '当前阶段 '+r.stage,r.plan&&'计划 '+r.plan.cases+' 条，已执行过的当前设计批次 '+r.trials,
    r.review&&'评审包 '+r.review,r.run&&'最近批次 '+r.run,r.report&&'报告 '+r.report,
    r.warning,'下一步 '+r.next].filter(Boolean).join('\n')
}
