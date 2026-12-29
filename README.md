# Verification Lab · V1.2 只读测试母版

**AI 先读 [START_HERE.md](START_HERE.md) 和 [AGENTS.md](AGENTS.md)**，在本目录运行 `node scripts/lab.mjs status --json`。无需历史对话。这个命令不安装依赖、不登录、不写文件。

把解压后的工作副本交给能读写文件、运行命令的 AI。第一次说「读取当前项目，开始测试工作」，换 AI 时打开**同一工作副本**说「接着上次的测试工作继续」。不自动读项目说明的工具可加一句「先读 START_HERE.md」。只给新母版无法接续旧任务。

Git 仓库用于维护。业务副本用 `npm.cmd run template` 生成的 ZIP 解压取得，保留项目和本地历史，勿把运行资料带回仓库。经授权的 PC Web 测试仅用 Ego，输出计划、带证据的结果和待复核差异，只找问题，不修复业务代码。

**V1.1 增加本地运行记录与跨项目复盘。** 每次执行在批次目录内生成 `events.jsonl` 和 `review.md`。执行前的准入、规划和补记单独保存在 `runs/activity/`。历史副本需要更新框架和适配后才能记录新动作，无法追补旧事件。

> 请按《运行复盘》读取我指定的测试工作区。找出重复异常、人工介入和复用瓶颈，分清项目问题与母版候选，列出证据和验证办法。只提交建议，等我确认再修改。

详见[运行复盘与隐私边界](运行复盘.md)。在本机用 `npm.cmd run insights` 汇总当前工作区，也可以逐个指定多个工作区路径。输出只写到调用方的 `insights/`。不上传、不调用模型、不自动改代码。

## 第一次使用

1. 原版 ZIP 留一份备份。将它解压到本机普通文件夹，打开其中的 `Verification-Lab`。一份工作区即可管理多个项目。
2. Windows 安装含 npm 的 Node.js 22 或更新版本，双击 `setup.cmd`。首次会按锁文件安装依赖，执行离线自检并输出一份虚构馆藏查询的评审示例。依赖未缓存时需联网。初始化不会登录业务系统，也不会安装浏览器。
3. 也可直接用 Codex 等 AI 打开该文件夹，交给它完成自检。提供需求和验收依据即可，不必提供 Feature、源码、密码或测试地址。

> 读取 AGENTS.md，使用 Verification Lab 为新项目整理这份需求。只覆盖我指定的模块，先生成测试计划、用例清单及待确认事项。没有确认的预期不要推测。等我确认范围后再用 Ego 只读测试。只发现、复现和记录 Bug，不修复业务代码。全程不使用 agent-product。

提供测试环境后，由你在 Ego 人工登录。首次接入时，AI 需要按页面实测建立独立适配，并核对本次授权。已有适配和规则仍有效时，直接复用。换项目使用新标识，换需求使用新任务。历史登录和授权不会随母版迁移。

## 日常使用

| 目的 | 对 AI 说 |
|---|---|
| 新需求 | 只根据这份需求设计用例，区分待确认、待权限、待数据。给我评审后再执行。 |
| 实际测试 | 我确认本轮范围。用 Ego 和当前获准的测试身份执行只读用例，差异安全复现一次，给我截图、复现步骤和缺陷清单。 |
| 回归 | 复用指定项目和任务的已审脚本，核对版本和数据条件，保留新旧结果，不重写预期。 |
| 新系统 | 建立独立项目，只参考本次授权资料。不要沿用其他项目的地址、账号、权限或用例。 |

**结果在哪里**　评审文件在 `runs/s3-*/`。执行观测及脱敏图片在 `runs/trial-*/`。两个可比较批次的报告在 `runs/review-*/`。相对链接依赖原目录，移动历史报告时保留相应批次。示例全部放在 `runs/example-*/`，不计入实际项目。

[需求和规划流程](S3测试规划.md) · [项目配置及环境规范](项目接入.md) · [Web 任务样例](templates/web/task.md) · [用例设计样例](templates/web/plan.yaml)

