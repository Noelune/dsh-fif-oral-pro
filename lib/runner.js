// 后台 runner：先把"要跑的内容"解析成一份计划（plan），再逐关执行，状态实时可查。
// 计划、进度、结果都落盘，重启后能看清上次跑到哪、还剩什么。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { describeError, sleep } from './log.js'

export function createRunner({ fif, session, reading, listening, tts, log, config, browser }) {
  const state = {
    phase: 'idle',
    running: false,
    startedAt: 0,
    finishedAt: 0,
    current: null,
    results: [],
    error: '',
    stopped: false,
    plan: null,
  }

  // ---- 进度与计划落盘 ----
  let progress = { version: 1, levels: {} }
  let progressLoaded = false

  async function loadProgress() {
    if (progressLoaded) return progress
    progressLoaded = true
    try {
      const raw = JSON.parse(await readFile(config.progressFile, 'utf8'))
      if (raw && typeof raw === 'object' && raw.levels) progress = raw
    } catch {
      /* 首次运行没有进度文件 */
    }
    return progress
  }

  /** 先写 .tmp 再 rename：进程被强杀时不会留下半截 JSON 把下次续跑搞坏 */
  async function writeJsonAtomic(file, data) {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    await rename(tmp, file)
  }

  async function saveProgress() {
    try {
      await writeJsonAtomic(config.progressFile, progress)
    } catch (err) {
      log.warn(`进度写入失败：${describeError(err)}`)
    }
  }

  async function savePlan() {
    if (!state.plan) return
    try {
      await writeJsonAtomic(config.planFile, state.plan)
    } catch (err) {
      log.warn(`计划写入失败：${describeError(err)}`)
    }
  }

  function levelKey(taskId, unitId, levelId) {
    return `${taskId || 0}:${unitId}:${levelId}`
  }

  function planSummary() {
    const plan = state.plan
    if (!plan) return null
    let pending = 0
    let done = 0
    let failed = 0
    let skipped = 0
    let running = 0
    for (const unit of plan.units) {
      for (const level of unit.levels) {
        if (level.status === 'done') done += 1
        else if (level.status === 'failed') failed += 1
        else if (level.status === 'skipped') skipped += 1
        else if (level.status === 'running') running += 1
        else pending += 1
      }
    }
    return {
      kind: plan.kind,
      mode: plan.mode,
      units: plan.units.length,
      levels: done + failed + skipped + pending + running,
      done,
      failed,
      skipped,
      running,
      pending,
      percent: (() => {
        const total = done + failed + skipped + pending + running
        return total ? Math.round(((done + skipped + failed) / total) * 100) : 0
      })(),
      // 按"真正执行过的关卡"估剩余时间，跳过的关卡是秒级的不计入
      etaMs: (() => {
        const worked = done + failed
        if (!worked || !pending) return null
        const elapsed = Date.now() - (plan.startedAt || Date.now())
        return Math.max(0, Math.round((elapsed / worked) * pending))
      })(),
      currentUnit: state.current?.unitName ?? null,
      currentLevel: state.current?.levelName ?? null,
      startedAt: plan.startedAt || null,
      finishedAt: plan.finishedAt || null,
    }
  }

  function status() {
    const scores = state.results.map((r) => r.total ?? r.score).filter((n) => typeof n === 'number')
    const avgScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null
    const p = planSummary()
    const parts = p ? [`${p.done} 完成`] : []
    if (p?.skipped) parts.push(`${p.skipped} 跳过`)
    if (p?.failed) parts.push(`${p.failed} 失败`)
    if (p?.pending) parts.push(`${p.pending} 待跑`)
    const summaryText = p
      ? `${parts.join(' / ')}，共 ${p.levels} 关${avgScore != null ? `，平均 ${avgScore} 分` : ''}${
          p.etaMs ? `，预计还要 ${Math.max(1, Math.round(p.etaMs / 60_000))} 分钟` : ''
        }`
      : state.running
        ? '正在准备计划…'
        : '还没有计划'
    return {
      phase: state.phase,
      running: state.running,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      current: state.current,
      error: state.error,
      summaryText,
      plan: p,
      results: state.results.slice(-10).map((r) => ({
        ...r,
        // 成绩单原文很长，工具输出里只留开头，避免刷屏
        scoreText: r.scoreText ? String(r.scoreText).slice(0, 200) : null,
        netlog: r.netlog ? r.netlog.slice(0, 4) : undefined,
      })),
      totalLevels: state.results.length,
      done: state.results.filter((r) => r.ok).length,
      failed: state.results.filter((r) => !r.ok).length,
      skipped: state.results.filter((r) => r.skipped).length,
      avgScore,
      // 失败清单（最多 5 条）+ 建议，省得再去翻日志
      failedList: state.results
        .filter((r) => !r.ok)
        .slice(0, 5)
        .map((r) => ({
          unitName: r.unitName,
          levelName: r.levelName,
          errorCode: r.errorCode || null,
          reason: r.reason ? String(r.reason).slice(0, 120) : null,
        })),
    }
  }

  /** 完整计划（截断到 400 行，供 fif_plan 查看）。 */
  function planDetail({ unitId, status: only } = {}) {
    const plan = state.plan
    if (!plan) return { plan: null, hint: '还没有生成计划：先 fif_run 一次，或调用 fif_plan {prepare:true}' }
    const rows = []
    const byStatus = {}
    const unitRows = []
    for (const unit of plan.units) {
      if (unitId && unit.unitId !== unitId) continue
      const tally = { unitId: unit.unitId, unitName: unit.unitName, total: 0, done: 0, skipped: 0, failed: 0, pending: 0, running: 0 }
      for (const level of unit.levels) {
        tally.total += 1
        tally[level.status] = (tally[level.status] || 0) + 1
        byStatus[level.status] = (byStatus[level.status] || 0) + 1
        if (only && level.status !== only) continue
        rows.push({
          unitId: unit.unitId,
          unitName: unit.unitName,
          levelId: level.levelId,
          levelName: level.levelName,
          score: level.score,
          status: level.status,
        })
      }
      unitRows.push(tally)
    }
    // 一次整卷 400 关，全量返回会刷屏：默认只给前 60 条 + 按套题汇总
    return {
      summary: planSummary(),
      total: rows.length,
      byStatus,
      units: unitRows,
      truncated: rows.length > 60,
      levels: rows.slice(0, 60),
    }
  }

  function stop() {
    state.stopped = true
    log.warn('收到停止请求，当前关卡结束后停止')
  }

  // ---- 计划构建 ----
  async function planFromUnits(unitIds, mode) {
    // 每套题一个 unitInfo 请求，串行跑 20 套要 20 个来回；并发拉（Promise.all 保序）
    const units = await Promise.all(
      unitIds.map(async (uid) => {
        const info = await fif.unitInfo(uid, 0)
        const levels = (info.levelList || []).map((l) => ({
          levelId: l.levelId,
          levelName: l.levelName || l.name || l.levelId,
          score: l.levelScore ?? null,
          status: 'pending',
        }))
        return { unitId: uid, unitName: info.name || uid, taskId: 0, levels }
      }),
    )
    return { kind: 'self', mode, units, startedAt: Date.now(), finishedAt: null }
  }

  async function planFromTasks(tasks, mode) {
    const units = []
    for (const task of tasks) {
      const { units: taskUnits } = await fif.taskDetail(task.id)
      for (const unit of taskUnits) {
        const uid = unit.unitid || unit.unitId || unit.id
        const info = await fif.unitInfo(uid, task.taskId || task.id)
        const levels = (info.levelList || []).map((l) => ({
          levelId: l.levelId,
          levelName: l.levelName || l.name || l.levelId,
          score: l.levelScore ?? null,
          status: 'pending',
        }))
        units.push({ unitId: uid, unitName: unit.unitName || info.name || uid, taskId: task.id, taskName: task.taskName || task.name, levels })
      }
    }
    return { kind: 'teacher', mode, units, startedAt: Date.now(), finishedAt: null }
  }

  async function expandVolume(volumeId) {
    const { units } = await fif.bankUnits(volumeId, 1, config.bankPageSize)
    return units.map((u) => String(u.id)).filter(Boolean)
  }

  async function runLevel({ task, unit, user, level, mode }) {
    state.current = { taskId: task.id, taskName: task.taskName || task.name, unitName: unit.unitName, levelId: level.levelId, levelName: level.levelName }
    const detail = await fif.describeLevel(level)
    log.step(
      `关卡「${detail.levelName}」题型=${detail.kind}${detail.showtype ? `(${detail.showtype})` : ''} 现有分数=${detail.score} 文本段=${detail.segments.length} 题=${detail.questions.length}`,
    )

    const want = mode === 'all' ? detail.kind : mode
    if (want === 'listening' && detail.kind !== 'listening') {
      return { ok: false, skipped: true, reason: `关卡题型为 ${detail.kind}，不按听力处理` }
    }
    if (want === 'reading' && detail.kind !== 'reading') {
      return { ok: false, skipped: true, reason: `关卡题型为 ${detail.kind}，不按朗读处理` }
    }

    if (detail.kind === 'listening') {
      return await listening.solve({ task, unit, user, level, qcontent: detail.qcontent })
    }
    return await reading.solve({ task, unit, user, level, segments: detail.segments, detail })
  }

  async function runPlan(plan, user, opts = {}) {
    // 只统计"真正执行"的关卡：已达标 / 进度里已完成的不算
    const maxLevels = Number(opts.maxLevels || config.maxLevels || 0)
    // 显式传 skipPattern（含空串）就听用户的；没传则用配置里的，再退回"已知跑不通的题型"
    const skipPattern =
      opts.skipPattern != null
        ? String(opts.skipPattern)
        : String(config.skipPattern || config.autoSkipPattern || '')
    const skipRe = skipPattern ? new RegExp(skipPattern, 'i') : null
    let executed = 0
    // 同一题型连续失败 2 次 → 本轮剩余同类关卡自动跳过，避免在已知跑不通的题型上反复耗时间
    const failStreak = new Map()
    for (const unit of plan.units) {
      if (state.stopped) break
      const task = { id: unit.taskId || 0, taskId: unit.taskId || 0, taskName: unit.taskName || '自主学习', name: unit.taskName || '自主学习' }
      const unitRef = { unitid: unit.unitId, unitName: unit.unitName }
      for (const level of unit.levels) {
        if (state.stopped) break
        if (maxLevels && executed >= maxLevels) {
          log.info(`已跑满 ${maxLevels} 关，按计划停止`)
          state.stopped = true
          break
        }

        // 命中跳过规则（做不了的题型）→ 直接跳过，不占 maxLevels 名额
        if (skipRe && skipRe.test(String(level.levelName || ''))) {
          level.status = 'skipped'
          log.info(`关卡「${level.levelName}」命中跳过规则，跳过（规则：${skipPattern}）`)
          await savePlan()
          continue
        }

        // 同类题型已连续失败 2 次 → 本轮不再尝试
        const streak = failStreak.get(level.levelName) || 0
        if (streak >= 2) {
          level.status = 'skipped'
          log.warn(`关卡「${level.levelName}」已连续失败 ${streak} 次，本轮跳过同类关卡`)
          await savePlan()
          continue
        }

        // 已经达标（平台分数）或进度里做过 → 直接跳过
        if (Number(level.score || 0) >= config.targetScore) {
          level.status = 'skipped'
          log.info(`关卡「${level.levelName}」已达标(${level.score})，跳过`)
          await savePlan()
          continue
        }
        const key = levelKey(task.id, unit.unitId, level.levelId)
        if (config.resume) {
          const done = progress.levels[key]
          if (done && done.ok && Number(done.score ?? 0) >= config.targetScore) {
            level.status = 'skipped'
            log.info(`关卡「${level.levelName}」进度里已完成(${done.score})，跳过`)
            await savePlan()
            continue
          }
        }

        try {
          await session.keepAlive()
        } catch (err) {
          log.warn(`保活检查失败：${describeError(err)}`)
        }

        executed += 1
        level.status = 'running'
        await savePlan()
        try {
          let result = await runLevel({ task, unit: unitRef, user, level, mode: plan.mode })
          // 风控拦截（direct-blocked）重试也没用；其余失败重试一次（长音频、成绩单解析偶发失败很常见）
          if (!result.ok && !result.skipped && result.errorCode !== 'direct-blocked') {
            log.warn(`关卡「${level.levelName}」未成功（${result.errorCode || 'unknown'}），重试一次`)
            await sleep(1500)
            result = await runLevel({ task, unit: unitRef, user, level, mode: plan.mode })
          }
          const got = result.score ?? result.total ?? null
          const prevScore = typeof level.score === 'number' ? level.score : null
          level.status = result.ok ? 'done' : 'failed'
          level.score = got ?? level.score
          // 平台按最后一次提交计分，重跑可能把高分刷低，这里明确提示
          if (got !== null && prevScore !== null && got < prevScore) {
            log.warn(`关卡「${level.levelName}」分数下降 ${prevScore} → ${got}（平台按最后一次提交计分，重跑有风险）`)
          }
          if (result.ok) failStreak.delete(level.levelName)
          else failStreak.set(level.levelName, (failStreak.get(level.levelName) || 0) + 1)
          state.results.push({ at: Date.now(), unitName: unit.unitName, levelName: level.levelName, levelId: level.levelId, ...result })
          progress.levels[key] = { at: Date.now(), ok: Boolean(result.ok), score: got, levelName: level.levelName, unitName: unit.unitName }
          await saveProgress()
          await savePlan()
          log[result.ok ? 'info' : 'warn'](
            `关卡「${level.levelName}」→ ${result.ok ? '完成' : '未完成'}${got !== null ? `（${got} 分）` : ''}${result.reason ? `：${result.reason}` : ''}`,
          )
        } catch (err) {
          const msg = describeError(err)
          level.status = 'failed'
          state.results.push({ at: Date.now(), unitName: unit.unitName, levelName: level.levelName, levelId: level.levelId, ok: false, reason: msg })
          progress.levels[key] = { at: Date.now(), ok: false, score: null, levelName: level.levelName, error: msg }
          await saveProgress()
          await savePlan()
          log.error(`关卡「${level.levelName}」异常：${msg}`)
        }
        await sleep(1200)
      }
    }
    plan.finishedAt = Date.now()
    await savePlan()
    if (executed === 0) {
      log.warn('本轮没有需要执行的关卡（全部已达标或被跳过）；想强制重跑可提高 targetScore 或清进度')
    }
    // 一轮跑完给一行总结，不用再翻 results 数组
    const tally = { done: 0, failed: 0, skipped: 0 }
    const scores = []
    for (const unit of plan.units) {
      for (const level of unit.levels) {
        if (tally[level.status] != null) tally[level.status] += 1
        if (level.status === 'done' && typeof level.score === 'number') scores.push(level.score)
      }
    }
    const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null
    log.info(
      `本轮结束：完成 ${tally.done} / 跳过 ${tally.skipped} / 失败 ${tally.failed}${avg !== null ? `，平均 ${avg} 分` : ''}`,
    )
  }

  async function runOnce({ taskId, unitId, unitIds, volumeId, mode = 'all', maxLevels, skipPattern }) {
    await loadProgress()

    let selfUnits = Array.isArray(unitIds) && unitIds.length ? unitIds.slice() : unitId ? [unitId] : null
    if (volumeId) {
      const expanded = await expandVolume(volumeId)
      log.info(`题库卷 ${volumeId} 展开为 ${expanded.length} 套题`)
      selfUnits = selfUnits ? selfUnits.concat(expanded) : expanded
    }

    const login = await session.ensureLogin()
    if (!login.ok) return { ok: false, reason: login.reason || '未登录' }
    const user = login.user

    if (selfUnits) {
      log.info(`自主学习/题库单元 ${selfUnits.length} 个，用户 ${user.realName || user.userName || user.userId}`)
      state.plan = await planFromUnits(selfUnits, mode)
      await savePlan()
      const totalLevels = state.plan.units.reduce((n, u) => n + u.levels.length, 0)
      log.info(`计划 ${state.plan.units.length} 套 / ${totalLevels} 关（已达标与不支持的题型会自动跳过）`)
      await runPlan(state.plan, user, { maxLevels, skipPattern })
      return { ok: true }
    }

    const { user: taskUser, tasks } = await fif.taskList(1, 1)
    log.info(`登录用户 ${taskUser.realName || taskUser.userName || taskUser.userId}，进行中任务 ${tasks.length} 个`)
    if (!tasks.length) return { ok: false, reason: '没有进行中的 AI 任务' }

    const targets = taskId ? tasks.filter((t) => String(t.id) === String(taskId) || String(t.taskId) === String(taskId)) : tasks
    if (!targets.length) return { ok: false, reason: `未找到任务 ${taskId}` }

    state.plan = await planFromTasks(targets, mode)
    await savePlan()
    await runPlan(state.plan, taskUser, { maxLevels, skipPattern })
    return { ok: true }
  }

  /** 只生成计划不执行（看清"要跑什么"）。 */
  async function prepare(opts = {}) {
    await loadProgress()
    const login = await session.ensureLogin()
    if (!login.ok) return { ok: false, reason: login.reason || '未登录' }
    const mode = opts.mode || 'all'

    let selfUnits = Array.isArray(opts.unitIds) && opts.unitIds.length ? opts.unitIds.slice() : opts.unitId ? [opts.unitId] : null
    if (opts.volumeId) {
      const expanded = await expandVolume(opts.volumeId)
      selfUnits = selfUnits ? selfUnits.concat(expanded) : expanded
    }
    if (selfUnits) {
      state.plan = await planFromUnits(selfUnits, mode)
    } else {
      const { tasks } = await fif.taskList(1, 1)
      const targets = opts.taskId ? tasks.filter((t) => String(t.id) === String(opts.taskId)) : tasks
      state.plan = await planFromTasks(targets, mode)
    }
    await savePlan()
    return { ok: true, plan: planDetail() }
  }

  function start(opts = {}) {
    if (state.running) return { started: false, reason: '已有任务在跑', status: status() }
    state.running = true
    state.stopped = false
    state.phase = 'running'
    state.startedAt = Date.now()
    state.finishedAt = 0
    state.error = ''
    state.results = []
    state.plan = null

    ;(async () => {
      try {
        const result = await runOnce(opts)
        if (!result.ok) {
          state.error = result.reason || '未执行'
          state.phase = 'failed'
        } else {
          state.phase = state.stopped ? 'stopped' : 'done'
        }
      } catch (err) {
        state.error = describeError(err)
        state.phase = 'failed'
        log.error(`runner 失败：${state.error}`)
      } finally {
        state.running = false
        state.current = null
        state.finishedAt = Date.now()
        await savePlan()
      }
    })()

    return { started: true, status: status() }
  }

  async function resetProgress() {
    progress = { version: 1, levels: {} }
    progressLoaded = true
    await saveProgress()
    return { ok: true, file: config.progressFile }
  }

  async function progressSummary() {
    await loadProgress()
    const rows = Object.entries(progress.levels)
    return {
      file: config.progressFile,
      total: rows.length,
      done: rows.filter(([, v]) => v.ok).length,
      levels: rows.slice(-200).map(([key, v]) => ({ key, ...v })),
    }
  }

  return { start, prepare, status, planDetail, stop, resetProgress, progressSummary }
}
