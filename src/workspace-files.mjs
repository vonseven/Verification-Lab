import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { ROOT, ensureDir, inspect, isId, requireInput, text } from './config.mjs'
import { intake } from './planning.mjs'
import { workOnly } from './status.mjs'

const sha8 = buf => createHash('sha256').update(buf).digest('hex').slice(0, 8)
const toPosix = p => p.split('\\').join('/')
const safeSlug = s => String(s ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item'

function shanghaiParts(iso) {
  const d = iso ? new Date(iso) : new Date()
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(d).map(p => [p.type, p.value])
  )
  const h = parts.hour === '24' ? '00' : parts.hour
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${h}${parts.minute}`,
    stamp: `${parts.year}-${parts.month}-${parts.day}T${h}${parts.minute}${parts.second}`,
    display: `${parts.year}-${parts.month}-${parts.day} ${h}:${parts.minute}:${parts.second}`
  }
}

function resolveReadableFile(sourcePath, base, maxBytes = 512 * 1024) {
  requireInput(typeof sourcePath === 'string' && sourcePath.trim(), '必须提供有效的源文件路径')
  const raw = sourcePath.trim()
  if (isAbsolute(raw)) {
    requireInput(!/^[\\/]{2}/.test(raw) && !raw.slice(2).includes(':'), '外部源文件路径不合法')
    const full = resolve(raw), drive = parse(full).root
    return inspect(drive, full.slice(drive.length).split(sep).filter(Boolean), false, false, maxBytes)
  }
  const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  requireInput(segs.length > 0 && segs.every(s => s !== '.' && s !== '..'), '相对源文件路径不允许穿越目录')
  return inspect(base, segs, false, false, maxBytes)
}

function copyDirClean(srcDir, destDir) {
  if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  function walk(curSrc, curDst) {
    for (const entry of readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const s = join(curSrc, entry.name), d = join(curDst, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(d, { recursive: true })
        walk(s, d)
      } else if (entry.isFile()) {
        copyFileSync(s, d)
      }
    }
  }
  walk(srcDir, destDir)
}

// 1. 资料入库与中途变更留痕（自动备份旧版至 requirements/_history/<task>/ 并写 changelog.md）
export function ingestSource(project, task, sourcePath, { note = '', base = ROOT } = {}) {
  workOnly(base)
  requireInput(isId(project) && isId(task), '项目或任务标识无效')
  const srcFile = resolveReadableFile(sourcePath, base, 512 * 1024)
  const ext = extname(srcFile).toLowerCase()
  requireInput(ext === '.md' || ext === '.feature', '仅支持录入 UTF-8 的 .md 需求文档或 .feature 原件')
  const newText = text(srcFile)
  requireInput(newText.trim().length > 0, '源文件内容为空，拒绝覆盖')
  const newHash = sha8(Buffer.from(newText, 'utf8'))

  const reqDir = ensureDir(base, ['projects', project, 'requirements'])
  let targetFile
  if (ext === '.md') {
    targetFile = join(reqDir, task + '.md')
  } else {
    const srcName = basename(srcFile)
    const singleFile = join(reqDir, task + '.feature')
    const multiDir = inspect(base, ['projects', project, 'requirements', task], true, true)
    if (multiDir || (existsSync(singleFile) && srcName !== task + '.feature')) {
      const subDir = ensureDir(base, ['projects', project, 'requirements', task])
      targetFile = join(subDir, srcName)
    } else {
      targetFile = singleFile
    }
  }

  let existed = false
  let oldHash = null
  let backupRel = null
  if (existsSync(targetFile)) {
    existed = true
    const oldText = text(targetFile)
    oldHash = sha8(Buffer.from(oldText, 'utf8'))
    if (oldText === newText) {
      let digestInfo = null
      try { digestInfo = intake(project, task, base).summary } catch {}
      return {
        status: 'unchanged', project, task_id: task,
        target: toPosix(relative(base, targetFile)),
        digest: newHash,
        ...(digestInfo ? { source_digest: digestInfo.source_digest, task_digest: digestInfo.task_digest } : {}),
        execution_enabled: false
      }
    }
    const histDir = join(reqDir, '_history', task)
    mkdirSync(histDir, { recursive: true })
    const { stamp } = shanghaiParts()
    let backupName = `${stamp}-${oldHash}${ext}`
    let idx = 1
    while (existsSync(join(histDir, backupName))) {
      backupName = `${stamp}-${oldHash}-${idx++}${ext}`
    }
    const backupPath = join(histDir, backupName)
    writeFileSync(backupPath, oldText, { flag: 'wx' })
    backupRel = toPosix(relative(base, backupPath))
  }

  writeFileSync(targetFile, newText)

  // 写入变更台账 changelog.md（位于 requirements/_history/<task>/，不干扰 intake 读取）
  const histDir = join(reqDir, '_history', task)
  mkdirSync(histDir, { recursive: true })
  const logFile = join(histDir, 'changelog.md')
  if (!existsSync(logFile)) {
    writeFileSync(logFile, `# 资料变更台账 · ${project} / ${task}\n\n| 时间（北京时间） | 动作 | 目标文件 | 旧摘要 | 新摘要 | 备份快照 | 变更说明 |\n|---|---|---|---|---|---|---|\n`)
  }
  const { display } = shanghaiParts()
  const targetRel = toPosix(relative(base, targetFile))
  const actionLabel = existed ? '更新' : '首次录入'
  const cleanNote = String(note || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim() || '—'
  const row = `| ${display} | ${actionLabel} | \`${targetRel}\` | ${oldHash || '—'} | ${newHash} | ${backupRel ? '`' + backupRel + '`' : '—'} | ${cleanNote} |\n`
  writeFileSync(logFile, readFileSync(logFile, 'utf8') + row)

  let intakeSummary = null
  let intakeWarning = null
  try { intakeSummary = intake(project, task, base).summary } catch (err) {
    intakeWarning = err?.message || String(err)
  }
  return {
    status: existed ? 'updated' : 'created',
    project, task_id: task,
    target: targetRel,
    backup: backupRel,
    changelog: toPosix(relative(base, logFile)),
    old_digest: oldHash,
    new_digest: newHash,
    ...(intakeSummary ? { source_digest: intakeSummary.source_digest, task_digest: intakeSummary.task_digest } : {}),
    ...(intakeWarning ? { intake_warning: intakeWarning } : {}),
    execution_enabled: false
  }
}

