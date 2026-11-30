import { afterEach, describe, expect, it } from 'vitest'

import { calendarDaysBetween, formatDateTime, setDisplayTimeZone, wallClock } from '@admin/i18n'

import { toWallTime, wallTimeToIso } from './wall-time'

/**
 * 公告与开放应用的选择器值按**显示时区**进出（不是浏览器时区）。
 * 测试进程的时区由 `TZ` 定，这里刻意把显示时区设成和它无关的几个，
 * 「碰巧和浏览器同一个时区所以对了」就测不出来。
 */
afterEach(() => setDisplayTimeZone(null))

describe('wallTimeToIso / toWallTime', () => {
  it('东八区：18:00 墙上时间 = 10:00Z', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(wallTimeToIso('2026-11-01 18:00:00')).toBe('2026-11-01T10:00:00.000Z')
  })

  it('按显示时区解释，不按进程（浏览器）时区', () => {
    setDisplayTimeZone('America/Sao_Paulo')
    expect(wallTimeToIso('2026-11-01 18:00:00')).toBe('2026-11-01T21:00:00.000Z')
  })

  it('夏令时边界两侧都对（纽约 2026-03-08 02:00 跳到 03:00）', () => {
    setDisplayTimeZone('America/New_York')
    expect(wallTimeToIso('2026-03-07 12:00:00')).toBe('2026-03-07T17:00:00.000Z') // EST -5
    expect(wallTimeToIso('2026-03-09 12:00:00')).toBe('2026-03-09T16:00:00.000Z') // EDT -4
    // 估计值（03:30Z）还在切换点之前、按 EST 推出来是 08:30Z = 04:30 EDT —— 只推一次就差一小时，
    // 第二次复核才落到 07:30Z = 03:30 EDT
    expect(wallTimeToIso('2026-03-08 03:30:00')).toBe('2026-03-08T07:30:00.000Z')
  })

  it('来回一趟不变：接口的 ISO → 选择器 → ISO', () => {
    for (const tz of ['Asia/Shanghai', 'Europe/London', 'America/New_York', 'Asia/Kolkata']) {
      setDisplayTimeZone(tz)
      const iso = '2026-07-15T06:30:00.000Z'
      const wall = toWallTime('2026-07-15T06:30:00+00:00')
      expect(wall).toBe(formatDateTime(iso))
      expect(wallTimeToIso(wall)).toBe(iso)
    }
  })

  it('空值 / 坏值：不过期，不抛', () => {
    expect(wallTimeToIso(undefined)).toBeNull()
    expect(wallTimeToIso('')).toBeNull()
    expect(wallTimeToIso('2026-11-01')).toBeNull()
    expect(toWallTime(null)).toBeUndefined()
    expect(toWallTime('')).toBeUndefined()
  })
})

/** `@admin/i18n` 的「现在」入口（#474）：期望值按显示时区写死，和测试进程在哪个时区无关 */
describe('wallClock / calendarDaysBetween', () => {
  // 北京 2026-11-30 09:56:11 = UTC 01:56:11 = 洛杉矶 11-29 17:56:11
  const AT = Date.UTC(2026, 10, 30, 1, 56, 11)

  it('按显示时区读出年月日时分秒（月份从 1 起）', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(wallClock(AT)).toEqual({ year: 2026, month: 11, day: 30, hour: 9, minute: 56, second: 11 })
    setDisplayTimeZone('America/Los_Angeles')
    expect(wallClock(AT)).toEqual({ year: 2026, month: 11, day: 29, hour: 17, minute: 56, second: 11 })
  })

  it('认接口下发的 ISO 串；解析不出来给 null', () => {
    setDisplayTimeZone('UTC')
    expect(wallClock('2026-11-30T09:56:11+08:00')).toEqual({ year: 2026, month: 11, day: 30, hour: 1, minute: 56, second: 11 })
    expect(wallClock('不是时间')).toBeNull()
  })

  it('午夜读成 0 点', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(wallClock(Date.UTC(2026, 10, 29, 16, 0, 0))?.hour).toBe(0)
  })

  it('隔几个自然日按显示时区算：同两个时刻，北京同一天、UTC 差一天', () => {
    const conv = '2026-11-30T01:00:00+08:00'
    const now = Date.UTC(2026, 10, 30, 1, 30)
    setDisplayTimeZone('Asia/Shanghai')
    expect(calendarDaysBetween(conv, now)).toBe(0)
    setDisplayTimeZone('UTC')
    expect(calendarDaysBetween(conv, now)).toBe(1)
    expect(calendarDaysBetween('不是时间', now)).toBeNull()
  })

  it('跨夏令时也按日历算（纽约 2026-03-08 少一小时，仍是 1 天）', () => {
    setDisplayTimeZone('America/New_York')
    expect(calendarDaysBetween('2026-03-07T12:00:00-05:00', '2026-03-08T12:00:00-04:00')).toBe(1)
  })
})
