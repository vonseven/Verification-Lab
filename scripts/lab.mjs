import { status, describe, maintenance } from '../src/status.mjs'

const help = [
  'Verification Lab · 离线准入与 S3 规划',
  'node scripts/lab.mjs status [项目标识 任务标识] [--json]',
  'node scripts/lab.mjs handoff <项目标识> <任务标识> <reviewed|login|adapter|paused|resume> <计划摘要> [--json]',
  'npm run lab -- list',
  'npm run lab -- example',
  'npm run lab -- init <项目标识> <任务标识>',
  'npm run lab -- check <项目标识> <任务标识> [--json]',
  'npm run lab -- preflight <项目标识> <任务标识> [--json]',
  'npm run lab -- intake <项目标识> <任务标识> [--json]',
  'npm run lab -- plan <项目标识> <任务标识> [--json]',
  'npm run lab -- note <项目标识> <任务标识> <manual|adjust|retry|recovered> <原因代码>',
  'npm run insights -- [工作区目录...]',
  'intake 索引需求与可选 Feature。plan 核对已整理设计并生成评审包。命令均不登录或执行测试。'
].join('\n')

const messages = {
  validated: '项目及任务校验通过，未读取本机环境。',
  awaiting_environment: '任务校验通过。尚未绑定测试环境，等待 S2。',
  binding_checked: '本机绑定静态校验通过，尚未验证环境、登录或权限。'
}

const args = process.argv.slice(2)
const json = args.at(-1) === '--json'
if (json) args.pop()
const [command, project, task] = args
async function main(){
  if (!args.length || (command === 'help' && args.length === 1)) {
    return console.log(help)
  }
  if(command==='status'){
    const result=await status(args.slice(1))
    return console.log(json?JSON.stringify(result):describe(result))
  }
  if(maintenance()&&!['example','list'].includes(command))throw Error('maintenance')
  const { InputError, listProjects, requireInput, isId }=await import('../src/config.mjs')
  const { activity }=await import('../src/activity.mjs')
  const { prepare }=await import('../src/admission.mjs')
  const { checkpoint }=await import('../src/handoff.mjs')
  const start=performance.now()
  try {
    if(command==='handoff'&&args.length===5){
      const result=checkpoint(project,task,undefined,args[3],args[4])
      console.log(json?JSON.stringify(result):'已保存进度。'+result.next+' 未授权执行。')
    } else if (command === 'list' && args.length === 1) {
      const projects = listProjects()
      console.log(json ? JSON.stringify({ projects }) : projects.join('\n')||'暂无已配置项目。用 init 建立需求入口，或用 example 查看离线示例。')
    } else if(command==='note' && args.length===5){
      activity(project,task,{type:'note',operation:args[3],reason:args[4]})
      console.log(json?JSON.stringify({status:'recorded',execution_enabled:false}):'已记录本机事件，未执行测试。')
    } else if (command === 'init' && args.length === 3) {
      const {init}=await import('../src/start.mjs')
      const s=init(project,task)
      console.log(json ? JSON.stringify(s) : '需求入口已创建 '+s.path+'。请填写脱敏需求正文，再由 AI 整理验收任务。')
    } else if (command === 'example' && args.length === 1) {
      const {example}=await import('../src/start.mjs')
      const s=example()
      console.log(json ? JSON.stringify(s) : '离线示例 '+s.rules+' 条规则，'+s.cases+' 条用例，未连接业务系统。\n'+s.output+'/评审.html')
    } else if (command === 'intake' && args.length === 3) {
      const { intake } = await import('../src/planning.mjs')
      const { summary: s } = intake(project, task)
      console.log(json ? JSON.stringify(s) : [
        s.project+' / '+s.task_id+' / '+s.mode+' / '+s.examples.length+' 个 Feature 实例',
        'source_digest '+s.source_digest, 'task_digest '+(s.task_digest ?? '尚未整理验收任务'),
        '下一步由 AI 按 S3测试规划.md 整理规则与设计，未经评审不执行。'
      ].join('\n'))
    } else if (command === 'plan' && args.length === 3) {
      const { publish } = await import('../src/review.mjs')
      const s = publish(project, task)
      console.log(json ? JSON.stringify(s) : [
        'S3 待评审，未执行。'+s.rules+' 条规则，'+s.examples+' 个 Feature 实例，'+s.cases+' 条用例。',
        Object.entries(s.counts.readiness).map(([k,n])=>k+' '+n).join(' / '),s.output+'/评审.html'
      ].join('\n'))
    } else {
      requireInput(['check', 'preflight'].includes(command) && args.length === 3,
        '命令或参数有误。请运行 npm run lab -- help')
      const { summary: s } = prepare(project, task, { preflight: command === 'preflight' })
      console.log(json ? JSON.stringify(s) : [
        messages[s.status],
        [s.project, s.task, s.baseline, s.targets.join(', '), s.scope.join(', ')].join(' / '),
        '仅只读，' + s.rules + ' 条验收规则，' + s.candidate_reads + ' 项候选查询。当前命令不执行测试。'
      ].join('\n'))
      if (s.status === 'awaiting_environment') process.exitCode = 2
    }
  } catch (error) {
    const message = error instanceof InputError ? error.message : '无法读取配置，请检查文件格式、路径及本机权限'
    if (json) console.log(JSON.stringify({ status: 'rejected', error: message, execution_enabled: false }))
    else console.error('未通过检查。' + message)
    process.exitCode = 1
  } finally {
    if(args.length===3 && ['init','intake','check','preflight','plan'].includes(command) && isId(project)&&isId(task)){
      try{
        activity(project,task,{type:'phase',operation:command,ms:Math.round(performance.now()-start),
          outcome:process.exitCode===2?'blocked':process.exitCode?'rejected':'ok'})
        if(process.exitCode!==1)checkpoint(project,task)
      }catch{console.error('本次进度记录未写入，请检查本机运行目录。');process.exitCode=1}
    }
  }
}
await main().catch(e=>{
  const error=e.message==='maintenance'?'母版维护目录禁止业务操作。请使用不含 .git 的工作副本。':
    e.code==='ERR_MODULE_NOT_FOUND'?'请运行 status 并检查依赖安装。':'请核对命令、项目和任务标识及工作区文件。'
  if(json)console.log(JSON.stringify({status:'rejected',execution_enabled:false,error}))
  else console.error(error)
  process.exitCode=1
})
