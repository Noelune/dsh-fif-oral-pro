# dsh-fif-oral-pro

DeepSeek Harness 插件：**FiF 口语训练系统（fifedu.com）自动化助手**。
把「教师 AI 任务」「自主学习」「题库套题」三种活统一成一套工具——听力按接口答案一次填对，
朗读 / 问答 / 口译 / 陈述用 TTS 注入麦克风逐段提交，跑批有断点续跑，登录掉了自动重登。

> 基于社区插件 `Piggywu981/dsh-fif-oral` 的实测经验重写：修掉了原版会直接报错的两处 bug，
> 补齐自主学习与题库、口译/陈述题型适配、批量与断点续跑，并把执行手册做成随包分发的 skill。

## 特性

- **三类入口**：教师 AI 任务、自主学习里已加入的套题、题库整卷/指定套题。
- **听力**：接口直接返回 `right_answer`，按题点选后一次提交。
- **口语**：edge-tts 合成 → 注入 `getUserMedia` 冒充麦克风 → 逐段录音提交；不装虚拟声卡、不需要 ffmpeg。
- **动态计划**：每次启动先把「要跑什么」解析成计划（`fif_plan`），运行中每关状态实时更新
  （`pending / running / done / failed / skipped`），「正在跑 / 要跑 / 跑过」都能查。
- **断点续跑**：进度写 `progress.json`，重跑自动跳过已完成关卡。
- **自动登录**：主站 CAS 是 session cookie，浏览器一关就失效；插件会用配置的账号密码自动重登，
  并在 token 快过期前主动续期。
- **可配置一切**：按钮文案、选择器、题型关键词、接口地址全部走配置，平台改版时改配置不改代码。

## 安装

标准 DSH bundle（`package.json` → `dsh.bundle.patch` → `cordis.patch.yml`）。

```text
# 对话里让 Agent 调用：
plugin_manager install_bundle  target=<本仓库绝对路径>
# 或界面：Plugins > Add plugin > 选择本目录
```

装完在 **Plugins** 里确认 `dsh-fif-oral-pro` 已启用；新会话应出现 `fif_*` 工具和 `fif-oral` skill。

> 与社区版 `dsh-fif-oral` 的工具名完全同名（`fif_status` 等）。同时启用会报
> `tool "fif_status" is already registered`，请先禁用旧插件。

## 配置

改 profile 的 `cordis.patch.yml` 里 `id: fif-oral-pro` 的 `config`（或用同 id 覆盖）：

```yaml
- id: fif-oral-pro
  name: dsh-fif-oral-pro
  config:
    browser:
      channel: auto          # auto | chrome | msedge | chromium
      headless: false        # 首次登录要看窗口
      profileDir: ""         # 默认 <dataDir>/profile
    tts:
      engine: edge           # edge | sapi
      voice: en-US-AriaNeural
      rate: "+0%"
      pythonPath: python     # 也可 ["python","python3","py"]
    dataDir: ""              # 默认 ~/.dsh/fif-oral-pro
    targetScore: 60          # 关卡分数 ≥ 它则跳过
    maxLevels: 0             # 0 = 不限制
    resume: true             # 断点续跑
    autoLogin: true          # 登录掉了自动重登
    credentials:
      user: ""               # 留空读环境变量 FIF_USER
      pass: ""               # 留空读环境变量 FIF_PASS
    prepareTimeoutMs: 150000 # 口译/陈述题等准备期上限
    playGraceMs: 60000       # 播放阶段额外等待
    playStuckMs: 30000       # 播放多久没进展判定卡死
    bankPageSize: 200        # 题库接口每页条数
    # 平台改版时改这三段即可，不用动代码
    ui:
      startButtons: ["开始挑战", "开始答题", "开始录音", "开始"]
      stopButtons: ["结束录音", "停止录音", "结束答题", "完成录音"]
      submitButtons: ["完成", "提交", "交卷", "确定"]
      passageHints: ["短文朗读", "全文朗读", "篇章朗读", "段落朗读"]
      listeningContainer: ".ti_container"
      listeningOption: ".van-radio"
      loginUser: 'input[name="user"]'
      loginPass: 'input[name="pass"]'
      loginButton: "登录"
      appEntry: "FiF口语训练系统"
    rules:
      listeningName: "听力|听音|listen"
      readingName: "朗读|跟读|read|review|interpret|presentation|question|answer|part"
    api: {}                  # 逐项覆盖接口地址，键名见 lib/fif.js 的 BASE_API
```

凭据优先级：`config.credentials` > 环境变量 `FIF_USER` / `FIF_PASS`。
**本仓库不包含任何账号、密码、学校 id、题库 id**；用自己的本地 profile 覆盖或环境变量提供。

## 工具

