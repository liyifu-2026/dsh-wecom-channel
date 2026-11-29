import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  chatTarget,
  hasErrorCode,
  isOutsidePath,
  SeenMessageIds,
  sessionIdFor,
  toBuffer,
  truncateUtf8,
  withTimeout,
} from '../src/util.js'

describe('sessionIdFor', () => {
  it('is stable per single-chat peer without exposing the userid', () => {
    const message = { chattype: 'single' as const, from: { userid: 'sensitive-userid' } }
    const first = sessionIdFor('default', message)
    expect(sessionIdFor('default', message)).toBe(first)
    expect(first).toMatch(/^wecom-v2-single-[0-9a-f]{32}$/)
    expect(first).not.toContain('sensitive-userid')
    expect(sessionIdFor('other', message)).not.toBe(first)
    expect(chatTarget(message)).toBe('sensitive-userid')
  })

  it('shares one group session and target across senders', () => {
    const first = { chattype: 'group' as const, chatid: 'group-1', from: { userid: 'u1' } }
    const second = { chattype: 'group' as const, chatid: 'group-1', from: { userid: 'u2' } }
    expect(sessionIdFor('default', second)).toBe(sessionIdFor('default', first))
    expect(chatTarget(second)).toBe('group-1')
  })
})

describe('truncateUtf8', () => {
  it('honors byte limits without splitting Unicode code points', () => {
    expect(truncateUtf8(' 甲😀乙 ', 8, '…')).toBe('甲…')
    expect(Buffer.byteLength(truncateUtf8('甲😀乙', 8, '…'))).toBeLessThanOrEqual(8)
    expect(truncateUtf8(' short ', 20)).toBe('short')
    expect(truncateUtf8('abcdef', 3, '...more')).toBe('abc')
    expect(truncateUtf8('甲乙', 4, '...more')).toBe('甲')
  })
})

describe('path and error helpers', () => {
  it('checks root containment accurately', () => {
    const root = resolve('sandbox-root')
    expect(isOutsidePath(root, root)).toBe(false)
    expect(isOutsidePath(root, resolve(root, 'nested', 'file.txt'))).toBe(false)
    expect(isOutsidePath(root, resolve(root, '..', 'outside.txt'))).toBe(true)
  })

  it('matches system error codes and converts Uint8Array without copying', () => {
    expect(hasErrorCode(Object.assign(new Error('missing'), { code: 'ENOENT' }), 'ENOENT')).toBe(true)
    expect(hasErrorCode(new Error('plain'), 'ENOENT')).toBe(false)

    const existing = Buffer.from([1, 2, 3])
    expect(toBuffer(existing)).toBe(existing)

    const slice = new Uint8Array([10, 20, 30, 40]).subarray(1, 3)
    const view = toBuffer(slice)
    expect(Buffer.isBuffer(view)).toBe(true)
    expect([...view]).toEqual([20, 30])
    expect(view.buffer).toBe(slice.buffer)
  })
})

describe('SeenMessageIds', () => {
  it('detects duplicates and evicts the oldest id', () => {
    const seen = new SeenMessageIds(2)
    expect(seen.hasOrAdd('a')).toBe(false)
    expect(seen.hasOrAdd('a')).toBe(true)
    expect(seen.hasOrAdd('b')).toBe(false)
    expect(seen.hasOrAdd('c')).toBe(false)
    expect(seen.hasOrAdd('a')).toBe(false)
  })
})

describe('withTimeout', () => {
  it('preserves fulfillment and rejects a stalled task', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50, 'fast')).resolves.toBe('ok')
    await expect(withTimeout(new Promise(() => undefined), 5, 'slow')).rejects.toThrow('slow timed out')
  })
})
