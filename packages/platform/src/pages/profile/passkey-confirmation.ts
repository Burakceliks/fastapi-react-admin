import { ApiError } from '@admin/api'

/**
 * 添加通行密钥时「本人再确认」换来的那份注册挑战（#470）。
 *
 * 🔴 再确认那一步（`POST /me/passkeys/options`）成功就**用掉了**动态码 / 恢复码：服务端记下时间片、把恢复码标成已用，
 * 请求返回即提交 —— 而浏览器那一步还没开始。浏览器弹窗被取消 / 超时之后，如果再取一次挑战，要的是一个**新**码：
 * 原样重试必报「动态码不对」，用恢复码的每试一次白烧一个。所以挑战要留着，再点「添加」直接拿它重来。
 *
 * 能留多久由服务端定：挑战在 Redis 里活 `PASSKEY_CHALLENGE_SECONDS`，交注册结果时 `GETDEL`。
 * 同一个值就是 options 里的 `timeout`（毫秒），留的时候提前一点，别卡在边上交过去撞「操作已过期」。
 */
export type PasskeyConfirmation = { options: Record<string, unknown>; until: number }

/** 提前多久当它过期 */
const MARGIN_MS = 10_000
/** options 里没有 `timeout` 时按多久算（服务端默认的挑战有效期比这长） */
const FALLBACK_MS = 60_000

export function confirmationFrom(options: Record<string, unknown>, now: number): PasskeyConfirmation {
  const timeout = typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : FALLBACK_MS
  return { options, until: now + Math.max(0, timeout - MARGIN_MS) }
}

export function stillValid(c: PasskeyConfirmation | null, now: number): c is PasskeyConfirmation {
  return c !== null && now < c.until
}

/**
 * 交给浏览器的 options：`timeout` 换成**还剩**多久。原样交的话重试时浏览器弹窗按完整时长等，
 * 可能比服务端那份挑战活得久 —— 人按完指纹才撞「操作已过期」，又得重新要码
 */
export function optionsForAttempt(c: PasskeyConfirmation, now: number): Record<string, unknown> {
  return { ...c.options, timeout: Math.max(1, c.until - now) }
}

/**
 * 第二步失败之后这份挑战还留不留。
 *
 * - 浏览器那一步的错（取消 / 超时 / 这台设备已经加过 / 网址不对）没碰服务端，挑战还在 → 留
 * - 交到服务端的那一次（`ApiError`）：注册接口一进来就 `GETDEL` 了挑战，不管后面成没成 → 丢，下次重新确认。
 *   网络错误也是 `ApiError`（`isNetwork`）：请求可能已经到了服务端、只是响应丢了，同样当挑战没了处理
 */
export function keepAfterFailure(err: unknown): boolean {
  return !(err instanceof ApiError)
}
