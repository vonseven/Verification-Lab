import { readdirSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { resolve, parse, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, ensureDir, inspect, requireInput, text } from '../src/config.mjs'
import { MAX_BYTES, parseEvents } from '../src/activity.mjs'
import { analyze, render, runSummary } from '../src/insights.mjs'
import { verifyEvidence } from '../src/results.mjs'

function workspace(path){
  requireInput(typeof path==='string'&&path.trim()&&!/^[\\/]{2}/.test(path)&&!path.slice(2).includes(':'),'仅可指定本地工作区目录')
  const full=resolve(path),drive=parse(full).root
  requireInput(full!==drive&&!/^[\\/]{2}/.test(full),'不能扫描磁盘根目录或网络路径')
  return inspect(drive,full.slice(drive.length).split(sep),false,true)
}

function checkTrialEvidence(base, runName) {
  const obsPath = inspect(base, ['runs', runName, 'observations.json'], true, false, 4 * 1024 * 1024)
  if (!obsPath) return null
  try {
    const obs = JSON.parse(text(obsPath))
    const ev = verifyEvidence(runName, obs, base)
    const diffCases = Array.isArray(obs.cases) ? obs.cases.filter(c => c.outcome === 'difference') : []
    const verifiedDiffWithEvidence = diffCases.filter(c => Array.isArray(c.shots) && c.shots.some(p => ev.validPaths.has(p))).length
    return { ok: ev.ok, missing: ev.missing, tampered: ev.tampered, verifiedDiffWithEvidence }
  } catch {
    return null
  }
}

// 不导入被分析项目的依赖或脚本，不遍历业务数据目录。仅查看两类已知日志位置。
function* logs(root,quality){
  const base=workspace(root)
  const runs=inspect(base,['runs'],true,true)
  if(!runs)return
  for(const entry of readdirSync(runs,{withFileTypes:true})){
    const monthly=entry.name==='activity'
    if(!monthly&&!/^trial-[a-z][a-z0-9_-]+-[a-zA-Z0-9_-]{6}$/.test(entry.name))continue
    if(entry.isSymbolicLink()||!entry.isDirectory()){quality.skipped++;continue}
    try{
      const dir=inspect(runs,[entry.name],false,true)
      const names=readdirSync(dir).filter(s=>monthly?/^\d{4}-(?:0[1-9]|1[0-2])\.jsonl(?:\.gz)?$/.test(s):/^events\.jsonl(?:\.gz)?$/.test(s))
      if(!monthly&&!names.length)quality.missing++
      const verifiedEvidence = monthly ? null : checkTrialEvidence(base, entry.name)
      if (verifiedEvidence && !verifiedEvidence.ok) quality.missingEvidence++
      for(const name of names){
        try{
          const file=inspect(dir,[name],false,false,MAX_BYTES+65536)
          const bytes=readFileSync(file)
          const content=name.endsWith('.gz')?gunzipSync(bytes,{maxOutputLength:MAX_BYTES}):bytes
          const parsed=parseEvents(content.toString('utf8'),monthly)
          if(parsed.damaged)quality.damaged++
          if(parsed.rows.length)yield {...parsed,monthly,file,content,verifiedEvidence}
        }catch{quality.skipped++}
      }
    }catch{quality.skipped++}
  }
}
const diagnostics=()=>({damaged:0,missing:0,skipped:0,duplicates:0,missingEvidence:0})
export function collect(roots=[ROOT]){
  const quality=diagnostics(), trials=new Map(), history=new Map()
  for(const root of roots){
    for(const {monthly,rows,damaged,verifiedEvidence} of logs(root,quality)){
      if(monthly){
        for(const row of rows)if(history.has(row.id))quality.duplicates++
        else history.set(row.id,row)
      }else{
        const record=runSummary(rows,damaged,verifiedEvidence),prior=trials.get(record.id)
        if(prior){
          quality.duplicates++
          if(prior.ms!==null||record.ms===null)continue
        }
        trials.set(record.id,record)
      }
    }
  }
  return analyze({runs:[...trials.values()],history:[...history.values()],quality})
}

export function publishInsights(report,base=ROOT){
  const dir=ensureDir(base,['insights'])
  const files=Object.entries(render(report))
  for(const [name] of files)inspect(dir,[name],true,false,64*1024*1024)
  for(const [name,content] of files)writeFileSync(join(dir,name),content,{mode:0o600})
}

// 仅显式请求时压缩当前副本中已结束的旧日志。保留同位置可读的 .gz，不碰截图或报告。
export function archiveBefore(date,base=ROOT){
  const limit=new Date(date+'T00:00:00.000Z')
  requireInput(/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(+limit)&&limit.toISOString().startsWith(date)&&
    limit<=new Date(),'日期必须为今天或更早的 YYYY-MM-DD')
  const quality=diagnostics()
  let compressed=0
  for(const {monthly,rows,damaged,file,content} of logs(base,quality)){
    if(damaged||file.endsWith('.gz')||!monthly&&rows.at(-1).type!=='end')continue
    if(monthly&&file.endsWith(new Date().toISOString().slice(0,7)+'.jsonl'))continue
    if(rows.some(r=>Date.parse(r.at)>=+limit))continue
    const dest=file+'.gz'
    writeFileSync(dest,gzipSync(content),{flag:'wx',mode:0o600})
    requireInput(gunzipSync(readFileSync(dest),{maxOutputLength:MAX_BYTES}).equals(content)&&
      statSync(file).nlink===1&&readFileSync(file).equals(content),'归档核对失败，保留原件')
    unlinkSync(file)
    compressed++
  }
  return {compressed,quality}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const args=process.argv.slice(2)
  try{
    if(args[0]==='--archive-before'&&args.length===2){
      console.log('已压缩本机旧日志',archiveBefore(args[1]))
    }else{
      requireInput(!args.some(a=>a.startsWith('-')),'不支持的命令选项')
      const r=collect(args.length?args:[ROOT])
      publishInsights(r)
      console.log('分析完成，项目',r.groups.length,'批次',r.totals.runs,'建议',r.recommendations.length,
        '\ninsights/项目运行分析.md\ninsights/母版优化建议.md\ninsights/summary.json',r.quality)
    }
  }catch{
    console.error('未完成。请核对本地工作区路径、日志完整性、输出权限或归档日期。')
    process.exitCode=1
  }
}
