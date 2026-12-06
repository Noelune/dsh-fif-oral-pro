// 录音类关卡（朗读 / 问答 / 口译 / 陈述 / 对话应答）：
//   assessment frame 点 tab「挑战」→ button「开始挑战」→（口译/陈述有 60~90 秒准备期）→
//   getUserMedia 开始录音 → 每点一次「结束录音」提交当前句并自动开始下一句 → 成绩单。
// 策略：N 句分别合成并压入注入麦克风队列，每轮 gum 消费一条。
// 按钮文案、通过提示、超时都来自 config.ui / config，改版时只改配置。
import { sleep } from './log.js'

export function createReadingSolver({ browser, ui, tts, logger, config, fif, direct }) {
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

  /**
   * 陈述/口译类题型点「开始挑战」后会先弹 Tips 提示页，必须点「点击跳过」才进入准备与录音。
   * 这个按钮不是 <button>（DOM 里是普通文本节点），且出现时机有延迟，所以在所有 frame 里
   * 轮询最多 25 秒，直到点掉或检测到录音已经真正开始。
   */
  async function skipTips(page) {
    const deadline = Date.now() + 25_000
    let clicked = 0
    while (Date.now() < deadline) {
      let hit = false
      for (const frame of page.frames()) {
        try {
          const loc = frame.getByText('点击跳过', { exact: false })
          const n = await loc.count()
          if (n > 0) {
            await loc.first().click({ timeout: 3000, force: true })
            hit = true
            break
          }
        } catch {
          /* 该 frame 不可点，换下一个 */
        }
      }
      if (hit) {
        clicked += 1
        logger?.step(`跳过提示页（第 ${clicked} 次）`)
        await sleep(900)
        continue
      }
      const st = await pickMicStatus(page)
      if (st && (st.gumCalls || 0) > 0) break
      await sleep(800)
    }
    return clicked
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

  async function solve({ task, unit, level, user, segments, detail, options = {} }) {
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
    // 抓提交类请求，用于诊断"平台判 0 分"到底提交了什么（失败时随结果返回）
    const netlog = []
    let directBlocked = false
    page.on('request', (req) => {
      try {
        if (req.method() !== 'POST') return
        const u = req.url()
        if (!/submit|evaluation|challenge|upload|record|score|result|answer/i.test(u)) return
        const pd = req.postData()
        netlog.push({ url: u.slice(0, 220), bytes: pd ? pd.length : null, body: pd ? pd.slice(0, 900) : null })
      } catch {
        /* 抓包失败不影响主流程 */
      }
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
      // baseline 必须在点击之前取：点击瞬间就可能触发 getUserMedia，取晚了会把这次 gum
      // 算进 baseline，导致 waitGum 白等到超时（实测每关多花 150 秒）。
      const preClick = await pickMicStatus(page)
      const gumBefore = preClick?.gumCalls || 0
      const playsBefore = preClick?.plays || 0
      const started = await clickButtonByText(frame, startLabels)
      if (!started) {
        return { ok: false, reason: `未找到开始按钮（试过 ${startLabels.join('/')}）`, snapshot: await ui.snapshot(page) }
      }
      logger?.step(`已点「${started}」，等待录音开始`)

      // 陈述/口译类题型点「开始挑战」后会先弹 Tips 提示页，必须点「点击跳过」才进入准备与录音；
      // 不跳过就会停在提示页，录到一段几秒的空音、判 0 分。
      const tipsSkipped = await skipTips(page)
      if (tipsSkipped) logger?.step(`共跳过 ${tipsSkipped} 个提示页`)

      // 跳过 Tips 后页面通常已经在录音（复用"试音"那次 getUserMedia，所以 gumCalls 不再增加）。
      // 这时直接手动把队列播完，而不是干等新的 gum。
      let manualPlayed = 0
      const pending = (await pickMicStatus(page))?.queued || 0
      if (tipsSkipped && pending > 0) {
        logger?.step(`页面已在录音，手动播放队列 ${pending} 段`)
        for (let i = 0; i < pending; i += 1) {
          await browser
            .broadcast(page, async () => {
              if (!window.__fifOral) return null
              return await window.__fifOral.playNext()
            })
            .catch(() => null)
          manualPlayed += 1
        }
        logger?.step(`手动播放完成 ${manualPlayed} 段`)
      }
      frame = page.frames().find((f) => /assessment\//.test(f.url())) || frame

      const st0 = await pickMicStatus(page)
      const gumStarted =
        manualPlayed || (st0?.gumCalls || 0) > gumBefore
          ? { ok: true, status: st0 }
          : await waitGum(page, gumBefore, { timeoutMs: prepareTimeoutMs })
      if (!gumStarted.ok) logger?.warn(`等待录音开始超时：${JSON.stringify(gumStarted.status)}`)

      const rounds = manualPlayed > 0 ? 0 : wholeMode ? 1 : clips.length
      // baseline 用"此刻"的播放次数：Tips 型关卡的试音段可能已经产生过一次播放
      const stNow = await pickMicStatus(page)
      let plays = Math.max(stNow?.plays || 0, playsBefore)
      let gum = gumStarted.status?.gumCalls ?? stNow?.gumCalls ?? gumBefore
      let completed = 0

      for (let i = 0; i < rounds; i += 1) {
        const expectMs = wholeMode ? clips.reduce((s, c) => s + (c.durationMs || 0), 0) : clips[i].durationMs || 0
        // 长音频（陈述题常有 90~120 秒）按 1.6 倍估，避免还没播完就被判超时、把录音截断
        const playTimeout = Math.max(playGraceMs, Math.round(expectMs * 1.6) + playGraceMs)
        const played = await waitPlays(page, plays, { timeoutMs: playTimeout })
        if (!played.ok) {
          // 播放没等到：再给一轮机会，仍然没动静才结束录音
          logger?.warn(`第 ${i + 1} 段没有等到播放完成，补等 60 秒：${JSON.stringify(played.status)}`)
          const retry = await waitPlays(page, plays, { timeoutMs: 60_000 })
          if (retry.ok) played.status = retry.status
          else logger?.warn(`第 ${i + 1} 段仍未播放完成，按现有录音提交`)
        }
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

      if (manualPlayed > 0) {
        await sleep(800)
        const stoppedManual = await clickButtonByText(frame, stopLabels)
        if (stoppedManual) logger?.step(`手动播放结束，点「${stoppedManual}」`)
        completed = 1
      }

      const board = await readScoreboard(page)
      const recorded = (await pickMicStatus(page))?.recording || null
      let total = board?.total ?? null
      let success = board?.success ?? null
      let scoreText = board?.text?.slice(0, 400) || null
      // 成绩单页没跳出来（长音频常见）：回查接口里的 levelScore 作为权威分数
      if (total === null && fif) {
        try {
          const info = await fif.unitInfo(unit.unitid || unit.unitId || unit.id, task.id)
          const lv = (info.levelList || []).find((l) => String(l.levelId) === String(level.levelId))
          if (lv && lv.levelScore != null) {
            total = Number(lv.levelScore)
            success = total >= Number(config?.targetScore || 60)
            scoreText = `接口回查 levelScore=${total}`
            logger?.step(`成绩单未解析到，接口回查分数 ${total}`)
          }
        } catch (err) {
          logger?.warn(`接口回查分数失败：${err?.message || err}`)
        }
      }
      // 页面侧没提交成功（平台改版后陈述/对话类会卡在 Tips 后的录音器上）：走直提兜底
      if ((total === null || Number(total) === 0) && direct && clips.length) {
        try {
          const res = await direct.submitClips({
            user,
            level: { ...level, unitId: unit.unitid || unit.unitId || unit.id },
            detail,
            items: clips.map((c, i) => ({
              audioB64: c.b64,
              duration: Math.round((c.durationMs || 0) / 1000),
              tiIndex: i,
            })),
            taskId: String(task.id ?? '0'),
            matchId: String(task.matchId ?? '0'),
          })
          if (res.ok) {
            await sleep(4000)
            if (fif) {
              const info = await fif.unitInfo(unit.unitid || unit.unitId || unit.id, task.id)
              const lv = (info.levelList || []).find((l) => String(l.levelId) === String(level.levelId))
              if (lv && lv.levelScore != null) {
                total = Number(lv.levelScore)
                success = total >= Number(config?.targetScore || 60)
                scoreText = `直提后接口回查 levelScore=${total}`
                logger?.step(`直提后回查分数 ${total}`)
              }
            }
          } else {
            directBlocked = true
          }
        } catch (err) {
          logger?.warn(`直提兜底失败：${err?.message || err}`)
        }
      }

      const ok = Boolean(board) || total !== null
      // 失败原因归类，便于统计"哪类关卡最常失败"
      let errorCode = null
      if (!ok) {
        if (gumStarted && gumStarted.ok === false) errorCode = 'gum-timeout'
        else if (directBlocked) errorCode = 'direct-blocked'
        else if (completed === 0) errorCode = 'record-not-finished'
        else errorCode = 'no-scoreboard'
      }
      return {
        ok,
        errorCode,
        rounds: completed,
        segments: segments.length,
        total,
        success,
        scoreText,
        recorded,
        netlog: netlog.slice(0, 6),
        url: page.url(),
      }
    } finally {
      // 关卡页复用（见 ui.openTest）：默认不关，下一关直接 goto 覆盖；需要立刻释放时传 closePage
      if (options.closePage) await page.close().catch(() => {})
    }
  }

  return { solve }
}