// 2. 将 runs/review-* 或 runs/project-* 镜像发布到规范可读、按日归档且自带 ./assets/ 截图的 reports/ 交付区
export function publishToReports(sourceDir, meta, base = ROOT) {
  if (!meta || !isId(meta.project)) return null
  workOnly(base)
  const { date, time } = shanghaiParts(meta.generated_at)
  const shortId = basename(sourceDir).split('-').at(-1) || sha8(Buffer.from(sourceDir)).slice(0, 6)
  const isProjectSummary = meta.kind === 'project_report'
  const modeTag = isProjectSummary ? 'project-summary' : (meta.mode === 'single_chaos' ? 'chaos' : meta.mode === 'single_api' ? 'api-single' : meta.mode === 'single_walkthrough' ? 'single' : 'dual')
  const folderName = isProjectSummary
    ? `${time}-project-summary-${shortId}`
    : `${time}-${safeSlug(meta.task)}-${modeTag}-${shortId}`

  const historyDayDir = join(base, 'reports', meta.project, 'history', date)
  mkdirSync(historyDayDir, { recursive: true })
  let targetDir = join(historyDayDir, folderName)
  let seq = 1
  while (existsSync(targetDir)) {
    targetDir = join(historyDayDir, `${folderName}-${seq++}`)
  }
  mkdirSync(targetDir, { recursive: true })

  const copiedAssets = []
  if (isProjectSummary) {
    for (const name of ['项目总报告.md', '项目总报告.html', 'summary.json']) {
      const s = join(sourceDir, name)
      if (existsSync(s)) copyFileSync(s, join(targetDir, name))
    }
  } else {
    // 整理全部引用的脱敏 PNG 截图，按 <用例ID>-<序号>-<标签>.png 规范命名并复制到 ./assets/
    const assetMap = new Map() // "../trial-xxx/evidence/foo.png" -> "./assets/L-02-01-foo.png"
    const usedNames = new Set()
    const assetsDir = join(targetDir, 'assets')
    const runs = Array.isArray(meta.runs) ? meta.runs : []
    const caseRows = Array.isArray(meta.cases) ? meta.cases : []

    const assignAsset = (trialId, relShot, caseId, shotIndex) => {
      const oldRef = `../${trialId}/${relShot}`
      if (assetMap.has(oldRef)) return assetMap.get(oldRef)
      const srcPng = join(base, 'runs', trialId, ...relShot.split('/'))
      if (!existsSync(srcPng)) return null
      mkdirSync(assetsDir, { recursive: true })
      const rawLabel = basename(relShot, '.png')
      const baseName = `${safeSlug(caseId)}-${String(shotIndex).padStart(2, '0')}-${safeSlug(rawLabel)}`
      let finalName = `${baseName}.png`
      let k = 2
      while (usedNames.has(finalName)) finalName = `${baseName}-${k++}.png`
      usedNames.add(finalName)
      copyFileSync(srcPng, join(assetsDir, finalName))
      const newRef = `./assets/${finalName}`
      assetMap.set(oldRef, newRef)
      copiedAssets.push({ from: `${trialId}/${relShot}`, to: `assets/${finalName}`, case: caseId })
      return newRef
    }

    for (const c of caseRows) {
      let idx = 1
      for (const p of (c.shots || [])) {
        if (runs[0]?.id) assignAsset(runs[0].id, p, c.id, idx++)
      }
      for (const p of (c.repeatShots || [])) {
        if (runs[1]?.id) assignAsset(runs[1].id, p, c.id, idx++)
      }
    }

    // 复制并重写相对链接：同时带上 plan.json 与各轮 observations.json，让报告 100% 脱离 runs/ 也可独立分发零断链
    let planCopied = false
    if (runs[0]?.id) {
      const planSrc = join(base, 'runs', runs[0].id, 'plan.json')
      if (existsSync(planSrc)) {
        copyFileSync(planSrc, join(targetDir, 'plan.json'))
        planCopied = true
      }
    }
    const obsMap = new Map()
    for (const [i, g] of runs.entries()) {
      if (!g?.id) continue
      const obsSrc = join(base, 'runs', g.id, 'observations.json')
      if (existsSync(obsSrc)) {
        mkdirSync(assetsDir, { recursive: true })
        const obsName = `run${i + 1}-observations.json`
        copyFileSync(obsSrc, join(assetsDir, obsName))
        obsMap.set(`../${g.id}/observations.json`, `./assets/${obsName}`)
      }
    }

    const rewriteContent = raw => {
      let out = raw
      for (const [oldRef, newRef] of assetMap.entries()) {
        out = out.split(oldRef).join(newRef)
      }
      for (const [oldRef, newRef] of obsMap.entries()) {
        out = out.split(oldRef).join(newRef)
      }
      if (planCopied && runs[0]?.id) {
        out = out.split(`../${runs[0].id}/plan.json`).join('./plan.json')
      }
      return out
    }

    for (const name of ['缺陷清单.md', '测试报告.md', '报告.html']) {
      const s = join(sourceDir, name)
      if (existsSync(s)) writeFileSync(join(targetDir, name), rewriteContent(readFileSync(s, 'utf8')))
    }
    if (existsSync(join(sourceDir, 'result.json'))) {
      copyFileSync(join(sourceDir, 'result.json'), join(targetDir, 'result.json'))
    }
  }

  const recordMeta = {
    schema: 1,
    kind: isProjectSummary ? 'project_report' : 'task_report',
    date,
    time,
    generated_at: meta.generated_at || new Date().toISOString(),
    project: meta.project,
    project_name: meta.project_name || meta.project,
    task: isProjectSummary ? 'project-summary' : meta.task,
    title: meta.title || meta.project_name || meta.project,
    mode: modeTag,
    baseline: meta.baseline || null,
    build: meta.build || null,
    totals: meta.totals || {},
    envBlocked: meta.totals?.envBlocked ?? (Array.isArray(meta.envBlocks) ? meta.envBlocks.length : 0),
    confirmedBugs: meta.confirmedBugs ?? (Array.isArray(meta.issues) ? meta.issues.filter(x => x.verdict === 'bug').length : 0),
    diffCount: Array.isArray(meta.issues) ? meta.issues.filter(x => x.verdict !== 'bug').length : (meta.diffCount ?? 0),
    issues: Array.isArray(meta.issues) ? meta.issues.map(x => ({
      id: x.id, case: x.case, rule: x.rule, ...(x.signature ? { signature: x.signature } : {}),
      verdict: x.verdict, category: x.category,
      severity: x.severity, page: x.page, title: x.title
    })) : [],
    perfSummary: Array.isArray(meta.cases) ? meta.cases
      .filter(c => c.metrics && ['loadMs', 'domReadyMs', 'firstPaintMs', 'ms'].some(k => typeof c.metrics[k] === 'number'))
      .map(c => ({
        case: c.id,
        title: c.title,
        page: c.detail?.page || c.page || c.title,
        loadMs: c.metrics.loadMs ?? c.metrics.ms ?? null,
        domReadyMs: c.metrics.domReadyMs ?? null,
        firstPaintMs: c.metrics.firstPaintMs ?? null
      })) : [],
    assets: copiedAssets,
    source_dir: toPosix(relative(base, sourceDir)),
    source_runs: Array.isArray(meta.runs) ? meta.runs.map(x => x.id) : []
  }
  writeFileSync(join(targetDir, 'meta.json'), JSON.stringify(recordMeta, null, 2) + '\n')

  // 刷新 reports/<project>/latest/<task>/ 固定入口；受控暴力探索独立归入 <task>-chaos 绝不覆盖正常功能报告
  const latestSub = isProjectSummary ? 'project-summary' : (modeTag === 'chaos' ? `${meta.task}-chaos` : meta.task)
  const latestDir = join(base, 'reports', meta.project, 'latest', latestSub)
  copyDirClean(targetDir, latestDir)

  const indexInfo = rebuildReportsIndex(base)
  return {
    history: toPosix(relative(base, targetDir)),
    latest: toPosix(relative(base, latestDir)),
    index: indexInfo.index,
    assets: copiedAssets.length
  }
}

