// dsh-fif-oral-pro：FiF 口语训练系统（fifedu.com）全能插件 Host 半。
// 覆盖：教师 AI 任务 / 自主学习 / 题库套题；听力走"取答案→填涂提交"，口语走"TTS→注入麦克风→提交"。
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from './lib/config.js'
import { createLog, describeError } from './lib/log.js'
import { createBrowserHost } from './lib/browser.js'
import { createFifClient } from './lib/fif.js'
import { createSession } from './lib/session.js'
import { createUi } from './lib/ui.js'
import { createTts } from './lib/tts.js'
import { createReadingSolver } from './lib/reading.js'
import { createDirectSolver } from './lib/direct.js'
import { createListeningSolver } from './lib/listening.js'
import { createRunner } from './lib/runner.js'
import { registerTools } from './lib/tools.js'

export const inject = ['tools', 'skills']

/** 把 skills/fif-oral.md 注册成随插件分发、可被模型直接加载的 skill。 */
async function registerSkill(ctx, pluginRoot, log) {
  const file = join(pluginRoot, 'skills', 'fif-oral.md')
  const raw = await readFile(file, 'utf8')
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  const meta = m ? m[1] : ''
  const body = (m ? m[2] : raw).trim()
  const pick = (key) => {
    const hit = meta.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
    return hit ? hit[1].trim() : ''
  }
  const name = pick('name') || 'fif-oral'
  const description = pick('description') || 'FiF 口语训练系统任务执行手册'
  const whenToUse = pick('whenToUse') || undefined
  const dispose = ctx.skills.register({
    name,
    description,
    whenToUse,
    content: body,
    invocation: { modelInvocable: true, userInvocable: true },
  })
  log.info(`已注册 skill「${name}」`)
  return dispose
}

export function apply(ctx, rawConfig) {
  const pluginRoot = dirname(fileURLToPath(import.meta.url))
  const config = resolveConfig(rawConfig, pluginRoot)
  const log = createLog()

  mkdir(config.workDir, { recursive: true }).catch(() => {})

  const browser = createBrowserHost({ config, logger: log })
  const fif = createFifClient({ browser, logger: log, config })
  const session = createSession({ browser, fif, config, logger: log })
  const ui = createUi({ browser, logger: log, config })
  const tts = createTts(config, log)
  const direct = createDirectSolver({ browser, fif, logger: log, config })
  const reading = createReadingSolver({ browser, ui, tts, logger: log, config, fif, direct })
  const listening = createListeningSolver({ browser, ui, tts, logger: log, config })
  const runner = createRunner({ fif, session, reading, listening, tts, log, config, browser })

  registerTools({ ctx, config, log, browser, fif, session, ui, tts, reading, listening, runner, direct })

  ctx.effect(() => () => browser.close().catch(() => {}), 'fif-oral-pro.browser')

  registerSkill(ctx, pluginRoot, log).catch((err) => log.warn(`skill 注册失败：${describeError(err)}`))

  ctx.logger?.info?.('fif-oral-pro: 已加载（profile=%s, voice=%s）', config.profileDir, config.voice)
}
