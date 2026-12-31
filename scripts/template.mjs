import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, constants } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { ROOT, ensureDir, inspect, requireInput } from '../src/config.mjs'

// 仅发行受维护的通用文件。此处不枚举工作区，也不复制真实项目、历史目录和私有设置。
export const shipped=[
  'START_HERE.md','src/status.mjs','src/handoff.mjs','tests/handoff.test.mjs',
  'README.md','AGENTS.md','S3测试规划.md','项目接入.md','.gitignore','setup.cmd',
  '运行复盘.md','src/activity.mjs','src/insights.mjs','scripts/insights.mjs','tests/activity.test.mjs',
  'src/admission.mjs','src/api-runner.mjs','src/chaos.mjs','src/config.mjs','src/ego-read.mjs','src/evidence.mjs','src/plan-assist.mjs','src/planning.mjs',
  'src/policy.mjs','src/probes.mjs','src/results.mjs','src/review.mjs','src/start.mjs','src/walkthrough.mjs','src/workspace-files.mjs',
  'schemas/environment.schema.json','schemas/plan.schema.json','schemas/project.schema.json','schemas/task.schema.json',
  'templates/project.yaml','templates/task.md','templates/test.example.yaml',
  'templates/web/project.yaml','templates/web/requirement.md','templates/web/task.md',
  'templates/web/plan.yaml','templates/web/test.example.yaml',
  'scripts/lab.mjs','scripts/report.mjs','scripts/template.mjs',
  'tests/s1.test.mjs','tests/s3.test.mjs','tests/read-trial.test.mjs','tests/template.test.mjs',
  'tests/workspace-files.test.mjs','tests/v15-capabilities.test.mjs','tests/v16-chaos.test.mjs','tests/v17-plan-assist.test.mjs','tests/v18-hardening.test.mjs','tests/workspace.mjs','tests/junction.mjs'
]
export function manifest(root=ROOT){
  const lock=JSON.parse(readFileSync(inspect(root,['package-lock.json']),'utf8'))
  const packages=lock.packages,devDependencies={}
  const clean={name:'verification-lab',version:'1.8.0',private:true,type:'module',
    scripts:{start:'node scripts/lab.mjs start',lab:'node scripts/lab.mjs',report:'node scripts/report.mjs',template:'node scripts/template.mjs',
      insights:'node scripts/insights.mjs',test:'node --test "tests/*.test.mjs"',check:'npm run test','check:junction':'node --test tests/junction.mjs'},
    devDependencies}
  const pinned={'':{name:clean.name,version:clean.version,devDependencies}}
  // 锁定的这组运行依赖为扁平目录，排除独立演示项目的浏览器和工具链。
  function include(name){
    const key='node_modules/'+name
    if(Object.hasOwn(pinned,key))return
    const dep=packages[key]
    requireInput(dep?.resolved?.startsWith('https://registry.npmjs.org/')&&dep.integrity&&
      !dep.link&&!dep.hasInstallScript&&!dep.optionalDependencies&&!dep.peerDependencies,'依赖树变化，请先复核发行依赖')
    pinned[key]=dep
    for(const child of Object.keys(dep.dependencies||{})) include(child)
  }
  for(const name of ['@cucumber/gherkin','ajv','yaml']){
    include(name)
    devDependencies[name]=pinned['node_modules/'+name].version
  }
  return {pkg:clean,lock:{name:clean.name,version:clean.version,lockfileVersion:3,requires:true,packages:pinned}}
}

export function stage(root=ROOT){
  const {pkg,lock}=manifest(root)
  const dir=mkdtempSync(join(ensureDir(root,['dist']),'v1-'))
  const target=join(dir,'Verification-Lab')
  mkdirSync(target)
  for(const name of shipped){
    const src=inspect(root,name.split('/'))
    const dest=join(target,name)
    mkdirSync(dirname(dest),{recursive:true})
    copyFileSync(src,dest,constants.COPYFILE_EXCL)
  }
  for(const [name,value] of [['package.json',pkg],['package-lock.json',lock]]){
    writeFileSync(join(target,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'})
  }
  return {dir,target}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const {dir,target}=stage()
  if(process.platform==='win32'){
    // 只从新建的白名单目录打包，显式使用 UTF-8 和 ZIP 标准路径分隔符。
    const compress=String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$base=(Get-Location).Path
$zip=[IO.Compression.ZipFile]::Open((Join-Path $base 'Verification-Lab-1.8.0.zip'),'Create')
try{
  Get-ChildItem -LiteralPath (Join-Path $base 'Verification-Lab') -Recurse -Force -File | ForEach-Object {
    $entry=$_.FullName.Substring($base.Length+1).Replace('\','/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$_.FullName,$entry)
  }
}finally{$zip.Dispose()}
`
    execFileSync('powershell.exe',['-NoLogo','-NonInteractive','-NoProfile','-Command',compress],{cwd:dir,windowsHide:true})
    console.log(relative(ROOT,join(dir,'Verification-Lab-1.8.0.zip')))
  }
  console.log(relative(ROOT,target))
}