// 3. 扫描 reports/ 重建全工作区按日总索引 reports/INDEX.md（兼容提示仅存 runs/ 的旧历史报告）
export function rebuildReportsIndex(base = ROOT) {
  workOnly(base)
  const reportsRoot = join(base, 'reports')
  mkdirSync(reportsRoot, { recursive: true })

  const items = []
  const diffDocs = []
  const projectDirs = existsSync(reportsRoot)
    ? readdirSync(reportsRoot, { withFileTypes: true }).filter(e => !e.isSymbolicLink() && e.isDirectory() && isId(e.name))
    : []

  for (const pDir of projectDirs) {
    const pRoot = join(reportsRoot, pDir.name)
    for (const f of readdirSync(pRoot, { withFileTypes: true })) {
      if (!f.isSymbolicLink() && f.isFile() && f.name.endsWith('.md')) {
        diffDocs.push({ project: pDir.name, name: f.name, relPath: `${pDir.name}/${f.name}` })
      }
    }
    const histRoot = join(pRoot, 'history')
    if (!existsSync(histRoot)) continue
    for (const dayDir of readdirSync(histRoot, { withFileTypes: true })) {
      if (dayDir.isSymbolicLink() || !dayDir.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(dayDir.name)) continue
      const dayPath = join(histRoot, dayDir.name)
      for (const repDir of readdirSync(dayPath, { withFileTypes: true })) {
        if (repDir.isSymbolicLink() || !repDir.isDirectory()) continue
        const metaFile = join(dayPath, repDir.name, 'meta.json')
        if (!existsSync(metaFile)) continue
        try {
          const m = JSON.parse(readFileSync(metaFile, 'utf8'))
          const relDir = toPosix(relative(reportsRoot, join(dayPath, repDir.name)))
          items.push({ ...m, relDir })
        } catch {}
      }
    }
  }

  items.sort((a, b) => String(b.generated_at || '').localeCompare(String(a.generated_at || '')))
  diffDocs.sort((a, b) => a.relPath.localeCompare(b.relPath))

  // 统计仅存在于 runs/review-* 尚未归入 reports/ 的老报告数（仅提示，不修改旧 runs）
  const indexedSources = new Set(items.map(x => x.source_dir))
  let legacyUnindexed = 0
  const runsDir = inspect(base, ['runs'], true, true)
  if (runsDir) {
    for (const e of readdirSync(runsDir, { withFileTypes: true })) {
      if (!e.isSymbolicLink() && e.isDirectory() && /^review-[A-Za-z0-9_-]{6}$/.test(e.name)) {
        if (!indexedSources.has('runs/' + e.name) && existsSync(join(runsDir, e.name, 'result.json'))) {
          legacyUnindexed++
        }
      }
    }
  }

  const latestByKey = new Map()
  for (const x of items) {
    const key = `${x.project}/${x.mode === 'chaos' ? x.task + '-chaos' : x.task}`
    if (!latestByKey.has(key)) latestByKey.set(key, x)
  }

  const modeLabel = m => m === 'project-summary' ? '项目总报告' : m === 'chaos' ? '受控暴力探索' : m === 'api-single' ? '单轮接口验收' : m === 'single' ? '单轮走查' : '双轮回归'
  const entryFile = x => x.kind === 'project_report' ? '项目总报告.html' : '报告.html'
  const defectLink = x => x.kind === 'project_report' ? `[总览MD](${x.relDir}/项目总报告.md)` : `[缺陷清单](${x.relDir}/缺陷清单.md)`
  const envBlockedOf = x => x.totals?.envBlocked ?? x.envBlocked ?? 0
  const statStr = x => {
    const eb = envBlockedOf(x)
    const ebPart = eb > 0 ? ` ｜ 环境阻塞 ${eb}` : ''
    return x.kind === 'project_report'
      ? `${x.totals?.modules ?? 0} 模块 ｜ 通过 ${x.totals?.pass ?? 0} ｜ Bug ${x.confirmedBugs ?? 0} ｜ 差异 ${x.diffCount ?? 0}${ebPart}`
      : `执行 ${x.totals?.executed ?? 0}/${x.totals?.total ?? 0} ｜ 通过 ${x.totals?.pass ?? 0} ｜ Bug ${x.confirmedBugs ?? 0} ｜ 差异 ${x.diffCount ?? 0}${ebPart}`
  }

  const withShotsCount = items.filter(x => Array.isArray(x.assets) && x.assets.length > 0).length
  const lines = [
    '# 测试报告总索引（长周期交付目录）', '',
    `共归档 **${items.length} 份**便携自包含报告（涵盖 **${new Set(items.map(x => x.project)).size} 个项目**、**${new Set(items.map(x => x.date)).size} 个测试日**，其中 **${withShotsCount} 份**附带 \`./assets/\` 页面截图${diffDocs.length ? `，另有 **${diffDocs.length} 份**对比文档` : ''}）。单份报告整目录压缩分享不会断链。`, ''
  ]
  if (legacyUnindexed > 0) {
    lines.push(`> 提示：\`runs/\` 下另有 ${legacyUnindexed} 份早期未归档历史报告，仍可原位查看，不受本次索引影响。`, '')
  }

  lines.push('## 一、最新报告直达（固定入口 `latest/`）', '')
  if (latestByKey.size) {
    lines.push('| 项目 | 模块 / 范围 | 模式 | 最近日期 | 核心结果 | 最新直达 |', '|---|---|---|---|---|---|')
    for (const x of latestByKey.values()) {
      const latestSub = x.kind === 'project_report' ? 'project-summary' : (x.mode === 'chaos' ? `${x.task}-chaos` : x.task)
      const latestRel = `${x.project}/latest/${latestSub}/${entryFile(x)}`
      lines.push(`| ${x.project_name} (\`${x.project}\`) | \`${x.task}\` | ${modeLabel(x.mode)} | ${x.date} ${x.time?.slice(0, 2)}:${x.time?.slice(2)} | ${statStr(x)} | [打开最新报告](${latestRel}) |`)
    }
    lines.push('')
  } else {
    lines.push('暂无已归档报告。运行 `report.mjs` 或 `lab project-report` 后将自动生成。', '')
  }

  lines.push('## 二、按日历史时间线（倒序）', '')
  if (items.length) {
    lines.push('| 日期 | 时间 | 项目 | 模块 | 模式 | 构建 | 核心统计 | 便携交付包 |', '|---|---|---|---|---|---|---|---|')
    for (const x of items) {
      const hhmm = x.time?.length === 4 ? `${x.time.slice(0, 2)}:${x.time.slice(2)}` : '—'
      lines.push(`| ${x.date} | ${hhmm} | \`${x.project}\` | \`${x.task}\` | ${modeLabel(x.mode)} | ${x.build || '—'} | ${statStr(x)} | [HTML报告](${x.relDir}/${entryFile(x)}) · ${defectLink(x)} |`)
    }
    lines.push('')
  } else {
    lines.push('暂无历史记录。', '')
  }

  if (diffDocs.length) {
    lines.push('## 三、跨日与跨批对比文档', '', '| 项目 | 对比报告 |', '|---|---|')
    for (const d of diffDocs) lines.push(`| \`${d.project}\` | [${d.name}](${d.relPath}) |`)
    lines.push('')
  }

  const indexFile = join(reportsRoot, 'INDEX.md')
  const nextContent = lines.join('\n')
  const prevContent = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : null
  const changed = prevContent !== nextContent
  if (changed) writeFileSync(indexFile, nextContent)
  return {
    index: toPosix(relative(base, indexFile)),
    total: items.length,
    diffs: diffDocs.length,
    withShots: withShotsCount,
    projects: new Set(items.map(x => x.project)).size,
    days: new Set(items.map(x => x.date)).size,
    legacyUnindexed,
    changed
  }
}

