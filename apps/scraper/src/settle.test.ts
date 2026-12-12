import { describe, expect, test } from 'bun:test'
import { waitForStableText } from './settle'

function page(lengths: number[]) {
  let reads = 0
  const sleeps: number[] = []
  return {
    sleeps,
    reads: () => reads,
    read: async () => lengths[Math.min(reads++, lengths.length - 1)]!,
    sleep: async (ms: number) => { sleeps.push(ms) },
  }
}

describe('waitForStableText', () => {
  test('a server-rendered page settles after two equal readings', async () => {
    const p = page([5200])
    expect(await waitForStableText(p.read, {}, p.sleep)).toBe(5200)
    expect(p.reads()).toBe(3)
  })

  test('waits for a client-rendered page to fill in', async () => {
    const p = page([0, 0, 12, 900, 2400, 2400, 2400])
    expect(await waitForStableText(p.read, {}, p.sleep)).toBe(2400)
    expect(p.reads()).toBe(7)
  })

  test('a loading placeholder that stays the same is not mistaken for content', async () => {
    const p = page([10, 10, 10, 10, 3000, 3000, 3000])
    expect(await waitForStableText(p.read, {}, p.sleep)).toBe(3000)
  })

  test('gives up after the timeout and reports what is there', async () => {
    const p = page([40])
    expect(await waitForStableText(p.read, { intervalMs: 500, timeoutMs: 2000 }, p.sleep)).toBe(40)
    expect(p.sleeps).toEqual([500, 500, 500, 500])
  })

  test('text that keeps changing is read at the timeout', async () => {
    let n = 100
    const sleeps: number[] = []
    const length = await waitForStableText(async () => (n += 50), { intervalMs: 1000, timeoutMs: 3000 }, async (ms) => { sleeps.push(ms) })
    expect(length).toBe(300)
    expect(sleeps.length).toBe(3)
  })

  test('a failed reading counts as an empty page', async () => {
    let calls = 0
    const length = await waitForStableText(async () => { if (calls++ === 0) throw new Error('navigating'); return 800 }, {}, async () => {})
    expect(length).toBe(800)
  })
})
