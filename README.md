# Verification Lab · V1.8.0 综合验证测试母版

**直接复制整个母版文件夹，打开副本即可使用。** WorkBuddy、Codex 等 AI 先读 [START_HERE.md](START_HERE.md) 和 [AGENTS.md](AGENTS.md)，然后在当前目录执行 `node scripts/lab.mjs start --json`。首次自动准备依赖，无须打包、解压或再建一层目录。

第一次说「先读 START_HERE.md，在当前目录开始测试工作」，换 AI 时打开**同一工作副本**说「接着上次的测试工作继续」。只给新母版无法接续旧任务。

即使复制时带上隐藏的 .git，已登记母版的副本仍可原地使用。副本会保留 Git 历史和远端配置，不要在其中提交、同步或推送。经授权的 PC Web 测试仅用 Ego。离线设计不需要先登录。

**V1.8.0 升级要点（基于 B03 300+ 步实测全面加固 & 内部环境轻量化简化）**：零新增第三方依赖（继续严守 `@cucumber/gherkin`、`ajv`、`yaml` 三依赖白名单）：
- **内部环境去脱敏摩擦，优先保障稳定性**：`capture` 截图默认直存原始 PNG（无需强制 Canvas 遮挡重绘），`walkthrough-record` 导入截图不再强制要求 `masked=true`，`task.schema.json` 支持 `evidence: raw | redacted`，截图文件名放宽支持下划线；同时对真实 Web/H5 确认 Bug 强制校验“至少附 1 张有效 PNG 或显式填写 `noScreenshotReason`”（API 测试无需截图）。
- **受控暴力探索与健康探针 4 项核心修复**：① 路径围栏升级为路径段边界匹配、`page.route` 升级为严格 `URL.origin` 同源校验（防兄弟路径/同前缀假域名绕过）；② 截图标签自动归一化并消除静默吞异常（落盘失败显式记账 `shotFailures`）；③ 健康探针按异常名称和原子故障类型独立生成签名（防同错拆多、异错折叠与组合误熔断），并落盘 `telemetry`（总步数/点击数/跳过危险控件数）；④ 跨批采用稳定签名 ID（`CHAOS-<sha6>`）+ 自动补记 `triage`/`reproduce` 事件（修复 `diff-reports` 错判持续项与 `insights` 统计归零）。
- **规划与组合引擎 3 项加固**：① `pairwise` 互斥约束全死锁（0 可达组合）直接报错拦截，杜绝 `100%` 虚报，YAML 别名报错精确提示；② `scaffold-plan --merge` 自动检出并汇报未对齐的旧 `trace.lines`（存在未对齐时保留旧 `plan-snapshots` 基线防冲毁）；③ 多 `.feature` 撞号同时点名冲突双方文件与非标准 `@标签`，`ingest` 透传 `intake_warning`，优化 `inspect-req` 待定词与 `lint-plan` 负向词表精度。
- **统计口径、API 契约与诊断体验全面齐备**：① 实测环境阻塞（`envBlocks`）独立计入 `totals.envBlocked`、`reports/INDEX.md` 与 `diff-reports`；② `project-report` 补全独立暴力探索附录与未规划模块列表，`INDEX.md` 收录对比文档并如实标注含图份数与幂等 `changed`；③ `api-run` 支持键序无关深度 `jsonEquals`、静态路径越界前置零残批拦截、安全红线留审计批不误改任务状态、及用例级显式 `isWrite: true`；④ 故障日志 `extractSafeFrame` 跳过 `config.mjs` 包装帧直指真实业务模块并补全 `classifyError`；⑤ 支持未评审 `handoff paused/resume`（严格维持 `reviewed: null`）、`plan` 直接回传 `design_digest`、`preflight` 显式输出 `write_authorized`、`lab list` 提示待补 `project.yaml` 入口。

**V1.7.0 能力延续**：S3 规划辅助与分析引擎（[plan-assist.mjs](src/plan-assist.mjs) + `inspect-req` / `scaffold-plan [--merge]` / `lint-plan` / `impact [--rebase-lines]` / `pairwise`）。

**V1.6.0 能力延续**：物理隔离、锁定严格只读的受控人格暴力探索引擎（[chaos.mjs](src/chaos.mjs) + `lab chaos-personas` / `lab chaos-check`）——四重只读/围栏/熔断/隔离护栏 + 4 类实用“瞎用”人格 + 最近 5 步自动最小回放定性。

