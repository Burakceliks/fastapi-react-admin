import { calendarDaysBetween } from '@admin/i18n'

/**
 * 按「最近」把会话分段。
 *
 * 🔴 这一步不是装饰，是这份列表能不能用的前提：会话标题默认都是「新对话」，
 * 实测一屏 45 条**全都叫同一个名字**，唯一的区分是第二行那个时间戳 ——
 * 于是人要做的事变成"用眼睛做二分查找"。分了段之后，"今天"那一段通常只有
 * 三五条，而那几乎总是要找的那一条。
 *
 * 分段口径刻意粗（今天 / 昨天 / 最近 7 天 / 更早），不做"3 天前"这种精确档：
 * 档位越多每段越少，段标题本身就变成了新的噪音。
 */
export const BUCKETS = ['今天', '昨天', '最近 7 天', '更早'] as const
export type Bucket = (typeof BUCKETS)[number]

/** 分段只看这两个时间 */
export type Recent = { updated_time?: string | null; created_time: string }

export function bucketOf(iso: string, now: number): Bucket {
  // 按**自然日**算，不是 24 小时：23:50 发的会话到第二天 00:10 应该落进「昨天」，
  // 而不是还算「今天」——人对"昨天"的理解是日历上的昨天。
  // 🔴 「哪一天」按显示时区切，和同一行用 `formatDateTime` 印的时间同一个时区（#474）：原来用 Date 的本地字段，
  // 显示时区和设备不同时，行上写着今天 01:00，人却在「昨天」那一组
  const days = calendarDaysBetween(iso, now)
  if (days === null) return '更早'
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days <= 7) return '最近 7 天'
  return '更早'
}

export function groupByRecency<T extends Recent>(conversations: T[], now: number = Date.now()): [Bucket, T[]][] {
  const map = new Map<Bucket, T[]>()
  for (const c of conversations) {
    const key = bucketOf(c.updated_time ?? c.created_time, now)
    const list = map.get(key)
    if (list) list.push(c)
    else map.set(key, [c])
  }
  // 按固定顺序输出，空段不出现 —— 顺序跟着数据走的话，段标题会在刷新之间跳动
  return BUCKETS.filter((b) => map.has(b)).map((b) => [b, map.get(b)!])
}