| 工具 | 作用 |
|---|---|
| `fif_status` | 浏览器/登录态/runner 状态（含 plan 摘要、done/failed/skipped/avgScore）/日志 |
| `fif_doctor` | 体检：浏览器、edge-tts 版本、登录、凭据是否就绪、数据目录 |
| `fif_open` / `fif_close` | 打开/关闭持久化浏览器 |
| `fif_login` | 账号密码登录（省略参数用配置值） |
| `fif_tasks` / `fif_task` | 教师任务列表 / 任务结构 |
| `fif_bank` | 题库三层浏览：分类 → 书卷 → 套题；同时返回已加入自主学习的 unit |
| `fif_unit` | 一套题的关卡结构（题型、showtype、分数、将朗读的文本预览） |
| `fif_plan` | 看计划与每关状态；`prepare:true` 只预览"要跑什么"不执行 |
| `fif_run` | 后台执行：`taskId` / `unitId` / `unitIds` / `volumeId`，`mode=all\|listening\|reading` |
| `fif_stop` | 当前关卡结束后停止 |
| `fif_progress` | 查看/清空断点续跑进度 |
| `fif_probe` | 打开关卡页 dump DOM 与接口内容（改版排查） |
| `fif_log` / `fif_voices` | 日志 / 英文音色 |
| `fif_api` / `fif_eval` | 登录态下打任意接口 / 在页面里跑 JS（探测用） |

## 典型流程

```text
fif_doctor                     # 体检
fif_tasks                      # 有教师任务就直接跑
fif_bank                       # 否则看题库分类 / 已加入自主学习的套题
fif_bank {typeId}              # 分类下的书与卷
fif_bank {volumeId}            # 卷下的套题列表
fif_plan {prepare:true, volumeId:"..."}   # 预览要跑多少关、哪些会被跳过
fif_run  {volumeId:"..."}      # 开跑（后台）
fif_status                     # 轮询进度与平均分
fif_plan                       # 看每关状态；fif_plan {status:"failed"} 只看失败
```

## 内置 skill

`skills/fif-oral.md` 会在插件加载时通过 `ctx.skills.register()` 注册成 `fif-oral` skill，
包含触发词、标准流程、判分口径（发音 + 语义）、常见坑对照表和改版排查步骤。
装上插件后，模型处理 FiF 相关任务时会自动加载它。

## 已修复的已知问题

1. `value is not lossless JSON`：DSH 要求工具返回值无损 JSON，含 `undefined` 属性会整调用失败。
2. `fif_open {page:"h5"}` 抛 `H5_URL is not defined`（原版漏了 import）。
3. 自主学习 / 题库不支持 → 补 `xltk` 系列接口与 `selfTaskInfo`、`task/add`。
4. 口译题取到 0 段文本 → `sample` 与 `photo` 不匹配时兜底全部角色，并把纯中文换成英文候选。
5. 陈述/口译题录音被截成十几秒 → 先等 `getUserMedia` 真正触发再等播放。
6. 整段朗读多段只读到第一段（完整度个位数）→ 无角色分组的多段合并成一条。
7. 跑到一半 401 → 自动重登 + 提前续期。
8. 中断要全部重来 → 进度落盘 + 断点续跑。
9. SAPI 长句估不出时长 → 解析 wav 头计算时长。

## 限制

- 只覆盖 AI 任务/题库里的**听力**与**口语录音**题型；纯文本问答、拖拽连线等未覆盖。
- **2026-12 平台改版后的两类题暂不支持**：对话应答（Part 2-2）和陈述题（Part 4）在点「开始挑战」后
  会先弹 Tips 提示页；跳过提示后页面复用"试音"那次的麦克风流、不再重新申请录音，注入的音频录不进去，
  平台判 0 分。**这类关卡现在默认自动跳过**（内置规则 `Part\s*2-2|Part\s*4|Presentation`，见 `autoSkipPattern`），
  不需要每次手动传参；想恢复尝试用 `fif_run {skipPattern:""}` 关掉自动跳过。
  朗读（Part 1）、问答（Part 2-1）、口译（Part 3）不受影响，实测 93–100 分。
- 平台改版会破坏选择器：用 `fif_probe` + `fif_api` 重新抓结构，改 `config.ui` 或 `lib/fif.js`。
- 浏览器由插件进程托管，插件热重载会关闭它；`autoLogin` 会兜住重新登录。

## 安全

- `<dataDir>/profile/` 是 Chrome 持久化配置，**内含登录态 Cookie**，不要外传或提交（`.gitignore` 已排除 `profile/`、`data/`、`work/`）。
- 凭据只放插件配置（`cordis.patch.yml` 的 `credentials` 或环境变量 `FIF_USER` / `FIF_PASS`），仓库里不含任何真实账号。
- 日志写入前统一过 `redact()`：`Bearer` 令牌、`password` / `accessKeySecret` / `securityToken` 这类字段值会被替换成 `***`。
- `fif_api` / `fif_eval` 是调试工具，能直接调接口、在页面上下文执行 JS；只在自己的账号上用，返回值里若出现令牌不要贴到公开渠道。

