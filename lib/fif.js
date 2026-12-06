// FiF 口语（fifedu.com）接口客户端：教师任务 / 自主学习 / 题库，全部走浏览器上下文。
// 接口地址、题型关键词都可被配置覆盖（config.api / config.rules），代码里只留默认值。
import { DEFAULT_RULES } from './config.js'
import { describeError } from './log.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const BASE_API = {
  userInfo: 'https://www.fifedu.com/iplatform-zjzx/common/connect',
  taskList: 'https://moral.fifedu.com/kyxl-app/stu/task/teaTaskList',
  taskDetail: 'https://moral.fifedu.com/kyxl-app/task/stu/teaTaskDetail',
  unitInfo: (unitId, taskId) =>
    `https://moral.fifedu.com/kyxl-app/stu/column/stuUnitInfo?unitId=${encodeURIComponent(unitId)}&taskId=${encodeURIComponent(taskId)}`,
  levelInfo: 'https://moral.fifedu.com/kyxl-app/column/getLevelInfo',
  submitChallenge: 'https://moral.fifedu.com/kyxl-app-challenge/evaluation/submitChallengeResults',
  // 自主学习
  selfTasks: 'https://moral.fifedu.com/kyxl-app/stu/index/selfTaskInfo',
  selfAdd: 'https://moral.fifedu.com/kyxl-app/stu/task/add',
  categoryList: 'https://moral.fifedu.com/kyxl-app/stu/column/categoryList',
  // 题库（学生端复用教师端 xltk 接口）
  bankCategory: (schoolId) =>
    `https://moral.fifedu.com/kyxl-app-tea/app/xltk/category?schoolId=${encodeURIComponent(schoolId)}`,
  bankVolumes: (schoolId, typeId) =>
    `https://moral.fifedu.com/kyxl-app-tea/app/xltk/bookVolumes?schoolId=${encodeURIComponent(schoolId)}&typeId=${encodeURIComponent(typeId)}&type=1&bankType=1`,
  bankUnits: (volumeId, page = 1, pageSize = 200) =>
    `https://moral.fifedu.com/kyxl-app-tea//app/xltk/unit?curPage=${page}&pageSize=${pageSize}&parentId=${encodeURIComponent(volumeId)}&bankType=1&type=1`,
}

export const API = BASE_API

export const TEST_URL = (userId, taskId, unitId, levelId) =>
  `https://static.fifedu.com/static/fiforal/kyxl-web-static/student-h5/index.html#/pages/webView/testWebView/testWebView?userId=${encodeURIComponent(
    userId,
  )}&taskId=${encodeURIComponent(taskId)}&unitId=${encodeURIComponent(unitId)}&gId=${encodeURIComponent(levelId)}`

export const H5_BASE = 'https://static.fifedu.com/static/fiforal/kyxl-web-static/student-h5/index.html'

/** 读 JWT 的过期时间（毫秒），失败返回 0。 */
export function tokenExpiresAt(token) {
  try {
    const part = String(token || '').split('.')[1]
    if (!part) return 0
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const exp = Number(JSON.parse(json).exp)
    return Number.isFinite(exp) ? exp * 1000 : 0
  } catch {
    return 0
  }
}

const CJK = /[\u4e00-\u9fff]/
const stripTags = (s) =>
  String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/&lt;br\s*\/?&gt;/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\bbr\s*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** 取一句"该读的英文"：title 优先，其次 text；跳过纯中文。 */
function pickEnglish(q) {
  const cands = [q?.title, q?.text].map(stripTags).filter(Boolean)
  const en = cands.find((t) => !CJK.test(t))
  return en || cands[0] || ''
}

/** 题型判定：先看接口里有没有答案/选项，再看关卡名关键词。 */
export function classifyLevel(levelName = '', qcontent, rules = DEFAULT_RULES) {
  const name = String(levelName || '')
  const questions = (qcontent?.item || []).flatMap((i) => i.questions || [])
  const hasRightAnswer = questions.some((q) => Array.isArray(q.right_answer) && q.right_answer.length)
  const hasChoice = questions.some((q) => (q.answer || []).some?.((a) => Array.isArray(a.choise_list) && a.choise_list.length))
  if (hasRightAnswer || hasChoice) return 'listening'
  if (new RegExp(rules.listeningName, 'i').test(name)) return 'listening'
  if (new RegExp(rules.readingName, 'i').test(name)) return 'reading'
  const hasRecording = questions.some((q) => q.recordingTime !== undefined)
  if (hasRecording) return 'reading'
  return 'reading'
}

/** 从 getLevelInfo 的响应里抽出"挑战"模式的题目内容。 */
export function pickChallengeQuestion(body) {
  const moshi = body?.data?.content?.moshi
  if (!Array.isArray(moshi)) return null
  const hit =
    moshi.find((m) => m?.name === '挑战') ||
    moshi.find((m) => /挑战/.test(String(m?.name || ''))) ||
    moshi[0]
  return hit?.question?.qcontent || null
}

