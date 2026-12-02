import type { Locator, Page } from "@playwright/test"

import { expect, test } from "../fixtures/base"

/**
 * 日期 / 时间选择（#266 的 P0–P3，以及它关掉的 #264 #265）。
 *
 * 打的是组件沙箱，不是某个业务页：日期组件有四个调用方（公告、开放应用、审批表单、
 * 查询区），交互全在 `packages/ui` 里，测一次组件就替四处守住同一批行为。
 * 沙箱的演示下面把**真实的值**打成 `dt-demo-value` —— 这些用例断言的都是「值是什么」，
 * 不是「界面像不像」：草稿没提交、半截区间没丢、整月边界差一天，界面上都看不出来。
 *
 * 浮层是 portal 出去的，不在页面那个 tab 里，所以面板用 `page.getByTestId` 找；
 * 页面里的东西按 routeId 锁（硬纪律 5：隐藏的 tab 也在文档树里）。
 */

const SANDBOX = "/sandbox/components"
const TAB = '[data-tab="/_auth/sandbox/components"]'
test.use({ locale: "en-US" })

async function openDemo(page: Page, id: "datetime-picker" | "calendar") {
  await page.goto(`${SANDBOX}?c=${id}`)
  const tab = page.locator(TAB)
  await expect(tab.getByTestId("knob-panel")).toBeVisible()
  return tab
}

/** 沙箱旋钮：单选组点那个选项的字，开关按目标状态拨 */
async function pick(tab: Locator, knob: string, option: string) {
  await tab.getByTestId(`knob-${knob}`).getByText(option, { exact: true }).click()
}
async function toggle(tab: Locator, knob: string, on: boolean) {
  const sw = tab.getByTestId(`knob-${knob}`)
  if ((await sw.getAttribute("aria-checked")) !== String(on)) await sw.click()
}

/** 面板里本月（不含上下月余日）的某一天。双月时取左边那个月 */
const day = (panel: Locator, n: number) =>
  panel.locator("td:not([data-outside]) button").filter({ hasText: new RegExp(`^${n}$`) }).first()

const valueOf = async (tab: Locator) => JSON.parse((await tab.getByTestId("dt-demo-value").textContent()) ?? "null")

/**
 * 「今天 / 本月 / 今年」的期望值要按**显示时区**算 —— #474 之后组件就是这么取的。
 * 显示时区是账号设置（种子里 admin 是 Asia/Shanghai），CI 机器却是 UTC：用测试进程本地的 `new Date()` 算期望，
 * UTC 16:00–24:00 之间（北京已经是第二天）必红，白天跑又全绿。所以整份文件把 `/me` 下发的显示时区钉成 `PINNED_TZ`，
 * 期望值也按它算，和账号设置、跑测试的机器都无关；#474 那一组在自己的 `beforeEach` 里再钉一个更远的（后注册的路由先生效）。
 */
const PINNED_TZ = "Asia/Shanghai"

async function pinDisplayTimeZone(page: Page, timeZone: string) {
  await page.route("**/api/v1/sys/users/me", async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, data: { ...body.data, timezone: timeZone } } })
  })
}

test.beforeEach(async ({ authedPage: page }) => {
  await pinDisplayTimeZone(page, PINNED_TZ)
})

/** 某个时区里此刻的年月日 / 当天第几分钟（测试进程算，和浏览器无关） */
const wallIn = (timeZone: string, at = Date.now()) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value])
  )
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
  }
}

