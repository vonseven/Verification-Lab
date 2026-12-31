import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { ROOT, requireInput, ensureDir, isId } from './config.mjs'
import { journal } from './activity.mjs'
import { reviewText } from './insights.mjs'
import { workOnly } from './status.mjs'
import { checkpoint } from './handoff.mjs'

const VALID_VERDICTS = new Set(['bug', 'diff_to_confirm', 'observation'])

function sanitizeDetail(detail) {
  if (!detail || typeof detail !== 'object') return undefined
  const out = {}
  for (const key of ['page', 'kind', 'basisRef', 'expectedPlain', 'actualPlain', 'reason', 'severity', 'signature', 'noScreenshotReason']) {
    if (typeof detail[key] === 'string' && detail[key].trim()) out[key] = detail[key].trim()
  }
  if (detail.verdict !== undefined) {
    requireInput(VALID_VERDICTS.has(detail.verdict), '差异定性 verdict 仅支持 bug、diff_to_confirm、observation')
    out.verdict = detail.verdict
  }
  if (detail.repro !== undefined) {
    if (typeof detail.repro === 'string' && detail.repro.trim()) {
      out.repro = { steps: [detail.repro.trim()] }
    } else if (detail.repro && typeof detail.repro === 'object') {
      const steps = Array.isArray(detail.repro.steps) ? detail.repro.steps.map(s => String(s).trim()).filter(Boolean) : []
      const pre = typeof detail.repro.preconditions === 'string' ? detail.repro.preconditions.trim() : ''
      if (pre || steps.length) out.repro = { ...(pre ? { preconditions: pre } : {}), steps }
    }
  }
  if (out.verdict === 'bug') {
    requireInput(out.reason && out.repro?.steps?.length > 0, '已确认 Bug 必须填写差异判定说明(reason)与复现步骤(repro.steps)')
  }
  return Object.keys(out).length ? out : undefined
}

