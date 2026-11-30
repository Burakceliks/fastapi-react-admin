import { describe, expect, it } from 'vitest'

import { ApiError } from '@admin/api'

import { PasskeyCancelled } from '../../auth/passkey'
import { confirmationFrom, keepAfterFailure, optionsForAttempt, stillValid } from './passkey-confirmation'

/** 添加通行密钥：再确认换来的挑战留多久、什么时候丢（#470） */
describe('通行密钥的再确认', () => {
  it('按 options 里的 timeout 留着，提前 10 秒当它过期', () => {
    const c = confirmationFrom({ challenge: 'x', timeout: 300_000 }, 1_000)
    expect(c.until).toBe(1_000 + 290_000)
    expect(stillValid(c, 1_000 + 289_999)).toBe(true)
    expect(stillValid(c, 1_000 + 290_000)).toBe(false)
  })

  it('没有 timeout（或不是正数）时按 60 秒算', () => {
    expect(confirmationFrom({}, 0).until).toBe(50_000)
    expect(confirmationFrom({ timeout: '300000' }, 0).until).toBe(50_000)
    expect(confirmationFrom({ timeout: -1 }, 0).until).toBe(50_000)
  })

  it('timeout 比提前量还短时立刻当它过期，不会留出负的时间', () => {
    const c = confirmationFrom({ timeout: 5_000 }, 100)
    expect(c.until).toBe(100)
    expect(stillValid(c, 100)).toBe(false)
  })

  it('交给浏览器的 timeout 是还剩多久，不是当初的完整时长', () => {
    const c = confirmationFrom({ challenge: 'x', timeout: 300_000 }, 0)
    expect(optionsForAttempt(c, 250_000)).toEqual({ challenge: 'x', timeout: 40_000 })
    expect(optionsForAttempt(c, 290_000).timeout).toBe(1)
    expect(c.options.timeout).toBe(300_000)
  })

  it('网络错误也丢：请求可能已经到了服务端', () => {
    expect(keepAfterFailure(new ApiError(0, 0, '连不上服务器'))).toBe(false)
  })

  it('没有确认就不算有效', () => {
    expect(stillValid(null, 0)).toBe(false)
  })

  it('浏览器那一步的错留着挑战：再点「添加」不用重新输码', () => {
    expect(keepAfterFailure(new PasskeyCancelled())).toBe(true)
    expect(keepAfterFailure(new DOMException('cancelled', 'NotAllowedError'))).toBe(true)
    expect(keepAfterFailure(new DOMException('dup', 'InvalidStateError'))).toBe(true)
  })

  it('交到服务端的那一次失败就丢：注册接口一进来就把挑战取走了', () => {
    expect(keepAfterFailure(new ApiError(400, 400, '操作已过期，请重试'))).toBe(false)
    expect(keepAfterFailure(new ApiError(409, 409, '这把通行密钥已经添加过了'))).toBe(false)
  })
})