/** 取"挑战"模式在 levelContent 里的 showtype（t6/t8/t9/t12/l3…），用于题型适配与排查。 */
export function pickChallengeShowtype(levelContent) {
  const moshi = levelContent?.moshi
  if (!Array.isArray(moshi)) return ''
  const hit = moshi.find((m) => m?.name === '挑战') || moshi[0]
  return String(hit?.showtype || '')
}

/**
 * 把 qcontent 拆成"该读的文本数组"。
 * 三条规则：
 *  1. 有 photo 分组（角色扮演/口译）→ 按 sample 指定的角色取，取不到就取全部角色；
 *  2. 无 photo 分组（整段朗读/问答）→ 全部合并成一段，因为页面只录一次音；
 *  3. 结果全是中文 → 换成题目里的英文候选。
 */
export function extractReadSegments(qcontent) {
  if (!qcontent) return []
  const items = qcontent.item || []
  const questions = []
  for (const item of items) for (const q of item.questions || []) questions.push(q)
  if (!questions.length) {
    const solo = stripTags(qcontent.title || qcontent.text || '')
    return solo ? [solo] : []
  }

  const hasPhoto = questions.some((q) => q.photo !== undefined && q.photo !== null && q.photo !== '')
  const allEnglish = () => questions.map(pickEnglish).filter(Boolean)

  if (!hasPhoto) {
    const parts = questions.map((q) => stripTags(q.title)).filter(Boolean)
    const bad = parts.filter((t) => CJK.test(t))
    if (!parts.length || bad.length === parts.length) {
      const alt = allEnglish()
      if (alt.length) return [alt.join(' ').replace(/\s+/g, ' ').trim()]
    }
    const merged = parts.join(' ').replace(/\s+/g, ' ').trim()
    return merged ? [merged] : []
  }

  const roleStart = {}
  const answerMap = {}
  for (const q of questions) {
    const raw = String(q.recordingTime || '').trim()
    const idx = raw ? Number.parseInt(raw.split('#')[0], 10) : -1
    if (!Number.isNaN(idx) && idx > 0) roleStart[q.photo] = idx
    else if (!(q.photo in roleStart)) roleStart[q.photo] = 0
  }
  for (const role of Object.keys(roleStart)) {
    answerMap[role] = new Array(roleStart[role] || 0).fill('')
  }
  for (const q of questions) {
    const raw = String(q.recordingTime || '').trim()
    const idx = raw ? Number.parseInt(raw.split('#')[0], 10) : -1
    const text = stripTags(q.title) || stripTags(q.text)
    if (!text) continue
    if (!answerMap[q.photo]) answerMap[q.photo] = []
    if (!Number.isNaN(idx) && idx > 0) {
      answerMap[q.photo][idx - 1] = (answerMap[q.photo][idx - 1] || '') + text
    } else {
      answerMap[q.photo].push(text)
    }
  }

  let order = String(qcontent.sample || '')
    .split('#')
    .filter(Boolean)
  if (!order.length) order = Object.keys(answerMap)
  const hasText = order.some((role) => (answerMap[role] || []).some((line) => String(line || '').trim()))
  if (!hasText) order = Object.keys(answerMap)

  const out = []
  for (const role of order) {
    for (const line of answerMap[role] || []) {
      const t = String(line || '').trim()
      if (t) out.push(t)
    }
  }
  const bad = out.filter((t) => CJK.test(t))
  if (!out.length || bad.length === out.length) {
    const alt = allEnglish()
    if (alt.length) return alt
  }
  return out
}

/** 把 qcontent 展开成题目列表（听力选择题：选项在 answer[0].choise_list，答案在 right_answer）。 */
export function extractQuestions(qcontent) {
  if (!qcontent) return []
  const items = qcontent.item || []
  const out = []
  let index = 0
  for (const item of items) {
    const stem = String(item.title || item.name || '').trim()
    for (const q of item.questions || []) {
      index += 1
      const choiseList = (q.answer || []).find((a) => Array.isArray(a.choise_list) && a.choise_list.length)?.choise_list || []
      const options = choiseList.length
        ? choiseList.map((c) => ({ key: String(c.choise_name || '').trim(), text: String(c.title || '').trim() }))
        : null
      const right = Array.isArray(q.right_answer) ? q.right_answer.map((x) => String(x).trim()) : q.right_answer ? [String(q.right_answer)] : []
      out.push({
        index,
        stem,
        title: String(q.title || '').trim(),
        group: String(q.group ?? ''),
        type: q.question_type ?? null,
        score: q.score ?? null,
        options,
        answer: right.length ? right : null,
        analysis: String(q.analysis || '').slice(0, 400),
        raw: q,
      })
    }
  }
  return out
}

