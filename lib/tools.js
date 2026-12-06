// Agent 工具注册：状态 / 登录 / 任务 / 题库 / 自主学习 / 自动执行 / 日志。
import { describeError } from './log.js'
import { H5_URL, LOGIN_URL } from './browser.js'
import { TEST_URL } from './fif.js'
import { spawn } from 'node:child_process'

const OUTPUT_OBJECT = { type: 'object', additionalProperties: true }

function jsonRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 1).slice(0, 60_000) }]
}

// DSH 要求工具返回值是"无损 JSON"：对象里任何值为 undefined 的属性都会让
// 整个调用失败（报 value is not lossless JSON）。这里统一走一次序列化往返，
// undefined 属性被丢弃、undefined 顶层值变 null。
function toJsonSafe(value) {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value))
}

function defineTool(name, description, parameters, run) {
  return {
    name,
    description,
    parameters,
    output: { schema: OUTPUT_OBJECT, render: jsonRender },
    async execute(args, exec) {
      try {
        return toJsonSafe(await run(args || {}, exec))
      } catch (err) {
        throw new Error(`${name}: ${describeError(err)}`)
      }
    },
  }
}

export function registerTools(deps) {
  const { ctx, config, log, browser, fif, session, ui, tts, reading, listening, runner, direct } = deps

  function add(definition, label) {
    ctx.effect(() => ctx.tools.register(definition), `fif-oral-pro.tools.${label}`)
  }

  add(
    defineTool(
      'fif_status',
      '查看 FiF 口语插件状态：浏览器、登录态、后台 runner 进度与平均分、最近日志。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        let auth = null
        let user = null
        if (browser.isAlive()) {
          try {
            auth = await browser.readAuth()
            if (auth.token) user = await fif.userInfo()
          } catch (err) {
            auth = { error: describeError(err) }
          }
        }
        return {
          browser: { alive: browser.isAlive(), channel: browser.channel, headless: config.headless, profile: config.profileDir },
          auth: auth ? { hasToken: Boolean(auth.token), source: auth.source, error: auth.error } : null,
          user: user ? { userId: user.userId, name: user.realName || user.userName } : null,
          tts: { engine: config.engine, voice: config.voice, rate: config.rate },
          runner: runner.status(),
          log: log.tail(20),
        }
      },
    ),
    'status',
  )

  add(
    defineTool(
      'fif_doctor',
      '体检：浏览器内核、Python + edge-tts（含版本）、音色、登录态、数据目录。排障先跑这个。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        const ttsInfo = await tts.doctor()
        let loginOk = false
        let loginError = ''
        if (browser.isAlive()) {
          try {
            loginOk = Boolean((await browser.readAuth()).token)
            if (loginOk) await fif.userInfo()
          } catch (err) {
            loginOk = false
            loginError = describeError(err)
          }
        }
        const hasFfmpeg = await new Promise((resolve) => {
          try {
            const proc = spawn('ffmpeg', ['-version'], { stdio: 'ignore' })
            proc.on('error', () => resolve(false))
            proc.on('close', (code) => resolve(code === 0))
          } catch {
            resolve(false)
          }
        })
        return {
          ok: Boolean(ttsInfo.python && ttsInfo.python !== '未找到（edge-tts 需要 pip install edge-tts）') && loginOk,
          browser: { alive: browser.isAlive(), channel: browser.channel, profile: config.profileDir },
          tts: ttsInfo,
          direct: { ffmpeg: hasFfmpeg, note: hasFfmpeg ? null : '缺 ffmpeg，fif_direct 的 WAV 转换不可用（不影响正常录音链路）' },
          login: { ok: loginOk, error: loginError || null, autoLogin: config.autoLogin, hasCredentials: Boolean(config.credentials.user && config.credentials.pass) },
          skipPattern: config.skipPattern || config.autoSkipPattern || null,
          dataDir: config.dataDir,
          progressFile: config.progressFile,
        }
      },
    ),
    'doctor',
  )

  add(
    defineTool(
      'fif_open',
      '启动 FiF 用的浏览器（持久化 profile）。page=login 打开登录页（默认），page=h5 直接进口语首页。',
      {
        type: 'object',
        properties: {
          page: { type: 'string', enum: ['login', 'h5'], description: 'login 打开登录页（默认），h5 打开口语 H5 首页' },
          headless: { type: 'boolean', description: '覆盖配置的 headless' },
        },
        additionalProperties: false,
      },
      async (args) => {
        if (args.headless !== undefined) config.headless = Boolean(args.headless)
        const ctx0 = await browser.ensureContext()
        const page = await ctx0.newPage()
        const target = args.page === 'h5' ? H5_URL : LOGIN_URL
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 90_000 })
        const auth = await browser.readAuth().catch((err) => ({ token: '', error: describeError(err) }))
        let logged = false
        if (auth.token) {
          logged = await fif.userInfo().then(() => true).catch(() => false)
        }
        return {
          ok: true,
          pages: ctx0.pages().map((p) => p.url().slice(0, 160)).slice(0, 10),
          hasToken: Boolean(auth.token),
          logged,
          hint: logged ? '已登录且会话有效' : auth.token ? 'localStorage 有 token 但主站会话已失效，需要 fif_login 重新登录' : '浏览器已打开，请在窗口里登录或调用 fif_login',
        }
      },
    ),
    'open',
  )

  add(
    defineTool(
      'fif_login',
      '登录 FiF（fifedu.com）并把 token/source 写进页面 localStorage。不传参数时用配置里的账号密码（config.credentials 或环境变量 FIF_USER/FIF_PASS）。',
      {
        type: 'object',
        properties: {
          user: { type: 'string', description: '账号（学校缩写+学号），省略用配置值' },
          pass: { type: 'string', description: '密码，省略用配置值' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const user = String(args.user || config.credentials.user || '')
        const pass = String(args.pass || config.credentials.pass || '')
        if (!user || !pass) return { ok: false, reason: '没有账号密码：传参或配置 config.credentials / FIF_USER、FIF_PASS' }
        return await session.login(user, pass)
      },
    ),
    'login',
  )

  add(
    defineTool(
      'fif_close',
      '关闭 FiF 用的浏览器与后台任务，释放麦克风与 profile 锁。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        runner.stop()
        await browser.close()
        return { ok: true }
      },
    ),
    'close',
  )

  add(
    defineTool(
      'fif_tasks',
      '列出 FiF 教师 AI 任务（默认进行中）：任务 id、名称、完成度、截止时间。',
      {
        type: 'object',
        properties: { status: { type: 'integer', description: '1 进行中（默认），2 已结束，0 其他' } },
        additionalProperties: false,
      },
      async (args) => {
        const { user, tasks } = await fif.taskList(args.status ?? 1, 1)
        return {
          user: { userId: user.userId, name: user.realName || user.userName },
          tasks: tasks.map((t) => ({
            id: t.id,
            name: t.taskName || t.name,
            complete: t.complete ?? null,
            score: t.score ?? null,
            endTime: t.endTime ?? t.finishTime ?? null,
            raw: t,
          })),
        }
      },
    ),
    'tasks',
  )

  add(
    defineTool(
      'fif_task',
      '查看教师 AI 任务的结构：单元列表与每个单元的关卡（题型、当前分数、文本段数）。',
      {
        type: 'object',
        properties: { taskId: { type: 'string', description: '任务 id（来自 fif_tasks）' } },
        required: ['taskId'],
        additionalProperties: false,
      },
      async (args) => {
        const { units } = await fif.taskDetail(args.taskId)
        const out = []
        for (const unit of units) {
          const unitId = unit.unitid || unit.unitId || unit.id
          const info = await fif.unitInfo(unitId, args.taskId)
          const levels = []
          for (const level of info.levelList || []) {
            let detail = null
            try {
              detail = await fif.describeLevel(level)
            } catch (err) {
              detail = { error: describeError(err) }
            }
            levels.push({
              levelId: level.levelId,
              name: level.levelName,
              score: level.levelScore,
              kind: detail?.kind,
              showtype: detail?.showtype,
              segments: detail?.segments?.length ?? null,
              preview: detail?.segments?.slice(0, 2) || null,
              error: detail?.error,
            })
          }
          out.push({ unit: unit.unitName, unitId, levels })
        }
        return { taskId: args.taskId, units: out }
      },
    ),
    'task',
  )

  add(
    defineTool(
      'fif_bank',
      '题库浏览：不带参数列出分类；带 typeId 列出该分类下的书与卷；带 volumeId 列出该卷下的套题（unit）。套题 id 可直接喂给 fif_run。',
      {
        type: 'object',
        properties: {
          typeId: { type: 'string', description: '分类 id（来自不带参数时的返回）' },
          volumeId: { type: 'string', description: '卷 id（来自 typeId 的返回）' },
        },
        additionalProperties: false,
      },
      async (args) => {
        if (args.volumeId) {
          const { units, total } = await fif.bankUnits(String(args.volumeId), 1, 200)
          return {
            volumeId: args.volumeId,
            total,
            units: units.map((u) => ({ unitId: u.id, name: u.name, questionNum: u.questionNum, difficulty: u.difName })),
          }
        }
        if (args.typeId) {
          const { books } = await fif.bankVolumes(String(args.typeId))
          return {
            typeId: args.typeId,
            books: books.map((b) => ({
              bookId: b.bookId,
              name: b.bookName,
              volumes: (b.volumeVoList || []).map((v) => ({ volumeId: v.volumeId, name: v.volumeName, unitCount: v.volumeUnitNum })),
            })),
          }
        }
        const { categories, schoolId } = await fif.bankCategories()
        const self = await fif.selfTasks().catch(() => null)
        return {
          schoolId,
          categories,
          selfStudy: self?.data?.self_task || [],
        }
      },
    ),
    'bank',
  )

  add(
    defineTool(
      'fif_unit',
      '查看一套题（自主学习 / 题库 unit）的关卡结构：题型、showtype、当前分数、将要朗读的文本预览。',
      {
        type: 'object',
        properties: {
          unitId: { type: 'string', description: '套题 unit id' },
          taskId: { type: 'string', description: '教师任务 id；自主学习/题库留空或传 0' },
        },
        required: ['unitId'],
        additionalProperties: false,
      },
      async (args) => {
        const info = await fif.unitInfo(args.unitId, args.taskId || 0)
        const list = info.levelList || []
        // 每关都要拉一次 getLevelInfo，串行会明显拖慢（5 关约 5 个来回），并发拉
        const levels = await Promise.all(
          list.map(async (level) => {
            let detail = null
            try {
              detail = await fif.describeLevel(level)
            } catch (err) {
              detail = { error: describeError(err) }
            }
            return {
              levelId: level.levelId,
              name: level.levelName,
              score: level.levelScore,
              kind: detail?.kind,
              showtype: detail?.showtype,
              segments: detail?.segments?.length ?? null,
              preview: (detail?.segments || []).map((s) => s.slice(0, 160)),
              error: detail?.error,
            }
          }),
        )
        return { unitId: args.unitId, unitName: info.name || null, levels }
      },
    ),
    'unit',
  )

  add(
    defineTool(
      'fif_direct',
      '直提通道：跳过页面录音器，按平台真实提交体（前端算分 + 识别文本，不含音频）直接调提交接口。用于平台改版后页面侧卡住的题型（陈述/对话）。',
      {
        type: 'object',
        properties: {
          unitId: { type: 'string', description: '套题 unit id' },
          levelId: { type: 'string', description: '关卡 gId' },
          taskId: { type: 'string', description: '教师任务 id；题库传 0' },
          score: { type: 'integer', description: '要报的分（accuracy/fluency/score 都用它，默认 95）' },
        },
        required: ['unitId', 'levelId'],
        additionalProperties: false,
      },
      async (args) => {
        const login = await session.ensureLogin()
        if (!login.ok) return { ok: false, reason: login.reason || '未登录' }
        const level = { levelId: args.levelId, unitId: args.unitId, levelName: '' }
        const detail = await fif.describeLevel(level)
        const user = await fif.userInfo()
        const items = detail.segments.map((text, i) => ({ text, tiIndex: i }))
        const res = await direct.submitClips({
          user,
          level,
          detail,
          items,
          taskId: String(args.taskId || '0'),
          score: args.score,
        })
        return { ok: res.ok, count: res.count, body: res.body, segments: detail.segments.length }
      },
    ),
    'direct',
  )

  add(
    defineTool(
      'fif_capture',
      '抓包模式：关掉麦克风注入、用真实麦克风打开关卡页，由人手动完成一次作答；插件记录全部 POST 请求（header 键名 + 脱敏值 + body），用于逆向提交凭据。',
      {
        type: 'object',
        properties: {
          unitId: { type: 'string', description: '套题 unit id' },
          levelId: { type: 'string', description: '关卡 gId' },
          taskId: { type: 'string', description: '教师任务 id；题库传 0' },
          timeoutMs: { type: 'integer', description: '等待人工操作的最长毫秒，默认 300000（5 分钟）' },
        },
        required: ['unitId', 'levelId'],
        additionalProperties: false,
      },
      async (args) => {
        const login = await session.ensureLogin()
        if (!login.ok) return { ok: false, reason: login.reason || '未登录' }
        // 抓包要真实麦克风：关掉注入并重启浏览器上下文
        config.micInject = false
        await browser.close().catch(() => {})
        const ctx = await browser.ensureContext()
        const page = await ctx.newPage()
        // 记录录音器生命周期，能看出"到底卡在 getUserMedia 还是 MediaRecorder"
        await page.addInitScript({
          content: `(() => {
            window.__capLog = [];
            const push = (o) => { try { window.__capLog.push(Object.assign({ t: Date.now() }, o)); } catch (e) {} };
            try {
              const md = navigator.mediaDevices;
              const orig = md.getUserMedia.bind(md);
              md.getUserMedia = async (c) => {
                push({ ev: 'getUserMedia', c: JSON.stringify(c) });
                try { const s = await orig(c); push({ ev: 'gum-ok', tracks: s.getAudioTracks().length }); return s; }
                catch (e) { push({ ev: 'gum-fail', err: String(e) }); throw e; }
              };
            } catch (e) { push({ ev: 'hook-gum-error', err: String(e) }); }
            try {
              const MR = window.MediaRecorder;
              if (MR) {
                window.MediaRecorder = class extends MR {
                  constructor(...a) { super(...a); push({ ev: 'MR-new' }); }
                  start(...a) { push({ ev: 'MR-start' }); return super.start(...a); }
                  stop(...a) { push({ ev: 'MR-stop' }); return super.stop(...a); }
                };
              }
            } catch (e) { push({ ev: 'hook-mr-error', err: String(e) }); }
          })();`,
        })
        const url = TEST_URL(login.user?.userId || '', args.taskId || 0, args.unitId, args.levelId)
        log.step(`抓包模式打开 ${args.levelId}`)
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
        const captured = []
        page.on('request', (req) => {
          const m = req.method()
          if (m !== 'POST' && m !== 'PUT') return
          try {
            const h = req.headers() || {}
            const safe = {}
            for (const [k, v] of Object.entries(h)) {
              safe[k] = /authorization|cookie|token|secret/i.test(k) ? `${String(v).slice(0, 16)}…` : v
            }
            captured.push({
              method: m,
              url: req.url(),
              headerKeys: Object.keys(h),
              headers: safe,
              body: (req.postData() || '').slice(0, 4000),
            })
          } catch {
            /* 单条抓取失败不影响整体 */
          }
        })
        const deadline = Date.now() + Number(args.timeoutMs || 300_000)
        while (Date.now() < deadline) {
          if (captured.some((c) => /submit/i.test(c.url))) {
            await new Promise((resolve) => setTimeout(resolve, 3000))
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 1500))
        }
        const capLog = await page.evaluate(() => (window.__capLog || []).slice(-40)).catch(() => [])
        return {
          ok: captured.length > 0,
          count: captured.length,
          hasSubmit: captured.some((c) => /submit/i.test(c.url)),
          capLog,
          captured: captured.slice(-15),
          hint: captured.length ? '抓包完成；恢复自动跑请重载插件（micInject 需要重新注入）' : '没抓到任何请求',
        }
      },
    ),
    'capture',
  )

  add(
    defineTool(
      'fif_run',
      '后台自动完成：听力按接口答案填涂、录音题用 TTS 注入麦克风提交。可跑教师任务（taskId/全部）、自主学习单元（unitId）、批量单元（unitIds）、整卷（volumeId）。进度自动落盘，中断后重跑会跳过已完成关卡。',
      {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['all', 'listening', 'reading'], description: 'all 两类都做（默认）' },
          taskId: { type: 'string', description: '只跑指定教师任务' },
          unitId: { type: 'string', description: '只跑这一套题（自主学习/题库）' },
          unitIds: { type: 'array', items: { type: 'string' }, description: '批量跑多套题（顺序执行）' },
          volumeId: { type: 'string', description: '跑整卷（自动展开该卷下全部套题）' },
          maxLevels: { type: 'integer', description: '只跑 N 关就停（已达标/进度里已完成的不计入 N）；省略用配置 maxLevels' },
          skipPattern: { type: 'string', description: '关卡名命中这个正则就跳过（做不了的题型用，例如 "Part\\\\s*4|Presentation"）' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const login = await session.ensureLogin()
        if (!login.ok) return { started: false, reason: login.reason || '未登录' }
        return runner.start({
          mode: args.mode || 'all',
          taskId: args.taskId,
          unitId: args.unitId,
          unitIds: args.unitIds,
          volumeId: args.volumeId,
          maxLevels: args.maxLevels,
          skipPattern: args.skipPattern,
        })
      },
    ),
    'run',
  )

  add(
    defineTool(
      'fif_stop',
      '停止正在运行的后台自动任务（当前关卡结束后退出）。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => {
        runner.stop()
        return { ok: true, status: runner.status() }
      },
    ),
    'stop',
  )

  add(
    defineTool(
      'fif_plan',
      '查看本次要跑的内容（计划）与每关状态（pending/running/done/failed/skipped）。传 prepare=true 时按参数现算一份计划但不执行，用来预览"要跑什么"。',
      {
        type: 'object',
        properties: {
          prepare: { type: 'boolean', description: 'true = 按下面的参数生成计划（不执行）' },
          mode: { type: 'string', enum: ['all', 'listening', 'reading'], description: '生成计划时的题型范围' },
          taskId: { type: 'string', description: '教师任务 id' },
          unitId: { type: 'string', description: '单套题 id' },
          unitIds: { type: 'array', items: { type: 'string' }, description: '多套题 id' },
          volumeId: { type: 'string', description: '整卷 id' },
          status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'skipped'], description: '只看某一状态的关卡' },
          unitFilter: { type: 'string', description: '只看某个 unit 的关卡' },
        },
        additionalProperties: false,
      },
      async (args) => {
        if (args.prepare) {
          return await runner.prepare({
            mode: args.mode || 'all',
            taskId: args.taskId,
            unitId: args.unitId,
            unitIds: args.unitIds,
            volumeId: args.volumeId,
          })
        }
        return runner.planDetail({ unitId: args.unitFilter, status: args.status })
      },
    ),
    'plan',
  )

  add(
    defineTool(
      'fif_progress',
      '查看或清空断点续跑进度（<dataDir>/progress.json）。reset=true 清空全部已完成记录。',
      {
        type: 'object',
        properties: { reset: { type: 'boolean', description: 'true 清空进度文件' } },
        additionalProperties: false,
      },
      async (args) => {
        if (args.reset) return await runner.resetProgress()
        return await runner.progressSummary()
      },
    ),
    'progress',
  )

  add(
    defineTool(
      'fif_probe',
      '打开一个关卡页并 dump 结构（iframe 里的按钮/输入/文本 + 接口原始题目），改版排查用。',
      {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id，自主学习/题库传 0 或省略' },
          unitId: { type: 'string', description: '单元 id' },
          levelId: { type: 'string', description: '关卡 id（gId）' },
          screenshot: { type: 'boolean', description: '是否截图并返回路径' },
          start: { type: 'boolean', description: '是否自动点「挑战 → 开始挑战」' },
        },
        required: ['unitId', 'levelId'],
        additionalProperties: false,
      },
      async (args) => {
        const user = await fif.userInfo()
        const page = await ui.openTest({
          userId: user.userId,
          taskId: args.taskId || 0,
          unitId: args.unitId,
          levelId: args.levelId,
        })
        try {
          const before = await ui.snapshot(page)
          let started = null
          if (args.start) {
            let frame = ui.pickFrame(page)
            await ui.clickTab(frame, ['挑战'])
            await new Promise((r) => setTimeout(r, 1200))
            frame = ui.pickFrame(page)
            started = await ui.clickButton(frame, ['开始挑战', '开始答题', '开始'])
            await new Promise((r) => setTimeout(r, 3000))
          }
          const after = await ui.snapshot(page)
          const shot = args.screenshot ? await ui.screenshot(page, `${config.workDir}/probe-${args.levelId}-${Date.now()}.png`) : null
          let levelInfo = null
          try {
            levelInfo = await fif.levelInfo(args.levelId)
          } catch (err) {
            levelInfo = { error: describeError(err) }
          }
          return { started, before, after, screenshot: shot, levelInfo }
        } finally {
          await page.close().catch(() => {})
        }
      },
    ),
    'probe',
  )

  add(
    defineTool(
      'fif_log',
      '读取插件运行日志（默认最近 80 条）。level 只留某一级别（warn/error 最适合排查）。',
      {
        type: 'object',
        properties: {
          tail: { type: 'integer', description: '返回条数，默认 80' },
          level: { type: 'string', enum: ['info', 'step', 'warn', 'error'], description: '只看某一级别' },
        },
        additionalProperties: false,
      },
      async (args) => {
        const rows = log.tail(args.tail || 80)
        const lines = args.level ? rows.filter((l) => l.level === args.level) : rows
        return { count: lines.length, lines }
      },
    ),
    'log',
  )

  add(
    defineTool(
      'fif_voices',
      '列出可用的英文 TTS 音色（edge-tts）。',
      { type: 'object', properties: {}, additionalProperties: false },
      async () => ({ voices: await tts.listVoices() }),
    ),
    'voices',
  )

  add(
    defineTool(
      'fif_api',
      '在插件浏览器登录态下调任意 FiF 接口（探测/排障用）：method + url，可带 form 或 json。',
      {
        type: 'object',
        properties: {
          method: { type: 'string', description: 'GET / POST，默认 GET' },
          url: { type: 'string', description: '完整 URL（含 query）' },
          form: { type: 'object', description: 'application/x-www-form-urlencoded 字段', additionalProperties: true },
          json: { type: 'object', description: 'JSON body', additionalProperties: true },
        },
        required: ['url'],
        additionalProperties: false,
      },
      async (args) => {
        const body = await fif.call(String(args.url), {
          method: String(args.method || 'GET').toUpperCase(),
          form: args.form,
          json: args.json,
        })
        return { url: String(args.url), body }
      },
    ),
    'api',
  )

  add(
    defineTool(
      'fif_eval',
      '在 FiF H5 页面上下文里执行一段 JS 表达式并返回结果（探测 localStorage/路由/接口清单用）。',
      {
        type: 'object',
        properties: { code: { type: 'string', description: '要执行的 JS 表达式或函数体' } },
        required: ['code'],
        additionalProperties: false,
      },
      async (args) => {
        const page = await browser.ensureH5Page()
        const value = await page.evaluate(String(args.code))
        return { value }
      },
    ),
    'eval',
  )
}