function loadReportSnapshot(dirPath, base) {
  requireInput(typeof dirPath === 'string' && dirPath.trim(), '必须提供有效的报告目录路径')
  const raw = dirPath.trim()
  let full
  if (isAbsolute(raw)) {
    requireInput(!/^[\\/]{2}/.test(raw) && !raw.slice(2).includes(':'), '报告目录路径不合法')
    const res = resolve(raw), drive = parse(res).root
    full = inspect(drive, res.slice(drive.length).split(sep).filter(Boolean), false, true)
  } else {
    const segs = raw.replace(/\\/g, '/').split('/').filter(Boolean)
    requireInput(segs.length > 0 && segs.every(s => s !== '.' && s !== '..'), '报告目录路径不允许穿越')
    full = inspect(base, segs, false, true)
  }
  const resultFile = join(full, 'result.json')
  const metaFile = join(full, 'meta.json')
  requireInput(existsSync(resultFile) || existsSync(metaFile), '目标目录缺少 result.json 或 meta.json，无法进行跨日对比')
  const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : null
  const totals = result?.totals || meta?.totals || {}
  const issues = result?.issues || meta?.issues || []
  const cases = result?.cases || []
  const perfSummary = meta?.perfSummary || cases
    .filter(c => c.metrics && ['loadMs', 'domReadyMs', 'firstPaintMs', 'ms'].some(k => typeof c.metrics[k] === 'number'))
    .map(c => ({ case: c.id, title: c.title, page: c.detail?.page || c.page || c.title, loadMs: c.metrics.loadMs ?? c.metrics.ms ?? null }))
  const envBlocked = totals.envBlocked ?? meta?.envBlocked ?? (Array.isArray(result?.envBlocks) ? result.envBlocks.length : 0)
  return {
    dir: toPosix(relative(base, full)),
    label: meta ? `${meta.date} ${meta.time} (${meta.build || meta.mode})` : basename(full),
    mode: result?.mode || meta?.mode || null,
    project: meta?.project || result?.project || '—',
    task: meta?.task || '—',
    build: result?.build || meta?.build || '—',
    totals: { ...totals, envBlocked },
    issues,
    cases,
    perfSummary
  }
}