**V1.5.0 & V1.4.0 能力延续**：独立接口测试（[api-runner.mjs](src/api-runner.mjs) + `lab api-run`）、轻量页面加载耗时基线与跨日劣化对比（[probes.mjs](src/probes.mjs)）、标准边界字典与 UI 健康探针（`lab boundaries --ui`）、长周期输入留痕（`lab ingest`）、按日自包含交付区 `reports/` 与极轻量诊断日志（`lab logs`）。

**V1.3.0 能力延续**：人类易读 8 要素差异与确认 Bug 报告体系（首屏专区、大白话预期/实际双栏对照、差异判定说明、确认 Bug 必填复现步骤与一键复制提单文本）；交互式单轮走查记录器（`walkthrough-start/record/finish`）与单轮阶段性报告（`report.mjs --single`）；测试环境显式受控写授权（`write_authorized`）及数据变动台账、多 `.feature` 原件聚合、`web`/`h5` 多端与跨模块项目总报告、正规框架反馈入口（`feedback`）及 B01/B02 全部引擎修复。

**运行记录与跨项目复盘**：每次执行在批次目录内生成 `events.jsonl` 和 `review.md`。执行前的准入、规划和补记单独保存在 `runs/activity/`。历史副本需要更新框架和适配后才能记录新动作，无法追补旧事件。

> 请按《运行复盘》读取我指定的测试工作区。找出重复异常、人工介入和复用瓶颈，分清项目问题与母版候选，列出证据和验证办法。只提交建议，等我确认再修改。

详见[运行复盘与隐私边界](运行复盘.md)。在本机用 `npm.cmd run insights` 汇总当前工作区，也可以逐个指定多个工作区路径。输出只写到调用方的 `insights/`。不上传、不调用模型、不自动改代码。

## 第一次使用

1. 在资源管理器复制干净的母版文件夹到新的业务位置，名称可改。不要剪切、创建快捷方式或覆盖旧工作区。打开直接包含 START_HERE.md 的目录。
2. 本机需有 Node.js 22+ 和 npm。让具备文件和终端权限的 AI 启动。首次安装按锁文件优先用缓存，缓存不足需联网。只读检查可运行 `node scripts/lab.mjs status --json`。
3. 在对话中提供需求或把脱敏文档放到副本的 `inbox/` 并指定文件。先给需求和验收依据即可，不必提供 Feature、源码、密码或测试地址。

> 读取 AGENTS.md，使用 Verification Lab 为新项目整理这份需求。只覆盖我指定的模块，先生成测试计划、用例清单及待确认事项。没有确认的预期不要推测。等我确认范围后再用 Ego 只读测试。只发现、复现和记录 Bug，不修复业务代码。全程不使用 agent-product。

提供测试环境后，由你在 Ego 人工登录。首次接入时，AI 需要按页面实测建立独立适配，并核对本次授权。已有适配和规则仍有效时，直接复用。换项目使用新标识，换需求使用新任务。历史登录和授权不会随母版迁移。

## 日常使用

| 目的 | 对 AI 说 |
|---|---|
| 新需求 | 只根据这份需求设计用例，区分待确认、待权限、待数据。给我评审后再执行。 |
| 实际测试 | 我确认本轮范围。用 Ego 和当前获准的测试身份执行只读用例，差异安全复现一次，给我截图、复现步骤和缺陷清单。 |
| 回归 | 复用指定项目和任务的已审脚本，核对版本和数据条件，保留新旧结果，不重写预期。 |
| 新系统 | 建立独立项目，只参考本次授权资料。不要沿用其他项目的地址、账号、权限或用例。 |