export function batch(design,build,base=ROOT){
  workOnly(base)
  const parent=ensureDir(base,['runs'])
  requireInput(isId(design.project)&&isId(design.task_id),'无效项目或任务')
  const dir=mkdtempSync(join(parent,'trial-'+design.project+'-'+design.task_id+'-'))
  mkdirSync(join(dir,'evidence'))
  const events=journal(dir,design)
  const start=performance.now()
  const data={version:1,run:basename(dir),start:new Date().toISOString(),build,baseline:design.baseline,
    project:design.project,task:design.task_id,design_digest:design.design_digest,status:'running',context:{},
    cases:[],evidence:[],envBlocks:[],dataMutations:[]}
  writeFileSync(join(dir,'plan.json'),JSON.stringify(design,null,2))
  const save=()=>writeFileSync(join(dir,'observations.json'),JSON.stringify(data,null,2))
  const record=(id,ok,actual,metrics={},shots=[],detail=null)=>{
    requireInput(data.status==='running','批次已结束')
    const allowAll=data.context?.mode==='walkthrough'
    requireInput(design.cases.some(x=>x.id===id && (allowAll||x.readiness==='可排期')) && !data.cases.some(x=>x.id===id),'越界或重复用例')
    requireInput(typeof ok==='boolean' && actual && shots.every(x=>data.evidence.some(a=>a.path===x)),'证据不完整')
    const cleanDetail = sanitizeDetail(detail)
    const isUiBatch = data.context?.mode !== 'api' && data.context?.synthetic !== true &&
      (data.context?.mode === 'chaos' || (Array.isArray(design.targets) && design.targets.some(t => t === 'web' || t === 'h5')))
    if (!ok && cleanDetail?.verdict === 'bug' && isUiBatch) {
      requireInput(shots.length > 0 || !!cleanDetail.noScreenshotReason,
        'Web/H5 已确认 Bug 必须至少附 1 张 PNG 截图，如无法截图请填写 detail.noScreenshotReason 说明原因')
    }
    const row = {id,outcome:ok?'pass':'difference',actual,metrics,shots,at:new Date().toISOString(),
      ...(cleanDetail?{detail:cleanDetail}:{})}
    data.cases.push(row)
    events.log('result',{caseNo:events.number(id),ok,shots:shots.length})
    if (!ok && cleanDetail?.verdict === 'bug') {
      events.event('triage', { caseId: id, category: 'confirmed' })
    }
    save()
  }
  const addShot=(label,pngBytes)=>{
    requireInput(data.status==='running','批次已结束')
    requireInput(/^[A-Za-z0-9_-]{1,64}$/.test(label),'截图名称无效')
    const bytes=Buffer.isBuffer(pngBytes)?pngBytes:Buffer.from(pngBytes)
    requireInput(bytes.length>=8&&bytes.readUInt32BE()===0x89504e47,'仅允许写入有效 PNG 图片')
    const path='evidence/'+label+'.png'
    writeFileSync(join(dir,path),bytes,{flag:'wx'})
    data.evidence.push({path,sha256:createHash('sha256').update(bytes).digest('hex'),at:new Date().toISOString(),masked:true})
    events.log('capture',{index:data.evidence.length})
    save()
    return path
  }
  const recordBlocked=({category,reason,cases=[],impact=''})=>{
    requireInput(data.status==='running','批次已结束')
    requireInput(typeof category==='string'&&category.trim()&&typeof reason==='string'&&reason.trim(),'阻塞类别与原因必填')
    data.envBlocks.push({category:category.trim(),reason:reason.trim(),cases:Array.isArray(cases)?cases:[],impact:String(impact||'').trim(),at:new Date().toISOString()})
    save()
  }
  const recordMutation=({action,module='',summary,restored=false,cleanup=''})=>{
    requireInput(data.status==='running','批次已结束')
    requireInput(typeof action==='string'&&action.trim()&&typeof summary==='string'&&summary.trim(),'数据变动动作与脱敏摘要必填')
    data.dataMutations.push({action:action.trim(),module:String(module||'').trim(),summary:summary.trim(),restored:Boolean(restored),cleanup:String(cleanup||'').trim(),at:new Date().toISOString()})
    save()
  }
  async function capture(page,label,mask=null){
    requireInput(data.status==='running','批次已结束')
    requireInput(/^[A-Za-z0-9_-]{1,64}$/.test(label),'截图名称无效')
    const {data:png}=await page.cdp('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false})
    // 内部测试环境默认直接保存原始 PNG 截图以保证稳定；仅在调用方显式传入 mask 时按需执行遮挡。
    if (!mask) {
      return addShot(label,Buffer.from(png,'base64'))
    }
    const info=await page.evaluate(mask)
    if (!info?.width || !info?.height || !info.boxes?.length) {
      return addShot(label,Buffer.from(png,'base64'))
    }
    const redacted=await page.evaluate(async ({png,info})=>{
      const image=new Image()
      image.src='data:image/png;base64,'+png
      await image.decode()
      const c=document.createElement('canvas')
      c.width=image.naturalWidth;c.height=image.naturalHeight
      if(innerWidth!==info.width||innerHeight!==info.height) return null
      const ctx=c.getContext('2d')
      ctx.drawImage(image,0,0)
      ctx.scale(c.width/info.width,c.height/info.height)
      ctx.fillStyle='#384554'
      for(const [x,y,w,h] of info.boxes) ctx.fillRect(Math.floor(x)-2,Math.floor(y)-2,Math.ceil(w)+5,Math.ceil(h)+5)
      return c.toDataURL('image/png').split(',')[1]
    },{png,info})
    return addShot(label,Buffer.from(redacted || png,'base64'))
  }
  function finish(status,reason,{skipCheckpoint=false}={}){
    requireInput(data.status==='running'&&['complete','interrupted'].includes(status),'批次状态无效或已结束')
    const n=data.network
    if(n)events.log('network',{reads:n.reads.length,failed:n.failures??0,blocked:n.blocked.length,exceptions:n.exceptions??0})
    events.log('end',{status,...(reason?{reason}:{}),ms:Math.round(performance.now()-start)})
    data.status=status
    if(reason)data.endReason=reason
    data.end=new Date().toISOString()
    save()
    writeFileSync(join(dir,'review.md'),reviewText(events.rows),{flag:'wx'})
    if(design.stage==='S3'&&!skipCheckpoint)checkpoint(design.project,design.task_id,base)
  }
  save()
  return {data,save,record,addShot,recordBlocked,recordMutation,capture,finish,event:events.event,step:events.step,watch:events.watch}
}