test.describe("日期选择 · 表头与跳转（#264 #265）", () => {
  test("浏览器为英文时日历仍跟随界面语言，切换后无需刷新", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "calendar")
    const cal = tab.locator('[data-slot="calendar"]')
    const documentId = await page.evaluate(() => performance.timeOrigin)
    await page.getByTestId("user-menu").click()
    await page.getByTestId("lang-en-US").click()
    await expect(cal.getByTestId("calendar-month")).toHaveText(new Intl.DateTimeFormat("en-US", { month: "short", timeZone: PINNED_TZ }).format(Date.now()))
    await expect(cal.locator("thead th").first()).toHaveText("Su")
    await expect(cal.getByRole("button", { name: "Next month", exact: true })).toBeVisible()
    await cal.getByTestId("calendar-month").click()
    await expect(cal.getByTestId("calendar-month-panel").locator('[data-cell="0"]')).toHaveText("Jan")
    await page.getByTestId("user-menu").click()
    await page.getByTestId("lang-zh-CN").click()
    await expect(cal.getByTestId("calendar-month-panel").locator('[data-cell="0"]')).toHaveText("1月")
    await cal.getByTestId("calendar-month-panel").locator('[data-cell="0"]').click()
    await expect(cal.locator("thead th").first()).toHaveText("一")
    await expect(cal.getByRole("button", { name: "下个月", exact: true })).toBeVisible()
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentId)
  })

  test("双月右面板三次点击跳到目标年月，左右月份保持联动", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await tab.getByTestId("dt-demo").click()
    const panel = page.getByTestId("dt-demo-panel")
    await panel.getByTestId("calendar-year").nth(1).click()
    await panel.getByTestId("calendar-year-panel").locator('[data-cell="2028"]').click()
    await panel.getByTestId("calendar-month-panel").locator('[data-cell="2"]').click()
    await expect(panel.getByTestId("calendar-year")).toHaveText(["2028年", "2028年"])
    await expect(panel.getByTestId("calendar-month")).toHaveText(["2月", "3月"])
    await expect(panel.getByRole("button", { name: "上一年", exact: true })).toHaveCount(1)
    await expect(panel.getByRole("button", { name: "下一年", exact: true })).toHaveCount(1)
    expect(await valueOf(tab)).toBeNull()
  })

  test("🔴 中文表头是「2026年 11月」、周一开头；3 次点击跳到 3 年前的 3 月", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "calendar")
    const cal = tab.locator('[data-slot="calendar"]')
    const now = wallIn(PINNED_TZ)

    await expect(cal.getByTestId("calendar-year")).toHaveText(`${now.year}年`)
    await expect(cal.getByTestId("calendar-month")).toHaveText(`${now.month}月`)
    // zhCN 的 weekStartsOn 是 1：第一列是「一」，不是英文的 Su
    await expect(cal.locator("thead th").first()).toHaveText("一")

    const target = now.year - 3
    await cal.getByTestId("calendar-year").click() // 1
    const yearCell = cal.getByTestId("calendar-year-panel").locator(`[data-cell="${target}"]`)
    // 年面板是「上个十年最后一年 + 十年 + 下个十年第一年」：个位 ≤ 1 的年份往回 3 年会落在面板外，要先翻一页
    if (!(await yearCell.count())) await cal.getByRole("button", { name: "前十年" }).click()
    await yearCell.click() // 2
    await cal.getByTestId("calendar-month-panel").locator('[data-cell="2"]').click() // 3

    await expect(cal).toHaveAttribute("data-view", "day")
    await expect(cal.getByTestId("calendar-year")).toHaveText(`${target}年`)
    await expect(cal.getByTestId("calendar-month")).toHaveText("3月")
  })

  test("🔴 单值选择器能一路翻到明年 —— 不再被锁在今年 12 月（#264）", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await tab.getByTestId("dt-demo").click()
    const panel = page.getByTestId("dt-demo-panel")
    const next = panel.getByRole("button", { name: "下个月" })

    // 不管今天是几月，往后翻 13 个月一定跨过年底；每一下都必须是可点的
    for (let i = 0; i < 13; i++) {
      await expect(next).toBeEnabled()
      await next.click()
    }
    // 13 个月后是哪一年要按月份算：12 月起翻 13 下落在后年 1 月（第一版写死「今年 + 1」，每年 12 月都红）
    const { year, month } = wallIn(PINNED_TZ)
    await expect(panel.getByTestId("calendar-year")).toHaveText(`${year + Math.floor((month - 1 + 13) / 12)}年`)
  })
})

