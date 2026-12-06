// 内存环形日志：工具结果、后台 runner 与面板共用一份。

/** 日志脱敏：把可能混进消息里的令牌/密钥/密码值打掉，只留字段名 */
export function redact(text) {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1***')
    .replace(/((?:password|passwd|accessKeySecret|securityToken|sessionToken|token)\s*[:=]\s*["']?)[^\s"',;}]{6,}/gi, '$1***')
}

export function createLog(limit = 2000) {
  /** @type {{t:number,at:string,level:string,msg:string}[]} */
  const lines = []
  const listeners = new Set()

  function push(level, msg) {
    const t = Date.now()
    // at 是给人看的时间戳（毫秒 t 留给程序比对），省得每次自己换算
    const line = { t, at: new Date(t).toTimeString().slice(0, 8), level, msg: redact(msg).slice(0, 4000) }
    lines.push(line)
    if (lines.length > limit) lines.splice(0, lines.length - limit)
    for (const fn of listeners) {
      try {
        fn(line)
      } catch {
        /* 监听器异常不影响主流程 */
      }
    }
    return line
  }

  return {
    info: (m) => push('info', m),
    step: (m) => push('step', m),
    warn: (m) => push('warn', m),
    error: (m) => push('error', m),
    push,
    tail: (n = 80) => lines.slice(-Math.max(1, Math.min(limit, n))),
    all: () => lines.slice(),
    clear: () => {
      lines.length = 0
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

export function describeError(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  const parts = []
  if (err.message) parts.push(err.message)
  else parts.push(String(err))
  if (err.stack && !err.message) parts.push(err.stack.split('\n').slice(0, 3).join(' | '))
  return parts.join(' :: ').slice(0, 2000)
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
