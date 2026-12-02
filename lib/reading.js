// 录音类关卡（朗读 / 问答 / 口译 / 陈述 / 对话应答）：
//   assessment frame 点 tab「挑战」→ button「开始挑战」→（口译/陈述有 60~90 秒准备期）→
//   getUserMedia 开始录音 → 每点一次「结束录音」提交当前句并自动开始下一句 → 成绩单。
// 策略：N 句分别合成并压入注入麦克风队列，每轮 gum 消费一条。
// 按钮文案、通过提示、超时都来自 config.ui / config，改版时只改配置。
import { sleep } from './log.js'

export function createReadingSolver({ browser, ui, tts, logger, config }) {
  const uiCfg = config?.ui || {}
  const passageHints = uiCfg.passageHints || ['短文朗读', '全文朗读', '篇章朗读', '段落朗读']
  const startLabels = uiCfg.startButtons || ['开始挑战', '开始答题', '开始录音', '开始']
  const stopLabels = uiCfg.stopButtons || ['结束录音', '停止录音', '结束答题', '完成录音']
  const tabLabels = uiCfg.challengeTab || ['挑战']
  const prepareTimeoutMs = Number(config?.prepareTimeoutMs || 150_000)
  const playGraceMs = Number(config?.playGraceMs || 60_000)
  const playStuckMs = Number(config?.playStuckMs || 30_000)
  const scoreboardTimeoutMs = Number(config?.scoreboardTimeoutMs || 150_000)

  async function pickMicStatus(page) {
    const results = await browser.micStatus(page)
    let best = null
    let bestScore = -1
    for (const item of results) {
      const st = item?.result
      if (!st) continue
      const score = (st.plays || 0) * 100 + (st.gumCalls || 0) + (st.queued || 0)
      if (score > bestScore) {
        best = st
        bestScore = score
      }
    }
    return best
  }

  async function waitPlays(page, baseline, { timeoutMs = 90_000 } = {}) {
    const deadline = Date.now() + timeoutMs
    let last = null
    let lastProgressAt = 0
    while (Date.now() < deadline) {
      const st = await pickMicStatus(page)
      if (st) {
        last = st
        if ((st.plays || 0) > baseline) return { ok: true, status: st }
        if (st.playing) lastProgressAt = st.lastProgressAt || lastProgressAt
        // 播放中途卡死就不要死等到超时
        if (st.playing && lastProgressAt && Date.now() - lastProgressAt > playStuckMs) {
          return { ok: false, stuck: true, status: st }
        }
      }
      await sleep(250)
    }
    return { ok: false, status: last }
  }

  async function waitGum(page, baseline, { timeoutMs = 30_000 } = {}) {
    const deadline = Date.now() + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      const st = await pickMicStatus(page)
      if (st) {
        last = st
        if ((st.gumCalls || 0) > baseline) return { ok: true, status: st }
      }
      await sleep(250)
    }
    return { ok: false, status: last }
  }

  /** DOM 级点击：比 Playwright 的可点击性检查更能扛住录制中的遮罩。 */
  async function clickButtonByText(frame, labels) {
    const list = Array.isArray(labels) ? labels : [labels]
    return await frame
      .evaluate((names) => {
        const btns = [...document.querySelectorAll('button,a,[role=button]')]
        for (const name of names) {
          const btn = btns.find((b) => (b.textContent || '').trim() === name)
          if (btn) {
            btn.click()
            return name
          }
        }
        return null
      }, list)
      .catch(() => null)
  }

  async function clickChallengeTab(page) {
    const frame = page.frames().find((f) => /assessment\//.test(f.url())) || page.frames().find((f) => f !== page.mainFrame())
    if (!frame) return false
    const ok = await frame
      .evaluate((names) => {
        const tabs = [...document.querySelectorAll('.el-tabs__item')]
        let tab = null
        for (const name of names) {
          tab = tabs.find((e) => (e.textContent || '').trim() === name)
          if (tab) break
        }
        if (!tab && names.length) tab = tabs.find((e) => (e.textContent || '').includes(names[0]))
        if (!tab) return false
        tab.click()
        return true
      }, tabLabels)
      .catch(() => false)
    await sleep(2000)
    return ok
  }

  async function readScoreboard(page, timeout = scoreboardTimeoutMs) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const main = page.mainFrame()
      if (/dubbingScene/.test(main.url()) || /report\.html/.test(main.url())) {
        await sleep(2000)
        const data = await main
          .evaluate(() => {
            const text = document.body.innerText || ''
            const flat = text.replace(/\s+/g, ' ')
            const hit = flat.match(/(\d{1,3})\s*AI\s*评分/) || flat.match(/(?:对手|再接再厉)\s*(\d{1,3})\b/) || flat.match(/总分[^0-9]{0,6}(\d{1,3})/)
            return {
              total: hit ? Number(hit[1]) : null,
              success: /挑战成功/.test(flat),
              text: flat.slice(0, 1200),
            }
          })
          .catch(() => null)
        if (data && data.text && data.text.length > 20) return data
      }
      await sleep(1200)
    }
    return null
  }

  async function solve({ task, unit, level, user, segments, options = {} }) {
    if (!segments || !segments.length) {
      return { ok: false, reason: '关卡没有可朗读的文本（getLevelInfo 未返回 title/text）' }
    }
    logger?.step(`录音关卡「${level.levelName}」共 ${segments.length} 句，逐句合成语音`)
    const clips = []
    for (let i = 0; i < segments.length; i += 1) {
      const one = await tts.synthesize([segments[i]], { voice: options.voice, rate: options.rate })
      clips.push(one.items[0])
      logger?.step(`  [${i + 1}/${segments.length}] ${Math.round((one.items[0].durationMs || 0) / 100) / 10}s ${segments[i].slice(0, 42)}…`)
    }

    const page = await ui.openTest({
      userId: user.userId,
      taskId: task.id,
      unitId: unit.unitid || unit.unitId || unit.id,
      levelId: level.levelId,
    })
    try {
      await clickChallengeTab(page)
      const frame0 = page.frames().find((f) => /assessment\//.test(f.url())) || page.frames().find((f) => f !== page.mainFrame())
      const pageText = await ui.textOf(frame0).catch(() => '')
      const wholeMode = passageHints.some((h) => pageText.includes(h) || String(level.levelName || '').includes(h))

      if (wholeMode) {
        const submitted = await browser.feedGroup(page, clips, 260)
        logger?.step(`整段模式：${clips.length} 句打包成 1 次播放（${submitted.filter((x) => x.result).length} 个 frame 已注入）`)
      } else {
        for (const clip of clips) await browser.feedAudio(page, clip)
        const queued = await pickMicStatus(page)
        logger?.step(`逐句模式：队列 ${queued?.queued ?? clips.length} 条就绪`)
      }

      let frame = frame0
      const started = await clickButtonByText(frame, startLabels)
      if (!started) {
        return { ok: false, reason: `未找到开始按钮（试过 ${startLabels.join('/')}）`, snapshot: await ui.snapshot(page) }
      }
      logger?.step(`已点「${started}」，等待录音开始`)

      // 口译/陈述类题型点「开始挑战」后先进入准备时间（60~90 秒），页面要等准备结束才调用
      // getUserMedia。先等录音真正开始，否则会在准备阶段就点「结束录音」，把录音截成十几秒。
      const st0 = await pickMicStatus(page)
      const gumBefore = st0?.gumCalls || 0
      const gumStarted = await waitGum(page, gumBefore, { timeoutMs: prepareTimeoutMs })
      if (!gumStarted.ok) logger?.warn(`等待录音开始超时：${JSON.stringify(gumStarted.status)}`)

      const rounds = wholeMode ? 1 : clips.length
      let plays = 0
      let gum = gumStarted.status?.gumCalls ?? gumBefore
      let completed = 0

      for (let i = 0; i < rounds; i += 1) {
        const expectMs = wholeMode ? clips.reduce((s, c) => s + (c.durationMs || 0), 0) : clips[i].durationMs || 0
        const played = await waitPlays(page, plays, { timeoutMs: Math.max(playGraceMs, expectMs + playGraceMs) })
        if (!played.ok) logger?.warn(`第 ${i + 1} 段没有等到播放完成：${JSON.stringify(played.status)}`)
        plays = played.status?.plays ?? plays
        gum = played.status?.gumCalls ?? gum
        await sleep(700)

        const stopped = await clickButtonByText(frame, stopLabels)
        if (!stopped) {
          logger?.warn(`第 ${i + 1} 段点不到「结束录音」，可能已结束`)
          break
        }
        completed += 1
        logger?.step(`第 ${completed}/${rounds} 段已结束录音`)

        if (i < rounds - 1) {
          const next = await waitGum(page, gum, { timeoutMs: 25_000 })
          gum = next.status?.gumCalls ?? gum
          await sleep(500)
          frame = page.frames().find((f) => /assessment\//.test(f.url())) || frame
        }
      }

      const board = await readScoreboard(page)
      const recorded = (await pickMicStatus(page))?.recording || null
      return {
        ok: Boolean(board),
        rounds: completed,
        segments: segments.length,
        total: board?.total ?? null,
        success: board?.success ?? null,
        scoreText: board?.text?.slice(0, 400) || null,
        recorded,
        url: page.url(),
      }
    } finally {
      if (!options.keepPage) await page.close().catch(() => {})
    }
  }

  return { solve }
}