test.describe("日期选择 · 单值（草稿 / 确定 / 手输）", () => {
  test("不带时间的今天可直接提交，按年选择输出 YYYY", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await tab.getByTestId("dt-demo").click()
    await page.getByTestId("dt-demo-now").click()
    expect(await valueOf(tab)).toBe(wallIn(PINNED_TZ).date)
    await pick(tab, "picker", "year")
    await tab.getByTestId("dt-demo").click()
    await page.getByTestId("calendar-year-panel").locator('[data-cell="2028"]').click()
    expect(await valueOf(tab)).toBe("2028")
  })

  test("此刻只更新草稿，非法手输不能用确定提交上一次的日期", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await toggle(tab, "withTime", true)
    const input = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")
    await input.click()
    await panel.getByTestId("dt-demo-now").click()
    await expect(panel).toBeVisible()
    expect(await valueOf(tab)).toBeNull()
    await expect(input).toHaveValue(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    await input.fill("2028-02-30 09:00:00")
    await expect(input).toHaveAttribute("aria-invalid", "true")
    await expect(panel.getByTestId("dt-demo-ok")).toBeDisabled()
    await input.press("Enter")
    expect(await valueOf(tab)).toBeNull()
    await input.fill("2028/3/5 8:15")
    await panel.getByTestId("dt-demo-ok").click()
    expect(await valueOf(tab)).toBe("2028-03-05 08:15:00")
    await input.click()
    await expect(panel.getByTestId("calendar-year")).toHaveText("2028年")
    await expect(panel.getByTestId("calendar-month")).toHaveText("3月")
    await expect(panel.locator('[data-selected-single="true"]')).toHaveText("5")
  })

  test("🔴 带时间：点的先进草稿，Esc 丢掉；点「确定」才提交", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await toggle(tab, "withTime", true)
    const input = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")

    await input.click()
    await day(panel, 20).click()
    await panel.locator('[data-unit="hour"] [data-value="14"]').click()
    await panel.locator('[data-unit="minute"] [data-value="30"]').click()
    // 输入框跟着草稿走，但值没动
    await expect(input).toHaveValue(/-20 14:30:00$/)
    expect(await valueOf(tab)).toBeNull()

    await page.keyboard.press("Escape")
    await expect(panel).toBeHidden()
    await expect(input).toHaveValue("")
    expect(await valueOf(tab)).toBeNull()

    await input.click()
    await day(panel, 20).click()
    await panel.locator('[data-unit="hour"] [data-value="9"]').click()
    await panel.getByTestId("dt-demo-ok").click()
    await expect(panel).toBeHidden()
    expect(await valueOf(tab)).toMatch(/^\d{4}-\d{2}-20 09:00:00$/)
  })

  test("🔴 手输：回车提交并跳到那个月；不存在的日期标红、不提交，点外面恢复原值", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await toggle(tab, "withTime", true)
    const input = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")

    await input.click()
    await input.pressSequentially("2027/3/5 8:15")
    // 敲到合法就预览：日历跳到 2027 年 3 月、5 号选中，但还没提交
    await expect(panel.getByTestId("calendar-year")).toHaveText("2027年")
    await expect(panel.getByTestId("calendar-month")).toHaveText("3月")
    await expect(panel.locator('[data-selected-single="true"]')).toHaveText("5")
    expect(await valueOf(tab)).toBeNull()
    await input.press("Enter")
    await expect(panel).toBeHidden()
    expect(await valueOf(tab)).toBe("2027-03-05 08:15:00")

    await input.fill("2026-02-30")
    await input.press("Enter")
    await expect(input).toHaveAttribute("aria-invalid", "true")
    await expect(panel).toBeVisible()
    expect(await valueOf(tab)).toBe("2027-03-05 08:15:00")

    await tab.getByTestId("knob-panel").click({ position: { x: 2, y: 2 } })
    await expect(panel).toBeHidden()
    await expect(input).toHaveValue("2027-03-05 08:15:00")
    await expect(input).not.toHaveAttribute("aria-invalid")
  })

  test("按月：先进年面板选年、再选月，值是 YYYY-MM", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await pick(tab, "picker", "month")
    await tab.getByTestId("dt-demo").click()
    const panel = page.getByTestId("dt-demo-panel")

    await panel.getByTestId("calendar-year").click()
    await panel.getByTestId("calendar-year-panel").locator('[data-cell="2028"]').click()
    await panel.getByTestId("calendar-month-panel").locator('[data-cell="4"]').click()
    expect(await valueOf(tab)).toBe("2028-05")
  })
})

