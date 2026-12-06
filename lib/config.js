// 配置归一化：路径默认落在用户目录，绝不写进 node_modules 里的插件包。
// 所有"会随平台改版变化"的东西（按钮文案、选择器、题型关键词、接口地址）都放在
// ui / rules / api 三段里，可被插件配置逐项覆盖，代码里不留死值。
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function defaultDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'fif-oral-pro')
}

function pickCredential(raw, envKey) {
  const fromCfg = raw && typeof raw === 'string' ? raw.trim() : ''
  if (fromCfg) return fromCfg
  const fromEnv = process.env[envKey]
  return typeof fromEnv === 'string' ? fromEnv.trim() : ''
}

/** 页面文案与选择器：平台改版时只需要改这里（或配置里同名项），不用动业务代码。 */
export const DEFAULT_UI = {
  challengeTab: ['挑战'],
  startButtons: ['开始挑战', '开始答题', '开始录音', '开始'],
  stopButtons: ['结束录音', '停止录音', '结束答题', '完成录音'],
  submitButtons: ['完成', '提交', '交卷', '确定'],
  passageHints: ['短文朗读', '全文朗读', '篇章朗读', '段落朗读'],
  frameHints: ['testWebView', 'kyxl', 'challenge', 'exam'],
  listeningContainer: '.ti_container',
  listeningOption: '.van-radio',
  loginUser: 'input[name="user"]',
  loginPass: 'input[name="pass"]',
  loginButton: '登录',
  appEntry: 'FiF口语训练系统',
  scoreboardPatterns: ['AI\\s*评分', '挑战成功', '总分'],
}

/** 题型判定规则：关卡名关键词 + 是否有 right_answer/choise_list。 */
export const DEFAULT_RULES = {
  listeningName: '听力|听音|listen',
  readingName: '朗读|跟读|read|review|interpret|presentation|question|answer|part',
}

function mergeList(base, override) {
  if (!Array.isArray(override) || !override.length) return base
  return override.map((x) => String(x))
}

export function resolveConfig(raw, pluginRoot) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const dataDir = resolve(String(cfg.dataDir || defaultDataDir()))
  const browser = cfg.browser || {}
  const tts = cfg.tts || {}
  const python = tts.pythonPath
  const cred = cfg.credentials || {}
  const uiRaw = cfg.ui || {}
  const rulesRaw = cfg.rules || {}
  const apiRaw = cfg.api || {}

  const ui = {}
  for (const key of Object.keys(DEFAULT_UI)) {
    const v = uiRaw[key]
    ui[key] = Array.isArray(DEFAULT_UI[key]) ? mergeList(DEFAULT_UI[key], v) : String(v ?? DEFAULT_UI[key])
  }

  const rules = {
    listeningName: String(rulesRaw.listeningName || DEFAULT_RULES.listeningName),
    readingName: String(rulesRaw.readingName || DEFAULT_RULES.readingName),
  }

  return {
    pluginRoot,
    dataDir,
    workDir: join(dataDir, 'work'),
    profileDir: resolve(String(browser.profileDir || join(dataDir, 'profile'))),
    answersFile: join(dataDir, 'answers.json'),
    progressFile: join(dataDir, 'progress.json'),
    planFile: join(dataDir, 'plan.json'),
    channel: String(browser.channel || 'auto'),
    headless: Boolean(browser.headless),
    pythonPath: Array.isArray(python) ? python : String(python || 'python'),
    engine: tts.engine === 'sapi' ? 'sapi' : 'edge',
    voice: String(tts.voice || 'en-US-AriaNeural'),
    sapiVoice: String(tts.sapiVoice || 'Microsoft Zira Desktop'),
    rate: String(tts.rate || '+0%'),
    targetScore: Number.isFinite(Number(cfg.targetScore)) ? Number(cfg.targetScore) : 60,
    maxLevels: Number(cfg.maxLevels || 0),
    // 命中这个正则的关卡直接跳过（做不了的题型用这个绕开）
    skipPattern: String(cfg.skipPattern ?? ''),
    // 平台改版后陈述/对话类页面侧跑不通，默认跳过；显式传 skipPattern:"" 可关闭
    autoSkipPattern: String(cfg.autoSkipPattern ?? 'Part\\s*2-2|Part\\s*4|Presentation'),
    resume: cfg.resume !== false,
    autoLogin: cfg.autoLogin !== false,
    credentials: {
      user: pickCredential(cred.user, 'FIF_USER'),
      pass: pickCredential(cred.pass, 'FIF_PASS'),
    },
    answerWaitMs: Number(cfg.answerWaitMs || 30_000),
    // 准备时间很长的题型（口译/陈述）最长等多久才开始录音
    prepareTimeoutMs: Number(cfg.prepareTimeoutMs || 150_000),
    // 播放阶段在 expect 时长之外再等多久
    playGraceMs: Number(cfg.playGraceMs || 60_000),
    // 播放中途多久没有任何进展就判定卡死
    playStuckMs: Number(cfg.playStuckMs || 30_000),
    // 成绩单最多等多久（正常关卡 5~10 秒就出，90 秒足够，避免长音频关卡白等）
    scoreboardTimeoutMs: Number(cfg.scoreboardTimeoutMs || 90_000),
    // 题库接口每页条数
    bankPageSize: Number(cfg.bankPageSize || 200),
    ui,
    rules,
    apiOverrides: apiRaw,
  }
}