export function createFifClient({ browser, logger, config }) {
  const overrides = config?.apiOverrides || {}
  const API = { ...BASE_API, ...overrides }
  const rules = config?.rules || DEFAULT_RULES
  const pageSize = Number(config?.bankPageSize || 200)

  /** 接口调用：网络抖动/5xx 自动重试 2 次，4xx 业务错误直接抛（重试无意义） */
  async function call(url, options, { retries = 2 } = {}) {
    let lastError = null
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const page = await browser.ensureH5Page()
        const res = await browser.request(page, url, options)
        if (res.status !== 200) {
          throw new Error(`接口 ${url} HTTP ${res.status}：${JSON.stringify(res.body).slice(0, 400)}`)
        }
        return res.body
      } catch (err) {
        lastError = err
        if (/\bHTTP 4\d\d\b/.test(String(err?.message || ''))) break
        if (attempt < retries) {
          logger?.warn(`接口重试 ${attempt + 1}/${retries}：${url}（${describeError(err)}）`)
          await sleep(700 * (attempt + 1))
        }
      }
    }
    throw lastError
  }

  async function userInfo() {
    const body = await call(API.userInfo, { method: 'GET' })
    const data = body?.data || {}
    if (!data.userId) throw new Error(`未取得登录信息，可能尚未登录：${JSON.stringify(body).slice(0, 300)}`)
    return data
  }

  async function schoolId() {
    const user = await userInfo()
    return String(user.schoolId || user.schoolid || '')
  }

  async function taskList(status = 1, pageNo = 1) {
    const user = await userInfo()
    const body = await call(API.taskList, {
      method: 'POST',
      form: { userId: user.userId, status, page: pageNo },
    })
    const list = body?.data?.ttiList || []
    return { user, raw: body, tasks: list }
  }

  async function taskDetail(taskId) {
    const user = await userInfo()
    const body = await call(API.taskDetail, { method: 'POST', form: { userId: user.userId, id: taskId } })
    const list = body?.data?.ttdList || []
    return { raw: body, units: list }
  }

  async function unitInfo(unitId, taskId = 0) {
    const body = await call(API.unitInfo(unitId, taskId), { method: 'GET' })
    return body?.data || {}
  }

  async function levelInfo(levelId) {
    const body = await call(API.levelInfo, { method: 'POST', form: { levelId } })
    if (body?.status !== 1 && !body?.data) {
      throw new Error(`获取关卡内容失败：${JSON.stringify(body).slice(0, 300)}`)
    }
    return body
  }

  /** 关卡全貌：题型、showtype、朗读文本、题目列表、原始内容。 */
  async function describeLevel(level) {
    const body = await levelInfo(level.levelId)
    const levelContent = body?.data?.content || {}
    const qcontent = pickChallengeQuestion(body)
    const showtype = pickChallengeShowtype(levelContent)
    const levelName = level.levelName || level.name || ''
    const kind = classifyLevel(levelName, qcontent, rules)
    return {
      levelId: level.levelId,
      levelName,
      showtype,
      kind,
      score: level.levelScore,
      lock: level.lockStatus ?? level.lock ?? null,
      segments: extractReadSegments(qcontent),
      questions: extractQuestions(qcontent),
      qcontent,
      raw: body,
    }
  }

  async function submitChallenge(payload) {
    return await call(API.submitChallenge, { method: 'POST', json: payload })
  }

  // ---- 自主学习 / 题库 ----
  async function selfTasks() {
    const user = await userInfo()
    const body = await call(API.selfTasks, { method: 'POST', form: { userId: user.userId } })
    return { user, data: body?.data || {} }
  }

  async function addSelfTask(unitId) {
    const user = await userInfo()
    const sid = String(user.schoolId || '')
    return await call(API.selfAdd, {
      method: 'POST',
      form: { userid: user.userId, unitid: unitId, schoolid: sid },
    })
  }

  async function categories() {
    const user = await userInfo()
    const body = await call(API.categoryList, {
      method: 'POST',
      form: { userId: user.userId, schoolId: String(user.schoolId || '') },
    })
    return body?.data || {}
  }

  async function bankCategories() {
    const sid = await schoolId()
    if (!sid) throw new Error('用户信息里没有 schoolId，无法查询题库分类')
    const body = await call(API.bankCategory(sid), { method: 'GET' })
    return { schoolId: sid, categories: body?.data?.categoryList || [] }
  }

  async function bankVolumes(typeId) {
    const sid = await schoolId()
    const body = await call(API.bankVolumes(sid, typeId), { method: 'GET' })
    return { schoolId: sid, books: body?.data?.bookVolumeList || [] }
  }

  async function bankUnits(volumeId, page = 1, size = pageSize) {
    const body = await call(API.bankUnits(volumeId, page, size), { method: 'GET' })
    const data = body?.data?.datalist || {}
    return { units: data.datalist || [], total: data.totalCount ?? null }
  }

  return {
    API,
    userInfo,
    schoolId,
    taskList,
    taskDetail,
    unitInfo,
    levelInfo,
    describeLevel,
    submitChallenge,
    call,
    selfTasks,
    addSelfTask,
    categories,
    bankCategories,
    bankVolumes,
    bankUnits,
  }
}
