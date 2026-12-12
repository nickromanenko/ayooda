import { describe, expect, it } from 'bun:test'
import { normalizeStreamUrl, resolveStreamBase } from './stream-base'

const API = 'https://api.example.com'

describe('normalizeStreamUrl', () => {
  it('accepts https origins and drops a trailing slash', () => {
    expect(normalizeStreamUrl('https://stream.example.com/')).toBe('https://stream.example.com')
    expect(normalizeStreamUrl('https://stream.example.com/base/')).toBe('https://stream.example.com/base')
  })
  it('accepts plain http only for local development', () => {
    expect(normalizeStreamUrl('http://localhost:3001')).toBe('http://localhost:3001')
    expect(normalizeStreamUrl('http://stream.example.com')).toBeNull()
  })
  it('rejects anything that is not a URL', () => {
    for (const value of [undefined, null, '', 'not a url', 42]) expect(normalizeStreamUrl(value)).toBeNull()
  })
})

describe('resolveStreamBase', () => {
  it('stays on the API host when no stream URL is advertised', async () => {
    let called = false
    const fetchImpl = (async () => { called = true; return new Response('{}') }) as unknown as typeof fetch
    expect(await resolveStreamBase({ apiBase: API, streamUrl: undefined, fetchImpl })).toBe(API)
    expect(await resolveStreamBase({ apiBase: API, streamUrl: `${API}/`, fetchImpl })).toBe(API)
    expect(called).toBe(false)
  })

  it('uses the stream URL once a request to it succeeds', async () => {
    const requested: string[] = []
    const fetchImpl = (async (url: string) => { requested.push(url); return Response.json({ ok: true }) }) as unknown as typeof fetch
    expect(await resolveStreamBase({ apiBase: API, streamUrl: 'https://stream.example.com/', fetchImpl })).toBe('https://stream.example.com')
    expect(requested).toEqual(['https://stream.example.com/widget/ping'])
  })

  it('falls back when the stream host is blocked, failing or slow', async () => {
    const blocked = (async () => { throw new TypeError('Failed to fetch') }) as unknown as typeof fetch
    const failing = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    const slow = ((_: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })) as unknown as typeof fetch

    expect(await resolveStreamBase({ apiBase: API, streamUrl: 'https://stream.example.com', fetchImpl: blocked })).toBe(API)
    expect(await resolveStreamBase({ apiBase: API, streamUrl: 'https://stream.example.com', fetchImpl: failing })).toBe(API)
    expect(await resolveStreamBase({ apiBase: API, streamUrl: 'https://stream.example.com', fetchImpl: slow, timeoutMs: 10 })).toBe(API)
  })
})