## 维护与自检

普通使用可交给 AI。以下命令在工程根目录执行。

```powershell
# 列出已配置项目。新母版允许没有任何项目。
node scripts/lab.mjs list
# 用内置合成资料单独出包，不需要实际环境
node scripts/lab.mjs example
# 创建空白需求入口，不会覆盖同名任务
node scripts/lab.mjs init myapp search
# 填写 projects/myapp/requirements/search.md 正文后
node scripts/lab.mjs intake myapp search
# AI 完成项目配置、任务和设计后
node scripts/lab.mjs check myapp search
node scripts/lab.mjs plan myapp search
# 提供真实测试环境并另行绑定后
node scripts/lab.mjs preflight myapp search
# 自检及重新生成空白母版
npm.cmd test
npm.cmd run template
```

`intake` 只做资料索引和版本记录。语义分析和用例设计由 AI 完成。`plan` 校验已整理的设计并生成评审包。仅有标题、缺预期、来源变更或指定原件消失时须核实依据。上述命令均不连接目标系统。项目未绑定时 `preflight` 返回 2，不会自动放行。

Windows 再次打包时，`dist/v1-*/` 下生成全新 ZIP 及对应目录。只收录列明的框架、通用指引、协议、合成模板、离线自检和最小依赖清单。不会复制 `projects/`、`.local/`、`runs/`、`node_modules/`、Git 历史或任意新增文件。业务内容只能放项目区域。修改通用文件后，分发前检查白名单内容。母版不含账号、登录态或任何已获准的真实环境。

## 给接入者的执行约定

- 账户、环境和来源精确绑定放在 `.local/projects/<项目>/`，授权资料留在指定位置。项目配置、任务、计划和适配放在 `projects/<项目>/`。涉及真实数据的资料不要提交或打包。建议保留可迁移的脱敏验收依据。
- 先在授权范围用 Ego 走查，确认实际入口、控件、页面状态、等待条件和查询语义。项目适配的入口接收当前 Ego 的 `page`。通过 [review 与 guarded](src/ego-read.mjs) 复核已审设计摘要、精确页面、静态资源和查询白名单。在项目侧提供 `env.doc`、`env.asset(url,type)`。有查询时还要提供同步 `env.decode({path,method,http,body})` 返回 `{ok,data}`。不得在通用层添加项目路径、状态码或资料。仅批准的安全 GET 静态脚本可作拦截对照。
- `guarded(page,env,work)` 仅保护受控页面期间可拦截的 HTTP(S) 请求。通过 `work({log,drain,until,responses})` 消费事件，使用条件等待，定期处理暂停的请求。在页面级保护不足、身份不明或无安全对照时停止，不能通过提交写操作试探。优先只读身份，禁止生产、支付和无人值守。
- 新项目用 [guardedTrial](src/ego-read.mjs) 自动管理批次、网络摘要、中断和复盘。使用回调提供的页面对象记录常用操作。已有 [batch](src/evidence.mjs) 适配仍支持原接口，需按[接入说明](运行复盘.md)补充操作和异常记录。记录脱敏的 `data.context`。用 `capture(page,label,mask)` 提供当前视口的遮挡框，先在本机核对脱敏。以 `record(id,ok,actual,metrics,shots)` 逐条保存实测结果。出现差异需附截图并人工复核。不得把脚本、登录或环境异常报成业务 Bug。
- 用 `node scripts/report.mjs 首轮批次目录名 复跑批次目录名` 生成 HTML、Markdown、JSON 和差异清单。只接受同设计、同构建标记的两批完整结果。仅传 `trial-...` 目录名。首轮与复跑都保留，差异不会自动确认为缺陷。无已知缺陷清单时不计算真实检出率。

## 能力边界

当前提供只读 Web 测试基础能力。每个新系统需单独完成受控浏览器接入及业务断言。协议可描述 API 或 H5，母版未内置通用 H5、独立 API 或真机执行器。内置示例仅证明离线流程可运行。未连接实际系统时不得声明实际业务验证通过。
