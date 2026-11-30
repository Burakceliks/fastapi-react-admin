/**
 * 「现在」在**显示时区**里的墙上时间 —— 日历、日期 / 时间选择器的「今天 / 此刻 / 本月 / 今年」唯一的来源（#474）。
 *
 * 本包的选择器把 `Date` 当成「年月日时分秒的盒子」用：`new Date(2026, 10, 30, 9, 0)` 的本地字段读出来就是
 * 显示时区的 09:00，对外的值串也按显示时区解释（见 `datetime-picker.tsx` 头注释）。这套约定里有一个陷阱：
 *
 * ```ts
 * parseDateStr("2026-11-30 09:00").getHours()  // ✅ 9 —— 盒子里装的就是显示时区的读数
 * new Date().getHours()                        // ❌ 浏览器时区的钟点，不是显示时区的
 * ```
 *
 * 两行长得一模一样。显示时区默认跟着浏览器走，开发机 / CI / 绝大多数用户两者相同，错的那行算出来也对 ——
 * 只有在个人中心把时区设得和设备不同才露馅：定时发布推迟几小时、凭证一存就过期。#404、#332、#474
 * 是同一个错在三个地方各修一次，所以「现在」收成这一个入口，`pnpm arch:check` 的 `local-now` 拦住裸的 `new Date()`。
 *
 * 显示时区由宿主注入（`setDateTimePickerTimeZone`，platform 在 `auth/queries.ts` 拿到 `/me` 时设）；
 * 本包对 workspace 零依赖（见 `packages/ui/AGENTS.md`），所以不读 `@admin/i18n` 那一份，自己存一份。
 */

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

let displayTimeZone = browserTimeZone()

/** 宿主设显示时区；传空就回到跟浏览器 */
export function setDateTimePickerTimeZone(timeZone: string | null | undefined): void {
  displayTimeZone = timeZone || browserTimeZone()
}

export function getDateTimePickerTimeZone(): string {
  return displayTimeZone
}

/**
 * 某个时刻（默认现在）在显示时区里的墙上时间，装进一个 `Date` 盒子：它的本地字段就是显示时区的读数。
 *
 * ⚠️ 显示时区的某个钟点恰好落在**浏览器时区**夏令时跳过的那一小时里时，盒子会被 `Date` 进位一小时
 * （一年一次、只在两个时区都有夏令时且不同步时）。
 */
export function wallNow(at: number | Date = Date.now(), timeZone: string = displayTimeZone): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at)
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  // 个别引擎在 h23 下仍把午夜写成 24
  return new Date(part("year"), part("month") - 1, part("day"), part("hour") % 24, part("minute"), part("second"))
}

/** 显示时区里的今天（零点的盒子） */
export function wallToday(at: number | Date = Date.now(), timeZone: string = displayTimeZone): Date {
  const n = wallNow(at, timeZone)
  return new Date(n.getFullYear(), n.getMonth(), n.getDate())
}