test.describe("日期选择 · 区间（重选 / 预览 / 丢半截）", () => {
  test("手输清空或非法端点不提交残留日期，反向日期按先后排序", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "区间")
    await toggle(tab, "withTime", true)
    await tab.getByTestId("dt-demo").click()
    const panel = page.getByTestId("dt-demo-panel")
    const start = panel.getByTestId("dt-demo-start")
    const end = panel.getByTestId("dt-demo-end")
    const ok = panel.getByTestId("dt-demo-ok")
    await start.fill("2028-03-10")
    await end.fill("2028-03-20")
    await end.fill("")
    await expect(ok).toBeDisabled()
    await end.press("Enter")
    await expect(panel).toBeVisible()
    expect(await valueOf(tab)).toBeNull()
    await end.fill("2028-02-30")
    await expect(end).toHaveAttribute("aria-invalid", "true")
    await expect(ok).toBeDisabled()
    await end.fill("2028-03-05")
    await ok.click()
    expect(await valueOf(tab)).toEqual(["2028-03-05 00:00:00", "2028-03-10 23:59:59"])

    await tab.getByTestId("dt-demo").click()
    await start.fill("2028-03-05")
    await end.fill("2028-03-05")
    await panel.getByTestId("dt-demo-start-time").fill("18:00")
    await panel.getByTestId("dt-demo-start-time").press("Enter")
    await panel.getByTestId("dt-demo-end-time").fill("09:00")
    await panel.getByTestId("dt-demo-end-time").press("Enter")
    await expect(ok).toBeDisabled()
    await end.press("Enter")
    await expect(panel).toHaveAttribute("data-open", "")
    expect(await valueOf(tab)).toEqual(["2028-03-05 00:00:00", "2028-03-10 23:59:59"])
    await panel.getByTestId("dt-demo-end-time").fill("20:00")
    await panel.getByTestId("dt-demo-end-time").press("Enter")
    await ok.click()
    expect(await valueOf(tab)).toEqual(["2028-03-05 18:00:00", "2028-03-05 20:00:00"])
  })

  test("🔴 第一下不提交；选好再点是重新开始；只点了一端就关掉，那一端丢掉", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "区间")
    await toggle(tab, "withTime", false)
    const trigger = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")

    await trigger.click()
    await day(panel, 1).click()
    // 原来第一下就提交成 `[d, d]`（#266 实测）
    expect(await valueOf(tab)).toBeNull()
    await day(panel, 10).click()
    await expect(panel).toBeHidden()
    const done = await valueOf(tab)
    expect(done[0]).toMatch(/-01$/)
    expect(done[1]).toMatch(/-10$/)

    // 再点 20：从 20 重新开始，不是把原区间拉长成 1 ~ 20
    await trigger.click()
    await day(panel, 20).click()
    await expect(panel.getByTestId("dt-demo-start")).toHaveValue(/-20$/)
    await expect(panel.getByTestId("dt-demo-end")).toHaveValue("")
    // 等第二下时悬停预览
    await day(panel, 25).hover()
    await expect(panel.locator("[data-previewing]")).toHaveCount(1)
    await expect(panel.locator('[data-range-end="true"]').first()).toHaveText("25")

    await page.keyboard.press("Escape")
    await expect(panel).toBeHidden()
    expect(await valueOf(tab)).toEqual(done)
  })

  test("🔴 带时间：嵌在面板里的时间选择不会把外面的浮层关掉；「确定」后两端带上时间", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "区间")
    await toggle(tab, "withTime", true)
    const panel = page.getByTestId("dt-demo-panel")

    await tab.getByTestId("dt-demo").click()
    await day(panel, 3).click()
    await day(panel, 6).click()
    // 带时间时第二下不提交，等「确定」
    await expect(panel).toBeVisible()
    expect(await valueOf(tab)).toBeNull()

    await panel.getByTestId("dt-demo-start-time").click()
    const inner = page.getByTestId("dt-demo-start-time-panel")
    await inner.locator('[data-unit="hour"] [data-value="5"]').click()
    await inner.getByTestId("dt-demo-start-time-ok").click()
    await expect(inner).toBeHidden()
    await expect(panel).toBeVisible()

    await panel.getByTestId("dt-demo-ok").click()
    await expect(panel).toBeHidden()
    const [a, b] = await valueOf(tab)
    expect(a).toMatch(/-03 05:00:00$/)
    expect(b).toMatch(/-06 23:59:59$/)
  })

  test("按月区间：值取整段边界（月初 ~ 月末）", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "区间")
    await toggle(tab, "withTime", false)
    await pick(tab, "picker", "month")
    const panel = page.getByTestId("dt-demo-panel")

    await tab.getByTestId("dt-demo").click()
    // 按月 / 按年时没有快捷区间
    await expect(panel.getByTestId("dt-demo-preset-today")).toHaveCount(0)
    const months = panel.getByTestId("calendar-month-panel")
    await months.locator('[data-cell="0"]').click()
    await months.locator('[data-cell="1"]').click()
    const [a, b] = await valueOf(tab)
    expect(a).toMatch(/^\d{4}-01-01$/)
    // 2 月的最后一天按那年算（28 或 29），不是写死的 30 / 31
    expect(b).toMatch(/^\d{4}-02-2[89]$/)
  })
})

