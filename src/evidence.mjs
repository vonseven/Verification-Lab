import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { ROOT, requireInput, ensureDir, isId } from './config.mjs'

export function batch(design,build,base=ROOT){
  const parent=ensureDir(base,['runs'])
  requireInput(isId(design.project)&&isId(design.task_id),'无效项目或任务')
  const dir=mkdtempSync(join(parent,'trial-'+design.project+'-'+design.task_id+'-'))
  mkdirSync(join(dir,'evidence'))
  const data={version:1,run:basename(dir),start:new Date().toISOString(),build,baseline:design.baseline,
    project:design.project,task:design.task_id,design_digest:design.design_digest,status:'running',context:{},cases:[],evidence:[]}
  writeFileSync(join(dir,'plan.json'),JSON.stringify(design,null,2))
  const save=()=>writeFileSync(join(dir,'observations.json'),JSON.stringify(data,null,2))
  const record=(id,ok,actual,metrics={},shots=[])=>{
    requireInput(design.cases.some(x=>x.id===id && x.readiness==='可排期') && !data.cases.some(x=>x.id===id),'越界或重复用例')
    requireInput(typeof ok==='boolean' && actual && shots.every(x=>data.evidence.some(a=>a.path===x)),'证据不完整')
    data.cases.push({id,outcome:ok?'pass':'difference',actual,metrics,shots,at:new Date().toISOString()})
    save()
  }
  async function capture(page,label,mask){
    requireInput(/^[A-Za-z0-9-]{1,64}$/.test(label),'截图名称无效')
    const info=await page.evaluate(mask)
    requireInput(info?.width>0 && info?.height>0 && info.boxes?.length>0,'缺少必要遮挡区')
    const {data:png}=await page.cdp('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false})
    // 只在内存做遮挡，原始像素不落盘，保留脱敏原证与校验摘要。画布不插入页面。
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
    requireInput(redacted,'截图时窗口尺寸变化')
    const path='evidence/'+label+'.png', bytes=Buffer.from(redacted,'base64')
    writeFileSync(join(dir,path),bytes,{flag:'wx'})
    data.evidence.push({path,sha256:createHash('sha256').update(bytes).digest('hex'),at:new Date().toISOString(),masked:true})
    save()
    return path
  }
  save()
  return {data,save,record,capture,finish(status){data.status=status;data.end=new Date().toISOString();save()}}
}
