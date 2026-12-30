import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { delimiter, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

// 首次复制也能自检。这里只用 Node 内置模块，不依赖 Git 命令或上级目录。
const home=fileURLToPath(new URL('../',import.meta.url))
const entry=path=>lstatSync(path,{throwIfNoEntry:false})
const stamp=root=>join(root,'.git','verification-lab-master')
function folderId(root){
  const {dev,ino}=statSync(root,{bigint:true})
  if(!ino)throw Error('identity')
  return dev+':'+ino
}
// 维护者一次登记。目录改名不改变文件标识，整份复制到新目录则会改变。
// 不登记用户名、绝对路径或远端地址，不改 Git 配置、索引或历史。
export function markMaster(root=home){
  const git=entry(join(root,'.git'))
  if(!git?.isDirectory()||git.isSymbolicLink()||!entry(join(root,'.git','HEAD'))?.isFile())throw Error('identity')
  const id=folderId(root)
  if(!entry(stamp(root)))writeFileSync(stamp(root),id+'\n',{flag:'wx',mode:0o600})
  if(registeredId(root)!==id)throw Error('identity')
}
function registeredId(root){
  const file=stamp(root),s=entry(file)
  if(!s?.isFile()||s.nlink!==1||s.size>80)return null
  const id=readFileSync(file,'utf8').trim()
  return /^\d+:[1-9]\d*$/.test(id)?id:null
}
export function maintenance(root=home){
  const git=entry(join(root,'.git'))
  if(!git)return false
  // Git 工作树指针、链接、未登记仓库和损坏的标记均保持保护。
  if(!git.isDirectory()||git.isSymbolicLink())return true
  try{
    const original=registeredId(root)
    return !original||original===folderId(root)
  }catch{return true}
}
export function workOnly(root=home){
  if(maintenance(root))throw Error('请在已复制的业务目录内操作')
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
  if(r.mode==='maintenance')return {...r,stage:'maintenance',next:'此目录受母版保护。请整份复制已登记母版，再打开副本。无需打包、删除 .git 或在母版安装依赖。'}
  if(Number(r.node.split('.')[0])<22)return {...r,stage:'runtime_required',next:'请安装 Node.js 22 或更新版本。'}
  if(r.missing.length)return {...r,stage:'setup_required',next:r.npm?'在副本中运行 node scripts/lab.mjs start --json。':'请检查 npm 环境。'}
  const {inspectTasks}=await import('./handoff.mjs')
  return {...r,...inspectTasks(...args)}
}
// start 只准备工作副本，不启动浏览器。已有依赖目录不可直接交给 npm ci 清空。
export async function start(){
  const current=await status([])
  if(current.stage!=='setup_required'||!current.npm)return current
  if(entry(join(home,'node_modules')))return {...current,next:'已有依赖目录不完整或版本有误。请先核对目录，未覆盖现有文件。'}
  const args=['ci','--include=dev','--prefer-offline','--ignore-scripts','--no-audit','--no-fund','--fetch-retries=1']
  const opts={cwd:home,windowsHide:true,stdio:['ignore','ignore','inherit']}
  try{
    if(process.platform==='win32')execFileSync('cmd.exe',['/d','/c','npm.cmd',...args],opts)
    else execFileSync('npm',args,opts)
  }catch{
    return {...current,next:'未完成依赖安装，请检查 npm 缓存、网络及目录权限。可先离线梳理需求，不得声称已通过校验。'}
  }
  return status([])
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