## 直提通道（实验性，`fif_direct`）

平台改版后陈述/对话类会卡在页面录音器上，所以试过一条绕开页面的通道。**两次都没打通**：

1. **音频 + recordPath 版**：TTS → ffmpeg 转 16k WAV → OSS（STS + V1 签名）→ 提交 `recordPath`/`audioDuration`。
   OSS 上传与提交接口本身都通，但平台风控固定回「检测到异常行为，本次作答成绩无效」。
2. **前端算分版**（照 netlog 抓到的真实提交体改成 `accuracy`/`fluency`/`complete`/`score`/`ansDetail`，不带音频）：
   提交返回 `status:1 "空数组,上传成功"`，但 `levelScore` 不变——实测拿 Part 1 报 60 分，
   接口回查仍是 95，说明服务端把 `resultJson` 当空数组处理，条目被静默丢弃。

推测服务端对结果集有"本次挑战会话"校验（页面提交时刚录完音，服务端有对应会话记录），凭空提交会被丢弃。
因此 `fif_direct` 只保留作诊断用途（能直接看服务端返回），不作为完成路径；这两类题仍建议用 `skipPattern` 跳过。

## 性能

单关耗时从早期版本约 4 分钟降到 **1.5 分钟左右**：

- 修复了一个 baseline bug——点击「开始挑战」后才取 `gumCalls` 基线，会把点击瞬间那次 getUserMedia
  算进基线，导致每关白等 150 秒超时；现在基线在点击前取。
- 关卡页打开后的固定等待从 4 秒降到 1.8 秒（后续步骤自带重试）。
- 成绩单等待上限从 150 秒降到 90 秒。
- 已达标 / 命中跳过规则 / 进度里已完成的三类关卡直接跳过，不计入 `maxLevels`。
- **同类题型连续失败 2 次就本轮自动跳过**，不会在已知跑不通的题型（例如改版后的 Part 4）上反复耗时间。
- `fif_status` 只回最近 10 条结果、成绩单原文截断到 200 字；失败关卡附带 `netlog`（抓到的提交类请求），便于诊断。
- **关卡页复用**：整个批次共用一个 tab，每关只做 `goto`，省掉反复新建/销毁页面的开销。
- **接口自动重试**：网络抖动与 5xx 重试 2 次（700ms/1400ms 退避），4xx 业务错误不重试，避免把偶发抖动放大成整关失败。
- `fif_status` 的 plan 摘要带 `percent` 与 `etaMs`（按已执行关卡的平均耗时估算剩余时间），外加一行中文 `summaryText`。
- **TTS 多句并发合成**（默认 3 路），口译/对话类一关十几句时明显更快；每句缓存 key 独立，不会互相覆盖。
- **失败原因结构化**：录音关卡失败会带 `errorCode`（`gum-timeout` / `no-scoreboard` / `record-not-finished` / `direct-blocked`），
  runner 只在可恢复的失败上重试一次（`direct-blocked` 是风控拦截，重试没意义直接跳过）。
- `fif_doctor` 额外检查 ffmpeg（`fif_direct` 转 WAV 用）并回显当前生效的 `skipPattern`。

## 依赖

| 依赖 | 必需 | 说明 |
|---|---|---|
| Node 20+ | 是 | DSH 自带运行时 |
| `playwright-core` | 是 | 随插件安装；link 安装时插件会自动回退到 profile 里的副本 |
| Chrome / Edge | 是 | `channel: auto` 按 chrome → msedge → 内置 chromium 探测 |
| Python 3 + `edge-tts` ≥ 7.4 | 推荐 | 缺失或 403 时自动回退 Windows SAPI |
| ffmpeg | 否 | 音频解码在浏览器里做 |

## 目录

```
index.js            组装 + 注册 skill
lib/config.js       配置归一化（ui / rules / api 可覆盖）
lib/browser.js      持久化浏览器 / 登录态读取 / 跨域请求 / 麦克风注入通道
lib/session.js      登录与自动重登、token 续期
lib/fif.js          接口客户端 + 题型判定 + 朗读文本提取
lib/ui.js           关卡页操作（tab/按钮/快照）
lib/tts.js          edge-tts / SAPI + 磁盘缓存 + 体检
lib/reading.js      录音题 solver
lib/listening.js    听力题 solver
lib/runner.js       计划 / 进度 / 断点续跑 / 批量编排
lib/tools.js        工具注册（全部走 toJsonSafe）
lib/mic-inject.js   页面内麦克风替身
skills/fif-oral.md  随包分发的执行手册
```

## 许可

MIT
