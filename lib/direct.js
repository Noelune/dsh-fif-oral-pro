import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

/**
 * 直提通道：绕开页面里那套会卡住的录音器，直接把音频传 OSS 再调提交接口。
 *
 * 依据（静态逆出的 assessment bundle）：
 *   getOss → PUT {ossPath}{key} → 结果对象带 recordPath/audioDuration →
 *   POST /kyxl-app-challenge/evaluation/submitChallengeResults
 *   form: taskId / levelId / studentId / resultJson
 *   header: schoolId / userId / loginName / realName(unicode) / userNo / userRole / language / clientType
 */
export function createDirectSolver({ browser, fif, logger, config }) {
  const API_HOST = 'https://moral.fifedu.com'
  const ossApi = `${API_HOST}/kyxl-app/oss/getOss`
  const submitApi = `${API_HOST}/kyxl-app-challenge/evaluation/submitChallengeResults`

  /** header 值只能是 ISO-8859-1，中文必须转成 \uXXXX 字面量（页面自己也是这么做的） */
  function escapeHeaderValue(value) {
    return [...String(value || '')]
      .map((ch) => (ch.charCodeAt(0) > 127 ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}` : ch))
      .join('')
  }

  function ossAuth({ method, contentType, date, token, bucket, key, ak, sk }) {
    const canonHeaders = `x-oss-security-token:${token}\n`
    const resource = `/${bucket}/${key}`
    const toSign = `${method}\n\n${contentType}\n${date}\n${canonHeaders}${resource}`
    const sig = crypto.createHmac('sha1', sk).update(toSign).digest('base64')
    return `OSS ${ak}:${sig}`
  }

  /** questionId 在 content.moshi[].question 上，不在 qcontent 里，按 showtype 命中那条 */
  function pickQuestionId(detail) {
    const inline = detail?.qcontent?.questionid || detail?.qcontent?.questionId
    if (inline) return String(inline)
    const moshi = detail?.raw?.data?.content?.moshi || []
    const hit = moshi.find((m) => String(m?.showtype || '') === String(detail?.showtype || ''))
    if (hit?.question?.questionid) return String(hit.question.questionid)
    const any = moshi.find((m) => m?.question?.questionid)
    return any ? String(any.question.questionid) : ''
  }

  /** 平台录音器产的是 16kHz/16bit 单声道 WAV，转成同样格式再传，避免格式被判异常 */
  async function toWav16k(buffer) {
    const base = path.join(os.tmpdir(), `fif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    const src = `${base}.mp3`
    const dst = `${base}.wav`
    await fs.writeFile(src, buffer)
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', ['-y', '-i', src, '-ar', '16000', '-ac', '1', '-sample_fmt', 's16', dst], {
          stdio: 'ignore',
        })
        proc.on('error', reject)
        proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg 退出码 ${code}`))))
      })
      return await fs.readFile(dst)
    } finally {
      await fs.rm(src, { force: true }).catch(() => {})
      await fs.rm(dst, { force: true }).catch(() => {})
    }
  }

  /** OSS 对象 key，规则与页面一致 */
  function buildKey({ schoolId, userId, questionId, showtype, taskId, matchId, zuIndex = 0, tiIndex = 0, ext = 'wav' }) {
    const qid = String(questionId || '').split('#')[0]
    const owner = String(taskId) === '0' ? String(matchId || '0') : String(taskId)
    return `${schoolId}/${userId}/${qid}/${showtype}/${owner}/${zuIndex}_${tiIndex}.${ext}`
  }

  async function getOss() {
    const page = await browser.ensureH5Page()
    const res = await browser.request(page, ossApi, { method: 'POST' })
    const data = res.body?.data || {}
    if (!data.accessKeyId || !data.ossPath) {
      throw new Error(`getOss 失败：${JSON.stringify(res.body).slice(0, 200)}`)
    }
    return data
  }

  async function putObject({ oss, key, buffer, contentType = 'audio/mpeg' }) {
    const date = new Date().toUTCString()
    const url = `${String(oss.ossPath).replace(/\/?$/, '/')}${key}`
    const headers = {
      'Content-Type': contentType,
      Date: date,
      'x-oss-security-token': oss.securityToken,
      Authorization: ossAuth({
        method: 'PUT',
        contentType,
        date,
        token: oss.securityToken,
        bucket: oss.bucketName,
        key,
        ak: oss.accessKeyId,
        sk: oss.accessKeySecret,
      }),
    }
    const res = await fetch(url, { method: 'PUT', headers, body: buffer })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`OSS 上传失败 HTTP ${res.status}：${text.slice(0, 200)}`)
    }
    return { url, key }
  }

  async function submit({ user, taskId, unitId, levelId, resultArray }) {
    const page = await browser.ensureH5Page()
    const res = await browser.request(page, submitApi, {
      method: 'POST',
      form: {
        taskId: String(taskId),
        levelId,
        studentId: user.userId,
        resultJson: JSON.stringify(resultArray),
      },
      headers: {
        schoolId: String(user.schoolId || ''),
        userId: user.userId,
        loginName: user.loginName || '',
        realName: escapeHeaderValue(user.realName || user.nickName || ''),
        userNo: user.userNo || '',
        userRole: '0',
        language: String(user.language ?? 2),
        clientType: '3',
      },
    })
    return res.body
  }

  /**
   * 把一段 TTS 音频直提上去。
   * @returns {Promise<{ok:boolean, body:any, key?:string}>}
   */
  async function submitClips({ user, level, detail, items, taskId = '0', matchId = '0' }) {
    const showtype = String(detail?.showtype || '')
    const qcontent = detail?.qcontent || {}
    const questionId = pickQuestionId(detail)
    if (!questionId) throw new Error('直提缺少 questionId')
    if (!items || !items.length) throw new Error('直提缺少音频数据')

    const oss = await getOss()
    const resultArray = []
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]
      const raw = it.audioB64 ? Buffer.from(it.audioB64, 'base64') : await fs.readFile(it.audioFile)
      const buffer = await toWav16k(raw)
      const zuIndex = Number(it.zuIndex ?? 0)
      const tiIndex = Number(it.tiIndex ?? i)
      const key = buildKey({
        schoolId: String(user.schoolId || ''),
        userId: user.userId,
        questionId,
        showtype,
        taskId,
        matchId,
        zuIndex,
        tiIndex,
        ext: 'wav',
      })
      await putObject({ oss, key, buffer, contentType: 'audio/wav' })
      logger?.step(`直提：已上传 ${Math.round(buffer.length / 1024)}KB → ${key}`)
      resultArray.push({
        questionId: `${questionId.split('#')[0]}#${zuIndex}#${tiIndex}`,
        recordPath: key,
        audioDuration: Math.max(1, Math.round(Number(it.duration) || 0)),
        showtype,
        zuIndex,
        tiIndex,
        recorderTime: Number(qcontent.recordingTime) || 300,
        resultText: '',
        result: { resultText: '', audioDuration: Math.max(1, Math.round(Number(it.duration) || 0)), recordPath: key },
        userInfo: user,
        baseInfo: { taskId: String(taskId), matchId: String(matchId), unitId: level?.unitId || '', gId: level?.levelId || '' },
      })
    }

    const body = await submit({
      user,
      taskId,
      unitId: level?.unitId || '',
      levelId: level?.levelId || '',
      resultArray,
    })
    const ok = Number(body?.status) === 1
    if (!ok && /异常行为|无效/.test(String(body?.msg || ''))) {
      logger?.warn('平台风控拦截：直提对这类题无效，建议用 skipPattern 跳过（详见 README「直提通道」）')
    }
    logger?.[ok ? 'step' : 'warn'](`直提提交 ${resultArray.length} 段：${JSON.stringify(body).slice(0, 220)}`)
    return { ok, body, count: resultArray.length }
  }

  async function submitClip(opts) {
    return await submitClips({ ...opts, items: [{ audioB64: opts.audioB64, audioFile: opts.audioFile, duration: opts.duration }] })
  }

  return { submitClip, submitClips, buildKey, getOss, putObject, submit }
}
