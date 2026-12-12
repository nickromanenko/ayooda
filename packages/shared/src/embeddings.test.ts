import { describe, expect, it } from 'bun:test'
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EmbeddingError, embedTexts } from './embeddings'

const vector = (seed: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => seed + i / 1000)

function gateway(handler: (body: { model: string; input: string[]; dimensions: number }, call: number) => Response) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: { model: string; input: string[]; dimensions: number } }> = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body })
    return handler(body, calls.length)
  }) as typeof fetch
  return { calls, fetchImpl }
}

const ok = (input: string[], offset = 0) => Response.json({
  // Returned out of order on purpose: the index field decides the position.
  data: input.map((_, i) => ({ index: i, embedding: vector(offset + i) })).reverse(),
})

describe('embedTexts', () => {
  it('asks the gateway for 768-dimension Gemini embeddings and keeps the input order', async () => {
    const { calls, fetchImpl } = gateway((body) => ok(body.input))
    const result = await embedTexts(['a', 'b', 'c'], { apiKey: 'key', fetchImpl })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://ai-gateway.vercel.sh/v1/embeddings')
    expect(calls[0]!.headers.Authorization).toBe('Bearer key')
    expect(calls[0]!.body).toEqual({ model: EMBEDDING_MODEL, input: ['a', 'b', 'c'], dimensions: 768 })
    expect(result.map((v) => v[0])).toEqual([0, 1, 2])
  })

  it('splits long inputs into batches and concatenates them in order', async () => {
    const texts = Array.from({ length: 120 }, (_, i) => `t${i}`)
    const { calls, fetchImpl } = gateway((body) => ok(body.input, Number(body.input[0]!.slice(1))))
    const result = await embedTexts(texts, { apiKey: 'key', fetchImpl })

    expect(calls.map((call) => call.body.input.length)).toEqual([50, 50, 20])
    expect(result.map((v) => v[0])).toEqual(texts.map((_, i) => i))
  })

  it('retries rate limits and server errors, then succeeds', async () => {
    const waits: number[] = []
    const { calls, fetchImpl } = gateway((body, call) => call < 3 ? new Response('busy', { status: call === 1 ? 429 : 503 }) : ok(body.input))
    const result = await embedTexts(['a'], { apiKey: 'key', fetchImpl, sleep: async (ms) => { waits.push(ms) } })

    expect(calls).toHaveLength(3)
    expect(waits).toEqual([1000, 3000])
    expect(result).toHaveLength(1)
  })

  it('does not retry a rejected key and reports the gateway message', async () => {
    const { calls, fetchImpl } = gateway(() => Response.json({ error: { message: 'Authentication failed.' } }, { status: 401 }))
    const attempt = embedTexts(['a'], { apiKey: 'bad', fetchImpl, sleep: async () => {} })

    await expect(attempt).rejects.toThrow('Embedding request failed (401): Authentication failed.')
    expect(calls).toHaveLength(1)
  })

  it('rejects a response with the wrong number of vectors or dimensions', async () => {
    const short = gateway(() => Response.json({ data: [{ index: 0, embedding: vector(0) }] }))
    await expect(embedTexts(['a', 'b'], { apiKey: 'key', fetchImpl: short.fetchImpl, sleep: async () => {} })).rejects.toBeInstanceOf(EmbeddingError)

    const narrow = gateway(() => Response.json({ data: [{ index: 0, embedding: [0.1, 0.2] }] }))
    await expect(embedTexts(['a'], { apiKey: 'key', fetchImpl: narrow.fetchImpl, sleep: async () => {} })).rejects.toThrow('768-dimensional')
  })

  it('fails clearly without a key and makes no request for no texts', async () => {
    await expect(embedTexts(['a'], { apiKey: undefined })).rejects.toThrow('AI_GATEWAY_API_KEY is not set')
    const { calls, fetchImpl } = gateway((body) => ok(body.input))
    expect(await embedTexts([], { apiKey: 'key', fetchImpl })).toEqual([])
    expect(calls).toHaveLength(0)
  })
})
