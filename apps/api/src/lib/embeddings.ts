import { EMBEDDING_MODEL, embedTexts } from '@ayooda/shared'
import type { LangfuseTrace } from './langfuse'

/**
 * Embed a single text string (a customer's question) for retrieval.
 * Returns a 768-dimension float array from the AI Gateway — the same model and
 * dimensions the scraper indexes documents with.
 */
export async function embedText(text: string, trace?: LangfuseTrace): Promise<number[]> {
  const generation = trace?.generation({
    name: 'embed-text',
    model: EMBEDDING_MODEL,
    input: text,
  })
  try {
    const [vector] = await embedTexts([text], { apiKey: process.env.AI_GATEWAY_API_KEY })
    generation?.end({ output: { dimensions: vector!.length } })
    return vector!
  } catch (err) {
    generation?.end({ level: 'ERROR', statusMessage: err instanceof Error ? err.message : String(err) })
    throw err
  }
}
