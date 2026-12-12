/**
 * Text embeddings through the Vercel AI Gateway (its OpenAI-compatible
 * `/v1/embeddings` endpoint), shared by the API (query embedding) and the
 * scraper (document embedding) so both always produce the same vector space.
 *
 * Plain `fetch`, no SDK: the scraper compiles this file into its own CommonJS
 * build (see apps/scraper/src/shared.ts), so it must not import anything.
 *
 * The model and the dimension count are fixed by the Pinecone index. Vectors
 * the gateway returns for `google/gemini-embedding-001` at 768 dimensions are
 * the same ones the direct Gemini API returned, so documents indexed before the
 * move to the gateway stay searchable without re-indexing.
 */

export const EMBEDDING_MODEL = 'google/gemini-embedding-001'
export const EMBEDDING_DIMENSIONS = 768 // must match the 768-dim Pinecone index

const GATEWAY_EMBEDDINGS_URL = 'https://ai-gateway.vercel.sh/v1/embeddings'
/** Texts per request. A chunk is ~400 words, so a batch stays well below the
 * provider's per-request token limits. */
const BATCH_SIZE = 50
const REQUEST_TIMEOUT_MS = 60_000
const RETRY_DELAYS_MS = [1_000, 3_000, 9_000]

export class EmbeddingError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message)
    this.name = 'EmbeddingError'
  }
}

export interface EmbeddingOptions {
  /** AI Gateway API key. */
  apiKey: string | undefined
  /** Injected in tests. */
  fetchImpl?: typeof fetch
  /** Injected in tests so retries do not wait. */
  sleep?: (ms: number) => Promise<void>
}

function isRetryable(status: number | null): boolean {
  return status === null || status === 408 || status === 429 || status >= 500
}

async function requestBatch(texts: string[], options: EmbeddingOptions): Promise<number[][]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(GATEWAY_EMBEDDINGS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts, dimensions: EMBEDDING_DIMENSIONS }),
      signal: controller.signal,
    })
  } catch (error) {
    throw new EmbeddingError(`Embedding request failed: ${error instanceof Error ? error.message : String(error)}`, null)
  } finally {
    clearTimeout(timeout)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    let detail = body.slice(0, 300)
    try {
      const parsed = JSON.parse(body) as { error?: { message?: unknown } | string }
      const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
      if (typeof message === 'string') detail = message.slice(0, 300)
    } catch { /* not JSON — keep the raw text */ }
    throw new EmbeddingError(`Embedding request failed (${response.status}): ${detail}`, response.status)
  }

  const json = await response.json() as { data?: Array<{ index?: number; embedding?: number[] }> }
  const rows = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  if (rows.length !== texts.length) {
    throw new EmbeddingError(`Embedding response had ${rows.length} vectors for ${texts.length} texts.`, null)
  }
  return rows.map((row) => {
    if (!Array.isArray(row.embedding) || row.embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`Embedding response had a vector that is not ${EMBEDDING_DIMENSIONS}-dimensional.`, null)
    }
    return row.embedding
  })
}

async function requestBatchWithRetry(texts: string[], options: EmbeddingOptions): Promise<number[][]> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestBatch(texts, options)
    } catch (error) {
      const status = error instanceof EmbeddingError ? error.status : null
      if (attempt >= RETRY_DELAYS_MS.length || !isRetryable(status)) throw error
      await sleep(RETRY_DELAYS_MS[attempt]!)
    }
  }
}

/** Embed texts in order. Returns one 768-dimension vector per text. */
export async function embedTexts(texts: string[], options: EmbeddingOptions): Promise<number[][]> {
  if (!options.apiKey) throw new EmbeddingError('AI_GATEWAY_API_KEY is not set; embeddings are unavailable.', null)
  const vectors: number[][] = []
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    vectors.push(...await requestBatchWithRetry(texts.slice(start, start + BATCH_SIZE), options))
  }
  return vectors
}