test.describe("时间选择 · TimePicker", () => {
  test("此刻先进草稿，非法手输后确定不可用", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "时间")
    const input = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")
    await input.click()
    await panel.getByTestId("dt-demo-now").click()
    await expect(panel).toBeVisible()
    expect(await valueOf(tab)).toBeNull()
    await input.fill("25:00")
    await expect(panel.getByTestId("dt-demo-ok")).toBeDisabled()
    await input.fill("09:45")
    await panel.getByTestId("dt-demo-ok").click()
    expect(await valueOf(tab)).toBe("09:45:00")
  })

  test("🔴 三列按步长出格子；点选进草稿、「确定」提交；手输 1405 回车 = 14:05:00", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "时间")
    const input = tab.getByTestId("dt-demo")
    const panel = page.getByTestId("dt-demo-panel")

    await input.click()
    // 沙箱里 minuteStep=5
    await expect(panel.locator('[data-unit="minute"] [data-value]').nth(1)).toHaveAttribute("data-value", "5")
    await panel.locator('[data-unit="hour"] [data-value="9"]').click()
    await panel.locator('[data-unit="minute"] [data-value="45"]').click()
    expect(await valueOf(tab)).toBeNull()
    await panel.getByTestId("dt-demo-ok").click()
    expect(await valueOf(tab)).toBe("09:45:00")

    await input.fill("1405")
    await input.press("Enter")
    expect(await valueOf(tab)).toBe("14:05:00")
  })
})

/**
 * 🔴 「此刻 / 今天」按**显示时区**取，不按浏览器时区（#474）。
 *
 * 浏览器放在 +14（基里巴斯），账号的显示时区放在 -11（帕果帕果），两地都没有夏令时：差 25 小时，日期永远不在同一天 ——
 * 读浏览器本地字段的写法一天里什么时候跑都会红，不会因为「这会儿两边恰好同一天」漏过去。
 * 显示时区只在这几条里改（拦 `/me` 的响应），不碰库里 admin 的设置。
 */
test.describe("此刻 / 今天按显示时区，不按浏览器时区（#474）", () => {
  test.use({ timezoneId: "Pacific/Kiritimati" })
  const DISPLAY = "Pacific/Pago_Pago"
  const DISPLAY_OFFSET = "-11:00"

  test.beforeEach(async ({ authedPage: page }) => {
    await pinDisplayTimeZone(page, DISPLAY)
  })

  const wallInDisplay = () => wallIn(DISPLAY)

  test("带时间的「此刻」：草稿是显示时区的现在", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await toggle(tab, "withTime", true)
    const input = tab.getByTestId("dt-demo")
    await input.click()
    await page.getByTestId("dt-demo-panel").getByTestId("dt-demo-now").click()
    await expect(input).toHaveValue(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    const draft = await input.inputValue()
    // 按显示时区把草稿换回时刻，和现在差不到两分钟；读浏览器钟点的话差 25 小时
    const drift = Math.abs(Date.parse(`${draft.replace(" ", "T")}${DISPLAY_OFFSET}`) - Date.now())
    expect(drift, `草稿 ${draft} 不是 ${DISPLAY} 的现在`).toBeLessThan(120_000)
  })

  test("不带时间的「今天」：值是显示时区的今天", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "单值")
    await toggle(tab, "withTime", false)
    const before = wallInDisplay().date
    await tab.getByTestId("dt-demo").click()
    await page.getByTestId("dt-demo-now").click()
    // 点的那一刻恰好跨过显示时区的午夜时，前后两个答案都算对
    expect([before, wallInDisplay().date]).toContain(await valueOf(tab))
  })

  test("日历上标成「今天」的那一格是显示时区的今天", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "calendar")
    const today = tab.locator('[data-slot="calendar"] [data-today]')
    await expect(today).toHaveCount(1)
    const before = wallInDisplay().day
    const text = Number((await today.textContent())?.trim())
    expect([before, wallInDisplay().day]).toContain(text)
  })

  test("时间选择器的「此刻」：显示时区的钟点", async ({ authedPage: page }) => {
    const tab = await openDemo(page, "datetime-picker")
    await pick(tab, "mode", "时间")
    const input = tab.getByTestId("dt-demo")
    await input.click()
    await page.getByTestId("dt-demo-panel").getByTestId("dt-demo-now").click()
    await expect(input).toHaveValue(/^\d{2}:\d{2}(:\d{2})?$/)
    const [h, m] = (await input.inputValue()).split(":").map(Number)
    const diff = Math.abs(h! * 60 + m! - wallInDisplay().minutes)
    // 两地差 25 小时 = 钟点差 60 分钟。沙箱这个 TimePicker 是 `minuteStep={5}`，「此刻」向下吸附到 5 分钟格，
    // 本来就最多慢 4 分钟；再给两分钟的执行误差（跨午夜按圈算）。第一版写成 ≤ 2，CI 上读到慢 4 分钟就红了
    expect(Math.min(diff, 1440 - diff)).toBeLessThanOrEqual(6)
  })
})