**结果与文件在哪里**
- **原始来料与变更留痕**：用户原始资料放 `inbox/<项目>/`（只读留底）；使用 `lab ingest` 录入或更新至 `projects/<项目>/requirements/`，旧版自动快照保存在 `projects/<项目>/requirements/_history/<任务>/`（附 `changelog.md`）。走查期临时未入证截图暂存 `.local/projects/<项目>/scratch-shots/`。
- **面向人的按日报告交付区（推荐对外分享与日常查看）**：总索引在 `reports/INDEX.md`；最新报告固定入口在 `reports/<项目>/latest/<任务>/`；按日历史归档在 `reports/<项目>/history/YYYY-MM-DD/`。每份报告均自带 `./assets/` 脱敏截图副本与 `plan.json`，整目录发给研发或产品绝不裂图。
- **底层机器账本区**：评审包在 `runs/s3-*/`；执行流水及原证在 `runs/trial-*/`；双轮/单轮原报告在 `runs/review-*/`；跨模块原报告在 `runs/project-<项目>-*/`；示例在 `runs/example-*/`（不计入实际项目）。
- **轻量使用与故障日志**：全命令脱敏统计在 `runs/activity/YYYY-MM.jsonl`；仅在发生报错时按需写入 `.local/logs/framework-errors-YYYY-MM.jsonl`（不含业务原文），用 `node scripts/lab.mjs logs` 一键查看。

[需求和规划流程](S3测试规划.md) · [项目配置及环境规范](项目接入.md) · [Web 任务样例](templates/web/task.md) · [用例设计样例](templates/web/plan.yaml)

## 维护与自检

**仅维护者**在全新 Git 母版首次启用整目录复制时运行一次 `node scripts/lab.mjs mark-master`。它将原目录的文件系统标识写入本机 `.git/verification-lab-master`，不写绝对路径，不随 Git 提交。同一卷内改名仍保护原件。直接复制时新目录标识不同，自动识别为工作副本。无 .git 的普通副本也能使用。未登记的仓库、链接工作树和标记异常的目录默认受保护。跨盘迁移母版后先核对模式。

以下业务命令在副本根目录执行。母版维护时可手动运行 `setup.cmd --quiet` 完成安装、自检和示例，日常使用无需这一步。

```powershell
# 列出已配置项目。新母版允许没有任何项目。
node scripts/lab.mjs list
# 用内置合成资料单独出包，不需要实际环境
node scripts/lab.mjs example
# 创建空白需求入口，或直接通过 ingest 从 inbox/ 录入并自动留存变更快照
node scripts/lab.mjs init myapp search
node scripts/lab.mjs ingest myapp search inbox/myapp/search.md --note "初始脱敏需求" --json
# 填写或更新需求正文后（可用 inspect-req 拆解长文档，scaffold-plan 铺骨架，lint-plan 一次全量体检）
node scripts/lab.mjs intake myapp search
node scripts/lab.mjs inspect-req myapp search
# AI 完成项目配置、任务和设计后（或先用 scaffold-plan [--merge] 生成/合入骨架）
node scripts/lab.mjs check myapp search
node scripts/lab.mjs scaffold-plan myapp search
node scripts/lab.mjs lint-plan myapp search
node scripts/lab.mjs plan myapp search
# 需求迭代变更时做规则级影响分析与行号平移，多条件组合用 pairwise 压缩
node scripts/lab.mjs impact myapp search
node scripts/lab.mjs pairwise inbox/myapp/factors.yaml --format gherkin
# 提供真实测试环境并另行绑定后
node scripts/lab.mjs preflight myapp search
# 单轮交互式页面走查（边看边测、实时落盘）与阶段性报告
node scripts/lab.mjs walkthrough-start myapp search 2026.01 --json
node scripts/lab.mjs walkthrough-record <trial目录名> <记录JSON文件路径> --json
node scripts/lab.mjs walkthrough-finish <trial目录名> complete --json
node scripts/report.mjs --single <trial目录名>
# 独立接口测试、边界字典与受控人格暴力探索只读预检
node scripts/lab.mjs api-run myapp holdings inbox/myapp/api-spec.json --build 2026.01 --json
node scripts/lab.mjs boundaries --ui
node scripts/lab.mjs chaos-personas
node scripts/lab.mjs chaos-check myapp search --json
# 长周期报告索引、跨日回归对比、跨模块总报告、轻量日志诊断与框架反馈
node scripts/lab.mjs index --json
node scripts/lab.mjs diff-reports <旧报告目录> <新报告目录>
node scripts/lab.mjs project-report myapp --json
node scripts/lab.mjs logs --errors
node scripts/lab.mjs feedback myapp search "报告阅读体验优化" --json
# 可选自检及白名单分发
npm.cmd test
npm.cmd run template
```

