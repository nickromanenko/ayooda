/**
 * Where the widget opens its streaming connections (the chat reply and the
 * live feed of operator messages).
 *
 * The public API host sits behind a CDN that delivers a response only once it
 * is complete, which turns a stream into one late block and makes a
 * long-lived feed look permanently disconnected. The API therefore advertises
 * a second, unbuffered base URL in the widget config. A host page may forbid
 * that origin (Content-Security-Policy `connect-src`) or a network may block
 * it, so it is used only after one cheap request to it has succeeded;
 * otherwise streaming stays on the regular host, where it still works, only
 * without incremental delivery.
 */

const PROBE_TIMEOUT_MS = 4_000

export function normalizeStreamUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return null
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

export async function resolveStreamBase(input: {
  apiBase: string
  streamUrl: unknown
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<string> {
  const candidate = normalizeStreamUrl(input.streamUrl)
  if (!candidate || candidate === input.apiBase) return input.apiBase
  const fetchImpl = input.fetchImpl ?? fetch
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? PROBE_TIMEOUT_MS)
  try {
    const res = await fetchImpl(`${candidate}/widget/ping`, { cache: 'no-store', signal: controller.signal })
    return res.ok ? candidate : input.apiBase
  } catch {
    return input.apiBase
  } finally {
    clearTimeout(timeout)
  }
}
