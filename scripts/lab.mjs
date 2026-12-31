import { readFileSync } from 'node:fs'
import { status, describe, maintenance, markMaster, start as startWorkspace } from '../src/status.mjs'

const help = [
  'Verification Lab · 离线准入、S3 规划、受控交互走查与长周期报告管理',
  'node scripts/lab.mjs start [--json]  在副本内准备依赖并识别任务',
  'node scripts/lab.mjs mark-master  仅维护者首次登记母版',
  'node scripts/lab.mjs status [项目标识 任务标识] [--json]',
  'node scripts/lab.mjs handoff <项目标识> <任务标识> <reviewed|login|adapter|paused|resume> <计划摘要> [--json]',
  'npm run lab -- list',
  'npm run lab -- example',
  'npm run lab -- init <项目标识> <任务标识>',
  'npm run lab -- ingest <项目标识> <任务标识> <源文件路径> [--note <变更说明>] [--json]',
  'npm run lab -- check <项目标识> <任务标识> [--json]',
  'npm run lab -- preflight <项目标识> <任务标识> [--json]',
  'npm run lab -- intake <项目标识> <任务标识> [--json]',
  'npm run lab -- inspect-req <项目标识> <任务标识> [--json]',
  'npm run lab -- scaffold-plan <项目标识> <任务标识> [--merge] [--dry-run] [--json]',
  'npm run lab -- lint-plan <项目标识> <任务标识> [--json]',
  'npm run lab -- impact <项目标识> <任务标识> [--from <旧需求路径>] [--rebase-lines] [--accept-shift] [--json]',
  'npm run lab -- pairwise <参数规格JSON/YAML路径> [--format markdown|gherkin|yaml|json] [--json]',
  'npm run lab -- plan <项目标识> <任务标识> [--json]',
  'npm run lab -- note <项目标识> <任务标识> <manual|adjust|retry|recovered> <原因代码>',
  'npm run lab -- walkthrough-start <项目标识> <任务标识> <构建标识> [--json]',
  'npm run lab -- walkthrough-record <批次号> <记录JSON文件路径> [--json]',
  'npm run lab -- walkthrough-finish <批次号> <complete|interrupted> [--json]',
  'npm run lab -- api-run <项目标识> <任务标识> <接口规格JSON> [--build <构建号>] [--json]',
  'npm run lab -- boundaries [text|number|date|pagination] [--ui] [--json]',
  'npm run lab -- chaos-personas [--json]',
  'npm run lab -- chaos-check <项目标识> <任务标识> [--json]',
  'npm run lab -- project-report <项目标识> [--json]',
  'npm run lab -- index [--json]',
  'npm run lab -- diff-reports <旧报告目录> <新报告目录> [--out <相对输出路径>] [--json]',
  'npm run lab -- logs [--errors] [--limit <数量>] [--json]',
  'npm run lab -- feedback <项目标识> <任务标识> <建议主题> [--json]',
  'npm run report -- <首轮批次> <复跑批次>  或  npm run report -- --single <走查批次>',
  'npm run insights -- [工作区目录...]',
  'intake 索引需求与可选多份 Feature。plan 核对已整理设计并生成评审包。命令均不登录或自动执行业务测试。'
].join('\n')

const messages = {
  validated: '项目及任务校验通过，未读取本机环境。',
  awaiting_environment: '任务校验通过。尚未绑定测试环境，等待 S2。',
  binding_checked: '本机绑定静态校验通过，尚未验证环境、登录或权限。'
}

function parseFlags(argv) {
  const pos = [], flags = {}
  const valueFlags = new Set(['--note', '--out', '--limit', '--build', '--format', '--from'])
  const boolFlags = new Set(['--json', '--errors', '--ui', '--merge', '--dry-run', '--rebase-lines', '--accept-shift'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (boolFlags.has(a)) flags[a.slice(2)] = true
    else if (valueFlags.has(a) && i + 1 < argv.length) {
      flags[a.slice(2)] = argv[++i]
    } else if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=')
      const k = a.slice(0, idx)
      if (valueFlags.has(k)) flags[k.slice(2)] = a.slice(idx + 1)
      else pos.push(a)
    } else {
      pos.push(a)
    }
  }
  return { pos, flags }
}

