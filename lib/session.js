// 登录与会话保活：CAS 的 session cookie 一关浏览器就没了，所以每次跑批前都要确认会话，
// 掉了就用配置里的账号密码自动重登（autoLogin）。
import { H5_URL, LOGIN_URL } from './browser.js'
import { sleep } from './log.js'
import { tokenExpiresAt } from './fif.js'

export function createSession({ browser, fif, config, logger }) {
  let lastLoginAt = 0
  let lastUser = null

  async function grabToken(page) {
    try {
      return await page.evaluate(() => ({
        token: localStorage.getItem('Authorization') || '',
        source: localStorage.getItem('source') || '',
      }))
    } catch {
      return { token: '', source: '' }
    }
  }

  /** 打开登录页 → 填表 → 登录 → 进 H5 抓 localStorage 里的 token。 */
  async function login(user, pass) {
    if (!user || !pass) return { ok: false, reason: '缺少账号或密码' }
    const uiCfg = config.ui || {}
    const ctx = await browser.ensureContext()
    const page = await ctx.newPage()
    try {
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 })
      await page.fill(uiCfg.loginUser || 'input[name="user"]', String(user))
      await page.fill(uiCfg.loginPass || 'input[name="pass"]', String(pass))
      await page.getByRole('button', { name: uiCfg.loginButton || '登录' }).click().catch(() => {})
      await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {})
      await page.waitForTimeout(2500)

      let auth = { token: '', source: '' }
      try {
        const popupPromise = page.waitForEvent('popup', { timeout: 15_000 }).catch(() => null)
        await page.getByText(uiCfg.appEntry || 'FiF口语训练系统', { exact: true }).first().click({ timeout: 8000 }).catch(() => {})
        const popup = await popupPromise
        const target = popup || (await browser.ensureH5Page())
        await target.waitForLoadState('domcontentloaded').catch(() => {})
        await target.waitForTimeout(2000)
        auth = await grabToken(target)
        if (popup) await popup.close().catch(() => {})
      } catch (err) {
        logger?.warn(`点击应用入口失败：${err?.message || err}`)
      }
      if (!auth.token) {
        const h5 = await browser.ensureH5Page()
        await sleep(1200)
        auth = await grabToken(h5)
      }
      if (!auth.token) return { ok: false, reason: '登录后没有拿到 Authorization，请用 fif_open 手动登录一次' }

      const userInfo = await fif.userInfo()
      lastLoginAt = Date.now()
      lastUser = userInfo
      logger?.info(`登录成功：${userInfo.realName || userInfo.userName || userInfo.userId}`)
      return { ok: true, userId: userInfo.userId, name: userInfo.realName || userInfo.userName, source: auth.source, expiresAt: tokenExpiresAt(auth.token) }
    } finally {
      await page.close().catch(() => {})
    }
  }

  async function isLoggedIn() {
    try {
      const user = await fif.userInfo()
      lastUser = user
      return { ok: true, user }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  /**
   * 确保会话可用：先试接口，失败再用配置凭据自动重登。
   * @returns {Promise<{ok:boolean, user?:object, reason?:string, relogged?:boolean}>}
   */
  async function ensureLogin({ force = false } = {}) {
    if (!force && browser.isAlive()) {
      const check = await isLoggedIn()
      if (check.ok) return { ok: true, user: check.user }
      logger?.warn(`登录态失效：${String(check.error || '').slice(0, 200)}`)
    }
    if (!config.autoLogin) return { ok: false, reason: '登录态失效且未开启 autoLogin' }
    const { user, pass } = config.credentials
    if (!user || !pass) {
      return { ok: false, reason: '登录态失效，且没有配置账号密码（config.credentials 或环境变量 FIF_USER/FIF_PASS）' }
    }
    logger?.step('自动重新登录…')
    const res = await login(user, pass)
    if (!res.ok) return { ok: false, reason: res.reason }
    return { ok: true, user: lastUser, relogged: true, expiresAt: res.expiresAt }
  }

  /** token 快过期（默认 10 分钟内）就主动重登，避免跑到一半 401。 */
  async function keepAlive(marginMs = 10 * 60_000) {
    try {
      const auth = await browser.readAuth()
      const exp = tokenExpiresAt(auth.token)
      if (exp && exp - Date.now() < marginMs) {
        logger?.step('token 即将过期，提前重登')
        return await ensureLogin({ force: true })
      }
    } catch {
      /* 读不到就交给接口判断 */
    }
    return { ok: true }
  }

  return { login, ensureLogin, isLoggedIn, keepAlive, lastUser: () => lastUser, lastLoginAt: () => lastLoginAt }
}