`intake` 只做资料索引和版本记录。语义分析和用例设计由 AI 完成。`plan` 校验已整理的设计并生成评审包。仅有标题、缺预期、来源变更或指定原件消失时须核实依据。上述命令均不连接目标系统。项目未绑定时 `preflight` 返回 2，不会自动放行。

Windows 再次打包时，`dist/v1-*/` 下生成全新 ZIP 及对应目录。只收录列明的框架、通用指引、协议、合成模板、离线自检和最小依赖清单。不会复制 `projects/`、`reports/`、`.local/`、`runs/`、`inbox/`、`node_modules/`、Git 历史或任意新增文件。业务内容只能放项目区域。修改通用文件后，分发前检查白名单内容。母版不含账号、登录态或任何已获准的真实环境。

## 给接入者的执行约定

- 账户、环境和来源精确绑定放在 `.local/projects/<项目>/`，授权资料留在指定位置。项目配置、任务、计划和适配放在 `projects/<项目>/`。涉及真实数据的资料不要提交或打包。建议保留可迁移的脱敏验收依据。
- 先在授权范围用 Ego 走查，确认实际入口、控件、页面状态、等待条件和查询语义。项目适配的入口接收当前 Ego 的 `page`。通过 [review 与 guarded](src/ego-read.mjs) 复核已审设计摘要、精确页面、静态资源和查询白名单。在项目侧提供 `env.doc`、`env.asset(url,type)`。有查询时还要提供同步 `env.decode({path,method,http,body})` 返回 `{ok,data}`。不得在通用层添加项目路径、状态码或资料。仅批准的安全 GET 静态脚本可作拦截对照。
- `guarded(page,env,work)` 仅保护受控页面期间可拦截的 HTTP(S) 请求。通过 `work({log,drain,until,responses})` 消费事件，使用条件等待，定期处理暂停的请求。在页面级保护不足、身份不明或无安全对照时停止，不能通过提交写操作试探。优先只读身份，禁止生产、支付和无人值守。
- 新项目用 [guardedTrial](src/ego-read.mjs) 自动管理批次、网络摘要、中断和复盘；人工辅助探索或单轮边看边测可使用 [walkthrough](src/walkthrough.mjs) 与 `walkthrough-start / record / finish` 命令行。使用回调提供的页面对象记录常用操作。已有 [batch](src/evidence.mjs) 适配仍支持原接口，需按[接入说明](运行复盘.md)补充操作和异常记录。记录脱敏的 `data.context`。用 `capture(page,label,mask)` 提供当前视口的遮挡框，先在本机核对脱敏。以 `record(id,ok,actual,metrics,shots,detail)` 逐条保存实测结果；存在差异或确认 Bug 时，必须通过 `detail` 写清所在页面、大白话预期与实际、为什么算差异的判定说明，确认 Bug 须补充前置条件与分步复现步骤并附有效脱敏 PNG 截图。不得把脚本、登录、超时或环境异常报成业务 Bug（应使用环境阻塞记录单列）。
- 双轮正式报告用 `node scripts/report.mjs 首轮批次目录名 复跑批次目录名` 生成 HTML、Markdown、JSON 和缺陷清单。`report` 严格校验两批为不同目录且不同 `events.jsonl` 批次 UUID、均已完整收尾（含完整计划用例且无缺图/损坏 PNG）、同项目同任务、同计划内容（仅 `project_name` 展示名变更除外）、同 `build` 标记、同样本来源模式。单轮交互走查阶段性报告用 `node scripts/report.mjs --single 批次目录名`，会醒目标注单轮未复跑边界。首轮与复跑都保留，未明确判定为确认 Bug 的差异默认保持待确认，无已知缺陷清单时不计算真实检出率。

## 能力边界

当前提供 Web / H5 页面的业务功能、边界、UI 交互健康与轻量加载耗时基线测试，以及基于 Node 22 原生 `fetch` 的受控独立 API 契约测试；支持在测试环境显式声明 `write_authorized: true` 并在报告中附《测试数据变动与还原台账》。母版**不做**高并发压力测试（请使用 k6/JMeter 等专项压测工具），不做脆弱的像素级截图 Diff，亦未内置原生手机真机驱动。内置示例及合成自检仅证明离线流程可运行。未连接实际系统时不得声明实际业务验证通过。
