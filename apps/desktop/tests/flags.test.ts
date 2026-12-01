import assert from "node:assert/strict"
import test from "node:test"

import { toFlag } from "../src/main/flags.ts"

/** config.json 手改出来的开关（#475）：字符串 "false" 原来是 truthy，钉版本的客户机照样被自动升级 */
test('手写成字符串的 "false" / "0" / "off" 都是 false', () => {
  for (const v of ["false", "FALSE", " false ", "0", "off", "no", false, 0]) assert.equal(toFlag(v), false, String(v))
})

test('"true" / "1" / "on" 都是 true', () => {
  for (const v of ["true", "1", "on", "yes", true, 1]) assert.equal(toFlag(v), true, String(v))
})

test("认不出的给 undefined，让调用方退回默认值，而不是按 truthy 猜", () => {
  for (const v of ["maybe", "", "  ", 2, null, {}, []]) assert.equal(toFlag(v), undefined, JSON.stringify(v))
})