// 4. 长周期跨日回归对比（识别昨日已关闭 Bug、今日新增问题、持续未解决与通过率变化；探索问题按稳定 signature 匹配防错并）
export function diffReports(oldDir, newDir, { outPath = null, base = ROOT } = {}) {
  workOnly(base)
  const prev = loadReportSnapshot(oldDir, base)
  const curr = loadReportSnapshot(newDir, base)

  const issueKey = x => {
    if (x.signature) return `sig::${x.signature}`
    if (x.rule === 'CHAOS-GUARD') return `chaos::${x.title || x.case || x.id}`
    return `${x.case || x.id}::${x.rule || ''}`
  }
  const prevIssues = new Map(prev.issues.map(x => [issueKey(x), x]))
  const currIssues = new Map(curr.issues.map(x => [issueKey(x), x]))
  const currCaseState = new Map(curr.cases.map(c => [c.id, c.state]))

  const fixed = []
  const persistent = []
  const added = []

  for (const [k, oldIss] of prevIssues.entries()) {
    if (!currIssues.has(k)) {
      const nowState = currCaseState.get(oldIss.case) || '未在新报告问题清单中出现'
      fixed.push({ ...oldIss, currentState: nowState })
    } else {
      const newIss = currIssues.get(k)
      persistent.push({
        case: newIss.case, rule: newIss.rule, ...(newIss.signature ? { signature: newIss.signature } : {}),
        title: newIss.title, page: newIss.page,
        prevCategory: oldIss.category, currCategory: newIss.category,
        changed: oldIss.category !== newIss.category
      })
    }
  }
  for (const [k, newIss] of currIssues.entries()) {
    if (!prevIssues.has(k)) added.push(newIss)
  }

  const delta = (a, b) => {
    const d = (b ?? 0) - (a ?? 0)
    return d > 0 ? `+${d}` : String(d)
  }
  const prevBugs = prev.issues.filter(x => x.verdict === 'bug').length
  const currBugs = curr.issues.filter(x => x.verdict === 'bug').length
  const prevDiffs = prev.issues.length - prevBugs
  const currDiffs = curr.issues.length - currBugs
  const prevEnvBlocked = prev.totals.envBlocked ?? 0
  const currEnvBlocked = curr.totals.envBlocked ?? 0

  const lines = [
    '# 跨日回归对比报告', '',
    `- **基准报告（旧）**：\`${prev.dir}\`（${prev.label}）`,
    `- **对比报告（新）**：\`${curr.dir}\`（${curr.label}）`, '',
    '## 一、核心指标变化', '',
    '| 指标 | 旧报告 | 新报告 | 变化 |', '|---|---:|---:|---:|',
    `| 已执行用例 | ${prev.totals.executed ?? 0} | ${curr.totals.executed ?? 0} | ${delta(prev.totals.executed, curr.totals.executed)} |`,
    `| 通过用例 | ${prev.totals.pass ?? 0} | ${curr.totals.pass ?? 0} | ${delta(prev.totals.pass, curr.totals.pass)} |`,
    `| 计划阻塞用例 | ${prev.totals.blocked ?? 0} | ${curr.totals.blocked ?? 0} | ${delta(prev.totals.blocked, curr.totals.blocked)} |`,
    `| 环境阻塞（非业务） | ${prevEnvBlocked} | ${currEnvBlocked} | ${delta(prevEnvBlocked, currEnvBlocked)} |`,
    `| 已确认 Bug | ${prevBugs} | ${currBugs} | ${delta(prevBugs, currBugs)} |`,
    `| 差异待确认/观察 | ${prevDiffs} | ${currDiffs} | ${delta(prevDiffs, currDiffs)} |`, '',
    `## 二、已修复 / 已关闭问题（${fixed.length} 项）`, ''
  ]
  if (fixed.length) {
    for (const x of fixed) lines.push(`- **${x.case} / ${x.rule}**（原定性：${x.category}）${x.title} → 当前状态：${x.currentState}`)
  } else {
    lines.push('无。')
  }
  lines.push('', `## 三、新报告新增问题（${added.length} 项）`, '')
  if (added.length) {
    for (const x of added) lines.push(`- **[${x.category}] ${x.case} / ${x.rule}** ${x.title}（页面：${x.page || '—'}）`)
  } else {
    lines.push('无。')
  }
  lines.push('', `## 四、持续未解决问题（${persistent.length} 项）`, '')
  if (persistent.length) {
    for (const x of persistent) {
      const tag = x.changed ? `${x.prevCategory} → ${x.currCategory}` : x.currCategory
      lines.push(`- **[${tag}] ${x.case} / ${x.rule}** ${x.title}（页面：${x.page || '—'}）`)
    }
  } else {
    lines.push('无。')
  }

  // 五、跨日页面/接口耗时对比（识别明显劣化：增幅 >20% 且 >=200ms）
  const prevPerf = new Map((prev.perfSummary || []).map(p => [p.case, p]))
  const perfDiff = []
  for (const cp of (curr.perfSummary || [])) {
    const pp = prevPerf.get(cp.case)
    if (!pp || typeof pp.loadMs !== 'number' || typeof cp.loadMs !== 'number') continue
    const diffMs = cp.loadMs - pp.loadMs
    const pct = pp.loadMs > 0 ? Math.round((diffMs / pp.loadMs) * 100) : 0
    const degraded = diffMs >= 200 && pct > 20
    perfDiff.push({ case: cp.case, page: cp.page || cp.title, prevMs: pp.loadMs, currMs: cp.loadMs, diffMs, pct, degraded })
  }
  if (perfDiff.length) {
    lines.push('', '## 五、页面与接口耗时基线对比', '',
      '| 用例 | 页面 / 接口 | 旧耗时(ms) | 新耗时(ms) | 变化 | 提示 |',
      '|---|---|---:|---:|---:|---|')
    for (const p of perfDiff) {
      lines.push(`| ${p.case} | ${p.page} | ${p.prevMs} | ${p.currMs} | ${p.diffMs > 0 ? '+' + p.diffMs : p.diffMs} (${p.pct > 0 ? '+' + p.pct : p.pct}%) | ${p.degraded ? '⚠ 明显变慢' : '正常'} |`)
    }
  }

  const markdown = lines.join('\n') + '\n'
  let savedPath = null
  if (outPath) {
    const segs = String(outPath).replace(/\\/g, '/').split('/').filter(Boolean)
    requireInput(!isAbsolute(outPath) && segs.length > 0 && segs.every(s => s !== '.' && s !== '..'), '输出路径必须为工作区内的相对路径')
    const fullOut = join(base, ...segs)
    mkdirSync(join(fullOut, '..'), { recursive: true })
    writeFileSync(fullOut, markdown)
    savedPath = toPosix(relative(base, fullOut))
  }

  return {
    previous: prev.dir,
    current: curr.dir,
    summary: {
      fixed: fixed.length,
      added: added.length,
      persistent: persistent.length,
      bugsDelta: currBugs - prevBugs,
      passDelta: (curr.totals.pass ?? 0) - (prev.totals.pass ?? 0),
      envBlockedDelta: currEnvBlocked - prevEnvBlocked,
      perfDegraded: perfDiff.filter(x => x.degraded).length
    },
    fixed,
    added,
    persistent,
    perfDiff,
    ...(savedPath ? { output: savedPath } : {}),
    markdown
  }
}
