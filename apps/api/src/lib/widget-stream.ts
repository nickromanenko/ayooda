/**
 * The base URL the widget should open its streaming connections on, from
 * WIDGET_STREAM_URL, or undefined to keep them on the host it loaded its
 * config from.
 *
 * Set it when the public API host cannot stream: `api.ayooda.live` is a
 * Firebase Hosting rewrite, and Hosting hands a response to the browser only
 * once it is complete. Point it at a host that reaches this service without
 * such a proxy (the Cloud Run URL, or a domain mapped straight to the service).
 */
export function widgetStreamUrl(value: string | undefined = process.env.WIDGET_STREAM_URL): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value.trim())
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return undefined
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return undefined
  }
}
