import { afterEach, describe, expect, it } from "vitest"

import { getDateTimePickerTimeZone, setDateTimePickerTimeZone, wallNow, wallToday } from "./wall-clock"

/**
 * 「现在」按显示时区装进盒子（#474）。
 *
 * 期望值都写成「这个时刻在这个时区里是几点」的固定答案，和跑测试的机器在哪个时区无关：
 * 实现要是偷偷读了进程（浏览器）的本地字段，上海和洛杉矶两组里至少有一组在任何一台机器上都会红。
 */
const fields = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]

// 北京时间 2026-11-30 09:56:11 = 2026-11-30T01:56:11Z = 洛杉矶 11-29 17:56:11
const AT = Date.UTC(2026, 10, 30, 1, 56, 11)

afterEach(() => setDateTimePickerTimeZone(null))

describe("wallNow / wallToday", () => {
  it("同一个时刻，按传入的显示时区读出各自的墙上时间", () => {
    expect(fields(wallNow(AT, "Asia/Shanghai"))).toEqual([2026, 11, 30, 9, 56, 11])
    expect(fields(wallNow(AT, "America/Los_Angeles"))).toEqual([2026, 11, 29, 17, 56, 11])
    expect(fields(wallNow(AT, "UTC"))).toEqual([2026, 11, 30, 1, 56, 11])
  })

  it("今天：显示时区里的那一天的零点", () => {
    expect(fields(wallToday(AT, "Asia/Shanghai"))).toEqual([2026, 11, 30, 0, 0, 0])
    expect(fields(wallToday(AT, "America/Los_Angeles"))).toEqual([2026, 11, 29, 0, 0, 0])
  })

  it("不传时区就用宿主设的显示时区；设空回到跟浏览器", () => {
    setDateTimePickerTimeZone("Asia/Kolkata")
    expect(getDateTimePickerTimeZone()).toBe("Asia/Kolkata")
    expect(fields(wallNow(AT))).toEqual([2026, 11, 30, 7, 26, 11])
    setDateTimePickerTimeZone(null)
    expect(getDateTimePickerTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")
  })

  it("午夜读成 0 点，不是 24 点", () => {
    // 北京时间 2026-11-30 00:00:00
    expect(fields(wallNow(Date.UTC(2026, 10, 29, 16, 0, 0), "Asia/Shanghai"))).toEqual([2026, 11, 30, 0, 0, 0])
  })

  it("收 Date 也收毫秒数", () => {
    expect(fields(wallNow(new Date(AT), "Asia/Shanghai"))).toEqual(fields(wallNow(AT, "Asia/Shanghai")))
  })
})
