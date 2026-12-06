---
name: fif-oral
description: 在 FiF 口语训练系统（fifedu.com）里完成教师 AI 任务、自主学习、题库套题：听力按接口答案填涂、朗读/问答/口译/陈述用 TTS 注入麦克风提交。用户提到「FiF」「口语训练」「自主学习」「题库套题」「帮我做口语作业」时使用。
whenToUse: 用户要求完成 FiF 平台上的口语/听力练习、教师 AI 任务、自主学习套题，或询问进度、分数、为什么某关没做。
---

# FiF 口语任务执行手册

插件提供 `fif_*` 工具。默认按下面的顺序走，不要跳步。

## 一、开工前（30 秒）

1. `fif_doctor` —— 看三项：`tts.python` 不是"未找到"、`login.ok` 为 true、`browser.alive` 为 true。
   - `login.ok=false` 且 `login.hasCredentials=true`：直接 `fif_run` 会自动重登，不用管。
   - `login.hasCredentials=false`：向用户要账号密码，`fif_login {user,pass}`，或让用户在 `fif_open` 弹出的窗口里登录。
2. `fif_tasks` —— 有进行中的教师任务就直接读任务；没有就转题库/自主学习。

## 二、三种活怎么接

### A. 教师 AI 任务
```
fif_tasks                 # 拿 taskId、complete、endTime
fif_task {taskId}         # 看单元/关卡/题型/分数
fif_run {taskId}          # 或省略 taskId 跑全部进行中任务
fif_status                # 轮询进度
```

### B. 自主学习里已加入的套题
```
fif_bank                  # 返回 selfStudy：已加入自主学习的 unit 列表
fif_unit {unitId}         # 看关卡与将读的文本
fif_run {unitId}
```

### C. 题库套题（用户说"随便找 N 套做一下"）
```
fif_bank                                  # 分类（数量随账号权限变化，以接口返回为准）
fif_bank {typeId}                         # 分类下的书与卷
fif_bank {volumeId}                       # 卷下的套题 unit 列表与套数
fif_plan {prepare:true, volumeId:"..."}   # 先预览：总共多少关、哪些已达标会被跳过
fif_run {unitIds:[...]}                   # 批量；或 fif_run {volumeId} 整卷
```
不要凭记忆断言"某卷有 20 套"——套数、关卡数、题型都可能因学校权限或平台更新而变，一律先查接口。
耗时按每套 5 关约 8–12 分钟估算；超过 30 关要提前告诉用户预计时长。

## 三、判读结果

`fif_status.runner` 里：
- `plan` 是本次计划摘要：`units` / `levels` / `done` / `running` / `pending` / `failed` / `skipped` / `currentUnit` / `currentLevel`；
- `fif_plan` 看每关明细（`fif_plan {status:"pending"}` 只看还没跑的，`{status:"failed"}` 只看失败的，`{unitFilter:"..."}` 只看某套）；
- `done` / `failed` / `skipped` / `avgScore` 是结果汇总；
- `results[]` 每项有 `total`（总分）、`scoreText`（成绩单原文，含发音/语义分项）、`recorded.size`（录到的字节数）。
- 口语题的评分维度是 **发音 + 语义**：`语义`低说明读的内容不对（读了中文、或读了别的角色的台词），不是发音问题。
- 单关 `total < 60` 且 `语义 < 50` → 该题型的取文本逻辑没适配，跑 `fif_probe {unitId, levelId}` 看页面和 `levelInfo` 的真实结构，再改 `lib/fif.js` 的 `extractReadSegments`。

## 四、必踩的坑（已内置对策，别重复踩）

| 现象 | 原因 | 现在的对策 |
|---|---|---|
| 工具报 `value is not lossless JSON` | 返回值里有 `undefined` 属性 | `toJsonSafe` 统一处理，别在工具里直接返回含 undefined 的对象 |
| `fif_open` 说 hasToken 但接口全断 | 主站 CAS 是 session cookie，Chrome 一关就没；localStorage 的 token 是持久的 | `session.ensureLogin()` 自动用配置凭据重登；`fif_run` 每关前 `keepAlive()` |
| 口译题整关跳过、`文本段=0` | `qcontent.sample` 的角色名和 `questions[].photo` 对不上 | `extractReadSegments` 兜底用全部角色，并把纯中文结果换成英文候选 |
| 陈述/口译题录音只有十几秒、语义 14 分 | 点「开始挑战」后有 60–90 秒准备期，此时页面不调 getUserMedia | 先 `waitGum` 等录音真正开始（最多 `prepareTimeoutMs`）再等播放 |
| 每关都要多等 150 秒 | 点击后才取 gum 基线，把点击瞬间那次 getUserMedia 算进基线 | 基线在点击**之前**取（已修） |
| 问答对话（Part 2-2）、陈述（Part 4）恒 0 分 | 2026-12 改版后这两类先弹 Tips，跳过提示后页面复用试音流、不再重新录音 | **已默认自动跳过**（`autoSkipPattern` 内置 `Part\s*2-2|Part\s*4|Presentation`），不用手动传参；想强行试加 `skipPattern:""` |
| `fif_direct` 提交后返回「检测到异常行为」 | 平台风控在服务端判定，不看 resultJson 字段/提交延迟/音频格式 | 直提链路本身通（上传+提交都成功），但风控过不去；只当诊断用，别当常规路径 |
| 日志出现「第 N 段没有等到播放完成」但仍出分 | 播放检测轮询没抓到，不影响提交 | 只当 warn，不要据此判定失败 |
| 关卡失败但看不出原因 | 录音关卡会带 `errorCode` | `gum-timeout`（没等到麦克风）/ `no-scoreboard`（成绩单没解析）/ `record-not-finished`（没录完）/ `direct-blocked`（直提被风控拦）；前三种会自动重试一次 |
| 跑口译/对话类很慢 | TTS 原来逐句串行 | 已改成默认 3 路并发合成，句数越多提升越明显 |
| edge-tts 合成 403 | 旧版 Sec-MS-GEC token 失效 | `fif_doctor` 报版本；`pip install -U edge-tts` 后重跑，插件会自动回退 SAPI |
| 跑一半 401 | JWT 约 2 小时过期 | `keepAlive` 提前 10 分钟重登 |
| 中途断了要重跑 | — | 进度写在 `<dataDir>/progress.json`，重跑自动跳过已完成关卡；要全部重做用 `fif_progress {reset:true}` |

## 五、收尾

- 跑完把每个 unit 的分数、总分、失败关卡列给用户；失败的说明原因和下一步。
- 浏览器不关会占着 profile 锁，用户说"关掉"时 `fif_close`。
- 长期挂机：`fif_status` 可以随时查；`fif_stop` 在当前关卡结束后退出。

## 六、改版了怎么办

1. `fif_probe {unitId, levelId, screenshot:true}` 拿真实 DOM 与接口内容；
2. `fif_api` 直接打接口看返回结构（`stuUnitInfo`、`getLevelInfo`、`xltk/unit` 等）；
3. `fif_eval "performance.getEntriesByType('resource').map(e=>e.name)"` 反查页面调了哪些接口；
4. 改 `lib/fif.js`（取文本/题型）或 `lib/ui.js`（选择器），`node --check` 后热重载：`plugin_manager set_plugin include:fif-oral-pro false` → `true`（会关浏览器，需重新登录）。
