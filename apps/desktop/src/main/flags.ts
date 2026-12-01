/**
 * `config.json` 里布尔开关的归一（#475）。这个文件不 import electron，`tests/flags.test.ts` 直接跑。
 *
 * 🔴 config.json 是给运维手改的：`"autoUpdate": "false"` 带了引号就是字符串，而 `"false" === false` 不成立 ——
 * 原来定时检查照样跑、下载、退出时静默装上，要钉版本的客户机被自动升级；`"kiosk": "false"` 交给 BrowserWindow
 * 按 truthy 当成 true，本想关掉 kiosk 反而进了 kiosk。所以三个开关在**读配置的入口**统一转成布尔，
 * 不靠每个用的地方各自小心（`login-item.ts` 原来就是单独给 autoLaunch 补了一道）。
 */

const TRUE = new Set(['true', '1', 'yes', 'on'])
// 空串不算 false：清空一个值更像「没填、用默认」，当成关会把默认开着的自动更新悄悄关掉
const FALSE = new Set(['false', '0', 'no', 'off'])

/** 认得出就给布尔，认不出给 `undefined`（调用方据此退回默认值） */
export function toFlag(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw
  if (raw === 1 || raw === 0) return raw === 1
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase()
    if (TRUE.has(v)) return true
    if (FALSE.has(v)) return false
  }
  return undefined
}

export const FLAG_KEYS = ['kiosk', 'autoLaunch', 'autoUpdate'] as const
