import { afterEach, describe, expect, it } from 'vitest'

import { setDisplayTimeZone } from '@admin/i18n'

import { bucketOf, groupByRecency } from './recency'

/**
 * AI 对话列表的「今天 / 昨天」按**显示时区**切，和同一行印的时间同一个时区（#474）。
 * 期望值按显示时区写死，和跑测试的机器在哪个时区无关：实现读进程本地字段的话，两组里至少一组会红。
 */
afterEach(() => setDisplayTimeZone(null))

// 会话：北京 11-30 01:00 = UTC 11-29 17:00；现在：北京 11-30 09:30 = UTC 11-30 01:30
const CONV = '2026-11-30T01:00:00+08:00'
const NOW = Date.UTC(2026, 10, 30, 1, 30)

describe('bucketOf', () => {
  it('显示时区是北京：同一天 → 今天', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(bucketOf(CONV, NOW)).toBe('今天')
  })

  it('显示时区是 UTC：会话在 29 日、现在是 30 日 → 昨天', () => {
    setDisplayTimeZone('UTC')
    expect(bucketOf(CONV, NOW)).toBe('昨天')
  })

  it('按自然日，不按 24 小时：昨晚 23:50 到今早 00:10 是昨天', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(bucketOf('2026-11-29T23:50:00+08:00', Date.UTC(2026, 10, 29, 16, 10))).toBe('昨天')
  })

  it('最近 7 天 / 更早 / 解析不出来', () => {
    setDisplayTimeZone('Asia/Shanghai')
    expect(bucketOf('2026-11-23T12:00:00+08:00', NOW)).toBe('最近 7 天')
    expect(bucketOf('2026-11-22T12:00:00+08:00', NOW)).toBe('更早')
    expect(bucketOf('不是时间', NOW)).toBe('更早')
  })
})

describe('groupByRecency', () => {
  it('按固定顺序出段、空段不出现，没有 updated_time 用 created_time', () => {
    setDisplayTimeZone('Asia/Shanghai')
    const groups = groupByRecency(
      [
        { id: 'a', updated_time: '2026-11-20T10:00:00+08:00', created_time: '2026-11-01T10:00:00+08:00' },
        { id: 'b', updated_time: null, created_time: CONV },
      ],
      NOW
    )
    expect(groups.map(([b, list]) => [b, list.map((c) => c.id)])).toEqual([
      ['今天', ['b']],
      ['更早', ['a']],
    ])
  })
})