const { pos: args, flags } = parseFlags(process.argv.slice(2))
const json = !!flags.json
const [command, project, task] = args

const loggedOps = new Set([
  'init', 'intake', 'inspect-req', 'scaffold-plan', 'lint-plan', 'impact', 'check', 'preflight', 'plan', 'handoff',
  'walkthrough-start', 'walkthrough-record', 'walkthrough-finish',
  'api-run', 'chaos-check', 'project-report', 'ingest', 'index', 'diff-reports', 'feedback', 'logs'
])
const toPhaseOp = cmd => cmd.replace(/-/g, '_')

async function main(){
  if (!args.length || (command === 'help' && args.length === 1)) {
    return console.log(help)
  }
  if(command==='status'){
    const result=await status(args.slice(1))
    return console.log(json?JSON.stringify(result):describe(result))
  }
  if(command==='start'&&args.length===1){
    const result=await startWorkspace()
    if(['setup_required','runtime_required'].includes(result.stage))process.exitCode=2
    return console.log(json?JSON.stringify(result):describe(result))
  }
  if(command==='mark-master'&&args.length===1){
    markMaster()
    return console.log(json?JSON.stringify(await status([])):'本机母版已登记，可直接复制整个文件夹。')
  }
  if(maintenance()&&!['example','list','logs','boundaries','chaos-personas','pairwise'].includes(command))throw Error('maintenance')
  const { InputError, listProjects, listPendingProjects, requireInput, isId }=await import('../src/config.mjs')
  const { activity, classifyError, logFrameworkError, readLogs, phases, errorKinds }=await import('../src/activity.mjs')
  const { prepare }=await import('../src/admission.mjs')
  const { checkpoint }=await import('../src/handoff.mjs')
  const start=performance.now()
  let caughtError=null
  try {
    if(command==='handoff'&&args.length===5){
      const result=checkpoint(project,task,undefined,args[3],args[4])
      console.log(json?JSON.stringify(result):'已保存进度。'+result.next+' 未授权执行。')
    } else if (command === 'list' && args.length === 1) {
      const projects = listProjects()
      const pending_setup = listPendingProjects()
      if (json) console.log(JSON.stringify({ projects, ...(pending_setup.length ? { pending_setup } : {}) }))
      else {
        const lines = projects.length ? [...projects] : ['暂无已完成 project.yaml 配置的项目。']
        if (pending_setup.length) lines.push('待补齐 project.yaml 的新建入口：' + pending_setup.join('、'))
        if (!projects.length && !pending_setup.length) lines[0] = '暂无已配置项目。用 init 建立需求入口，或用 example 查看离线示例。'
        console.log(lines.join('\n'))
      }
    } else if(command==='note' && args.length===5){
      activity(project,task,{type:'note',operation:args[3],reason:args[4]})
      console.log(json?JSON.stringify({status:'recorded',execution_enabled:false}):'已记录本机事件，未执行测试。')
    } else if (command === 'init' && args.length === 3) {
      const {init}=await import('../src/start.mjs')
      const s=init(project,task)
      console.log(json ? JSON.stringify(s) : '需求入口已创建 '+s.path+'。请填写需求正文并补建 project.yaml（补齐前在 list 中归入待补配置入口）。')
    } else if (command === 'ingest' && args.length === 4) {
      const { ingestSource } = await import('../src/workspace-files.mjs')
      const s = ingestSource(project, task, args[3], { note: flags.note || '' })
      console.log(json ? JSON.stringify(s) : [
        '资料入库完成（' + s.status + '）：' + s.target,
        s.backup ? '旧版已自动留档：' + s.backup : '首次录入，无需旧版备份。',
        s.changelog ? '变更台账：' + s.changelog : '',
        s.source_digest ? '最新 source_digest：' + s.source_digest : '',
        s.intake_warning ? '提示（原件已入库但当前校验未通过）：' + s.intake_warning : ''
      ].filter(Boolean).join('\n'))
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
    } else if (command === 'inspect-req' && args.length === 3) {
      const { inspectReq } = await import('../src/plan-assist.mjs')
      const s = inspectReq(project, task)
      if (json) console.log(JSON.stringify(s))
      else {
        const out = [
          `# 需求拆解辅助视图 · ${s.project} / ${s.task_id}（${s.mode}，共 ${s.totalLines} 行 / 有效 ${s.nonEmptyLines} 行）`,
          '', '## 章节结构',
          ...s.sections.map(sec => `- ${'#'.repeat(Math.max(1, sec.level))} ${sec.title}（L${sec.startLine}-L${sec.endLine}，${sec.nonEmptyLines} 行正文）`),
          '', `## 歧义与待定词嗅探（${s.ambiguities.length} 处）`,
          ...(s.ambiguities.length
            ? s.ambiguities.map(a => `- L${a.line} [${a.kind === 'tbd' ? '待定' : '模糊'}]（${a.terms.join('、')}）：${a.excerpt}`)
            : ['- 未检测到明显待定或模糊词。']),
          '', '## 边界与风险线索',
          ...Object.values(s.boundaryHints).map(g => `- ${g.label}：命中 ${g.totalHits} 行` + (g.items.length ? `（示例行号：${g.items.slice(0, 6).map(x => 'L' + x.line).join('、')}）` : '')),
          s.recommendedPacks.length ? `推荐参考边界字典：node scripts/lab.mjs boundaries --ui（重点：${s.recommendedPacks.join('、')}）` : ''
        ].filter(x => x !== '')
        if (s.featureOverview.length) {
          out.push('', '## Feature 原件分布', ...s.featureOverview.map(f => `- ${f.file}：${f.scenarios} 场景 / ${f.examples} 实例`))
        }
        if (s.taskAlignment) {
          out.push('', `## 与 tasks/${task}.md 对齐初查（共 ${s.taskAlignment.rulesCount} 条规则）`)
          if (s.taskAlignment.untrackedFeatureScenarios.length) {
            out.push('- 尚未录入任务规则的 Feature 场景：' + s.taskAlignment.untrackedFeatureScenarios.join('、'))
          }
          if (s.taskAlignment.rulesWithoutFeature.length) {
            out.push('- 纯 PRD 规则（无对应 Feature）：' + s.taskAlignment.rulesWithoutFeature.join('、'))
          }
        }
        console.log(out.join('\n'))
      }
    } else if (command === 'scaffold-plan' && args.length === 3) {
      const { scaffoldPlan } = await import('../src/plan-assist.mjs')
      const s = scaffoldPlan(project, task, { merge: !!flags.merge, dryRun: !!flags['dry-run'] })
      if (json) console.log(JSON.stringify(s))
      else {
        console.log([
          `${s.dryRun ? '[预览未落盘] ' : ''}计划骨架${s.status === 'merged' ? '增量合并' : '首次生成'}完成：${s.path}`,
          `共 ${s.rules} 条规则、${s.cases} 条用例（本次新增 trace ${s.addedTraces.length} 条、新增用例 ${s.addedCases.length} 条）`,
          s.unalignedTraces?.length ? `未对齐既有规则行号（已保留旧基线快照）：${s.unalignedTraces.map(u => `${u.rule}(L[${u.currentLines.join(',')}])`).join('、')}` : '',
          s.obsoleteRules.length ? `已废止旧规则（暂留待核实）：${s.obsoleteRules.join('、')}` : '',
          s.obsoleteExamples.length ? `已失效旧 Feature 实例：${s.obsoleteExamples.map(x => `${x.caseId}(${x.example})`).join('、')}` : '',
          ...(s.todo.length ? ['', '待 AI 补充清单：', ...s.todo.map(t => '- ' + t)] : []),
          ...(s.preview ? ['', '--- YAML 预览 ---', s.preview] : [])
        ].filter(Boolean).join('\n'))
      }
    } else if (command === 'lint-plan' && args.length === 3) {
      const { lintPlan } = await import('../src/plan-assist.mjs')
      const s = lintPlan(project, task)
      if (!s.ok) process.exitCode = 1
      if (json) console.log(JSON.stringify(s))
      else {
        const out = [
          `计划体检（${s.project} / ${s.task_id}）：${s.ok ? '结构校验通过' : '发现阻断错误'} ｜ 错误 ${s.errors.length} 项 ｜ 质量建议 ${s.warnings.length} 项`
        ]
        if (s.errors.length) {
          out.push('', '【阻断错误（必须修复后才可出评审包）】')
          for (const e of s.errors) out.push(`- [${e.code}] ${e.message}`)
        }
        if (s.warnings.length) {
          out.push('', '【质量建议（建议评审前完善）】')
          for (const w of s.warnings) out.push(`- [${w.code}] ${w.message}`)
        }
        if (!s.errors.length && !s.warnings.length) out.push('未发现结构错误或常见质量坏味道。')
        console.log(out.join('\n'))
      }
    } else if (command === 'impact' && args.length === 3) {
      const { analyzeImpact } = await import('../src/plan-assist.mjs')
      const s = analyzeImpact(project, task, {
        fromPath: flags.from || null,
        rebaseLines: !!flags['rebase-lines'],
        acceptShift: !!flags['accept-shift']
      })
      if (json) console.log(JSON.stringify(s))
      else {
        const out = [
          `# 需求变更影响分析 · ${s.project} / ${s.task_id}`,
          `source_digest：${s.sourceChanged ? '已变化' : '一致'} ｜ task_digest：${s.taskChanged ? '已变化' : '一致'} ｜ 基线来源：${s.baseline ? `${s.baseline.source} (${s.baseline.detail})` : '无历史快照'}`,
          `规则汇总：未受影响 ${s.summary.unchanged} 条 ｜ 仅行号平移 ${s.summary.shifted} 条 ｜ 实质变更 Suspect ${s.summary.suspect} 条（波及用例 ${s.summary.affectedCases} 条）`
        ]
        if (s.shifted.length) {
          out.push('', '【仅行号平移（原文未变）】')
          for (const r of s.shifted) out.push(`- ${r.rule}：L[${r.oldLines.join(',')}] → L[${r.newLines.join(',')}]（偏移 ${r.offset >= 0 ? '+' : ''}${r.offset}）`)
        }
        if (s.suspect.length) {
          out.push('', '【Suspect 实质变更（需重点复核）】')
          for (const r of s.suspect) {
            out.push(`- ${r.rule}（原 L[${r.oldLines.join(',')}]，原因：${r.reason}）→ 波及用例：${r.affectedCases.map(c => c.id).join('、') || '无'}`)
            if (r.beforeTexts.length) out.push(`  旧文：${r.beforeTexts.join(' / ')}`)
            if (r.nearestCandidate) out.push(`  最相近现行（L${r.nearestCandidate.line}，相似度 ${r.nearestCandidate.score}）：${r.nearestCandidate.text}`)
          }
        }
        if (s.addedRules.length || s.removedRules.length || s.addedExamples.length || s.removedExamples.length) {
          out.push('', '【规则与 Feature 实例增删】')
          if (s.addedRules.length) out.push('- 新增任务规则：' + s.addedRules.join('、'))
          if (s.removedRules.length) out.push('- 已删任务规则：' + s.removedRules.join('、'))
          if (s.addedExamples.length) out.push('- 新增 Feature 实例：' + s.addedExamples.map(e => e.key).join('、'))
          if (s.removedExamples.length) out.push('- 已删 Feature 实例：' + s.removedExamples.join('、'))
        }
        if (s.rebased) out.push('', '【行号自动平移结果】', s.rebased.note)
        console.log(out.join('\n'))
      }
    } else if (command === 'pairwise' && args.length === 2) {
      const { loadPairwiseSpec, generatePairwise } = await import('../src/plan-assist.mjs')
      const spec = loadPairwiseSpec(args[1])
      const fmt = flags.format || (json ? 'json' : 'markdown')
      const s = generatePairwise(spec, { format: fmt })
      if (json) console.log(JSON.stringify(s))
      else {
        console.log([
          `# Pairwise 两两正交组合（${s.stats.factorsCount} 维度：全组合 ${s.stats.fullCartesian} 条 → 压缩为 ${s.stats.generated} 条，压缩率 ${s.stats.reductionPercent}%，可达两两覆盖率 ${s.stats.pairCoverage}%）`,
          s.stats.excludedPairs ? `已按 exclude 约束排除不可达参数对：${s.stats.excludedPairs} 对` : '',
          '',
          s.rendered ?? JSON.stringify(s.cases, null, 2)
        ].filter(x => x !== '').join('\n'))
      }
    } else if (command === 'plan' && args.length === 3) {
      const { publish } = await import('../src/review.mjs')
      const s = publish(project, task)
      console.log(json ? JSON.stringify(s) : [
        'S3 待评审，未执行。'+s.rules+' 条规则，'+s.examples+' 个 Feature 实例，'+s.cases+' 条用例。',
        Object.entries(s.counts.readiness).map(([k,n])=>k+' '+n).join(' / '),s.output+'/评审.html'
      ].join('\n'))
    } else if (command === 'walkthrough-start' && args.length === 4) {
      const { startWalkthrough } = await import('../src/walkthrough.mjs')
      const s = startWalkthrough(project, task, args[3])
      console.log(json ? JSON.stringify(s) : '已开启交互走查批次 ' + s.run + '（' + s.cases + ' 条计划用例），请按走查结果逐条记录。')
    } else if (command === 'walkthrough-record' && args.length === 3) {
      const { recordWalkthrough } = await import('../src/walkthrough.mjs')
      const payload = JSON.parse(readFileSync(args[2], 'utf8'))
      const s = recordWalkthrough(args[1], payload)
      console.log(json ? JSON.stringify(s) : '已记入批次 ' + s.run + '（' + s.recorded + '）。')
    } else if (command === 'walkthrough-finish' && (args.length === 3 || args.length === 4)) {
      const { finishWalkthrough } = await import('../src/walkthrough.mjs')
      const s = finishWalkthrough(args[1], args[2], args[3])
      console.log(json ? JSON.stringify(s) : '已收尾走查批次 ' + s.run + '（已记录 ' + s.executed + ' 条），可用 report --single ' + s.run + ' 生成阶段性报告。')
    } else if (command === 'api-run' && args.length === 4) {
      const { runApiSuite } = await import('../src/api-runner.mjs')
      const s = await runApiSuite(project, task, args[3], { build: flags.build || 'api-local' })
      console.log(json ? JSON.stringify(s) : [
        '独立接口测试完成：批次 ' + s.run + '（已执行 ' + s.executed + ' 条，通过 ' + s.passed + '，异常 ' + s.failed + '，阻塞 ' + s.blocked + '）',
        '单轮报告：node scripts/report.mjs --single ' + s.run
      ].join('\n'))
    } else if (command === 'boundaries' && (args.length === 1 || args.length === 2)) {
      const { getBoundaryPack, UI_INTERACTION_CHECKLIST } = await import('../src/probes.mjs')
      const pack = getBoundaryPack(args[1])
      const payload = flags.ui ? { boundaries: pack, uiChecklist: UI_INTERACTION_CHECKLIST } : { boundaries: pack }
      if (json) console.log(JSON.stringify(payload))
      else {
        const lines = ['# 标准脱敏边界测试字典']
        for (const [k, items] of Object.entries(pack)) {
          lines.push('', '## ' + k)
          for (const it of items) lines.push(`- ${it.id}（${it.label}）：${it.focus}`)
        }
        if (flags.ui) {
          lines.push('', '# UI 交互检查清单')
          for (const it of UI_INTERACTION_CHECKLIST) lines.push(`- ${it.id} ${it.title}：${it.check}`)
        }
        console.log(lines.join('\n'))
      }
    } else if (command === 'chaos-personas' && args.length === 1) {
      const { PERSONA_CATALOG, CHAOS_DEFAULTS, DEFAULT_DANGEROUS_WORDS } = await import('../src/chaos.mjs')
      const out = { guardMode: CHAOS_DEFAULTS.guardMode, defaults: CHAOS_DEFAULTS, personas: Object.values(PERSONA_CATALOG), defaultDangerousWordsCount: DEFAULT_DANGEROUS_WORDS.length }
      if (json) console.log(JSON.stringify(out))
      else {
        console.log([
          '# 受控人格暴力探索目录（V1.6 · 锁定严格只读模式）',
          `默认熔断：${CHAOS_DEFAULTS.maxSteps} 步 / ${CHAOS_DEFAULTS.maxSeconds} 秒 / ${CHAOS_DEFAULTS.maxFatal} 致命硬伤 ｜ 最小回放窗口：最近 ${CHAOS_DEFAULTS.replayWindow} 步 ｜ 默认危险词屏蔽：${DEFAULT_DANGEROUS_WORDS.length} 项`,
          '', ...Object.values(PERSONA_CATALOG).map(p => `- **${p.id}**（${p.name}）：${p.summary}`)
        ].join('\n'))
      }
    } else if (command === 'chaos-check' && args.length === 3) {
      const { checkChaosPreflight } = await import('../src/chaos.mjs')
      const s = checkChaosPreflight(project, task)
      console.log(json ? JSON.stringify(s) : [
        `受控暴力探索只读预检通过：${s.project} / ${s.task} (${s.target})`,
        `模式：${s.guardMode} ｜ 允许路径前缀：${s.allowedPathPrefix} ｜ 生效危险词黑名单：${s.dangerousWordsCount} 项`,
        `熔断上限：${s.limits.maxSteps} 步 / ${s.limits.maxSeconds} 秒 / ${s.limits.maxFatal} 致命硬伤 ｜ 自动最小回放：最近 ${s.limits.replayWindow} 步`,
        s.note
      ].join('\n'))
    } else if (command === 'project-report' && args.length === 2) {
      const { projectReport } = await import('../src/walkthrough.mjs')
      const s = projectReport(args[1])
      console.log(json ? JSON.stringify(s) : [
        '已生成跨模块项目总报告（' + s.modules + ' 模块，确认 Bug ' + s.bugs + '，差异 ' + s.diffs + '）：',
        s.output + '/项目总报告.html',
        s.reports ? '长周期归档：' + s.reports.history + ' ｜ 最新入口：' + s.reports.latest : ''
      ].filter(Boolean).join('\n'))
    } else if (command === 'index' && args.length === 1) {
      const { rebuildReportsIndex } = await import('../src/workspace-files.mjs')
      const s = rebuildReportsIndex()
      console.log(json ? JSON.stringify(s) : '已核对报告总索引 ' + s.index + '（' + (s.changed ? '已更新' : '内容无变化') + '；共 ' + s.total + ' 份报告、' + (s.diffs || 0) + ' 份对比文档，涵盖 ' + s.projects + ' 个项目、' + s.days + ' 个测试日）。')
    } else if (command === 'diff-reports' && args.length === 3) {
      const { diffReports } = await import('../src/workspace-files.mjs')
      const s = diffReports(args[1], args[2], { outPath: flags.out || null })
      console.log(json ? JSON.stringify(s) : s.markdown + (s.output ? '\n已保存至 ' + s.output : ''))
    } else if (command === 'logs' && args.length === 1) {
      const limit = flags.limit ? Math.max(1, parseInt(flags.limit, 10) || 30) : 30
      const s = readLogs(undefined, { errorsOnly: !!flags.errors, limit })
      if (json) console.log(JSON.stringify(s))
      else {
        const out = [
          'Verification Lab ' + s.framework + ' · 轻量使用与故障诊断日志',
          '累计记账命令 ' + s.totalCommands + ' 次 ｜ 诊断错误记录 ' + s.recentErrorsCount + ' 条 ｜ 框架内部异常（internal_bug） ' + s.internalBugs + ' 次'
        ]
        if (!flags.errors && s.operations && Object.keys(s.operations).length) {
          out.push('', '命令调用统计：')
          for (const [op, st] of Object.entries(s.operations)) {
            out.push('  - ' + (phases[op] || op) + '：成功 ' + st.ok + ' / 阻塞 ' + st.blocked + ' / 拒绝 ' + st.rejected + '（' + st.ms + ' ms）')
          }
        }
        if (s.errorKinds && Object.keys(s.errorKinds).length) {
          out.push('', '失败分类分布：' + Object.entries(s.errorKinds).map(([k, n]) => (errorKinds[k] || k) + ' × ' + n).join('、'))
        }
        if (s.recentErrors.length) {
          out.push('', '最近脱敏诊断记录（最新在前）：')
          for (const r of s.recentErrors) {
            out.push('  - [' + r.at + '] V' + r.framework + ' ' + r.cmd + ' | ' + r.errorKind + ' (' + r.errorName + ') @ ' + r.frame)
          }
        } else {
          out.push('', '暂无故障诊断记录（.local/logs/ 保持空闲）。')
        }
        console.log(out.join('\n'))
      }
    } else if (command === 'feedback' && args.length === 4) {
      const { recordFeedback } = await import('../src/walkthrough.mjs')
      const s = recordFeedback(project, task, args[3])
      console.log(json ? JSON.stringify(s) : '已创建框架优化反馈草稿 ' + s.path)
    } else {
      requireInput(['check', 'preflight'].includes(command) && args.length === 3,
        '命令或参数有误。请运行 npm run lab -- help')
      const { summary: s } = prepare(project, task, { preflight: command === 'preflight' })
      console.log(json ? JSON.stringify(s) : [
        messages[s.status],
        [s.project, s.task, s.baseline, s.targets.join(', '), s.scope.join(', ')].join(' / '),
        (s.write_authorized ? '本机已显式登记测试环境受控写授权，' : '仅只读，') + s.rules + ' 条验收规则，' + s.candidate_reads + ' 项候选查询。当前命令不执行测试。'
      ].join('\n'))
      if (s.status === 'awaiting_environment') process.exitCode = 2
    }
  } catch (error) {
    caughtError = error
    const message = error instanceof InputError ? error.message : '无法读取配置，请检查文件格式、路径及本机权限'
    if (json) console.log(JSON.stringify({ status: 'rejected', error: message, execution_enabled: false }))
    else console.error('未通过检查。' + message)
    process.exitCode = 1
  } finally {
    if (loggedOps.has(command) && command !== 'logs') {
      const logProj = isId(project) ? project : 'workspace'
      const logTask = isId(task) ? task : 'all'
      const outcome = process.exitCode === 2 ? 'blocked' : process.exitCode ? 'rejected' : 'ok'
      const extra = outcome === 'rejected' && caughtError ? { errorKind: classifyError(caughtError) } : {}
      try {
        activity(logProj, logTask, { type: 'phase', operation: toPhaseOp(command), ms: Math.round(performance.now() - start), outcome, ...extra })
        if (outcome === 'rejected' && caughtError) logFrameworkError(command, caughtError)
        if (['init', 'intake', 'check', 'preflight', 'plan'].includes(command) && args.length === 3 && isId(project) && isId(task) && process.exitCode !== 1) {
          checkpoint(project, task)
        }
      } catch {
        console.error('本次进度记录未写入，请检查本机运行目录。')
        process.exitCode = 1
      }
    }
  }
}
await main().catch(e=>{
  const error=e.message==='maintenance'?'母版维护目录禁止业务操作。请复制已登记的母版文件夹并在副本中启动。':
    command==='mark-master'?'无法登记母版。请确认是原始 Git 维护目录且有写入权限，未覆盖已有标记。':
    e.code==='ERR_MODULE_NOT_FOUND'?'请运行 status 并检查依赖安装。':'请核对命令、项目和任务标识及工作区文件。'
  if(json)console.log(JSON.stringify({status:'rejected',execution_enabled:false,error}))
  else console.error(error)
  process.exitCode=1
})
