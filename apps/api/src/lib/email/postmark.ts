import type { SendEmailInput } from './client'

const API = 'https://api.postmarkapp.com'

/**
 * Send one email through a Postmark server. `apiKey` is that server's Server
 * API token and `from` must be a sender or domain confirmed in the Postmark
 * account. Throws with Postmark's error on failure.
 */
export async function sendPostmarkEmail(input: SendEmailInput): Promise<void> {
  const body: Record<string, unknown> = {
    From: input.from,
    To: input.to,
    Subject: input.subject,
    TextBody: input.text,
    ...(input.html ? { HtmlBody: input.html } : {}),
  }
  if (input.inReplyTo) {
    body.Headers = [
      { Name: 'In-Reply-To', Value: input.inReplyTo },
      { Name: 'References', Value: input.inReplyTo },
    ]
  }

  const res = await fetch(`${API}/email`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': input.apiKey,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Postmark send failed (${res.status}): ${text.slice(0, 200)}`)
  }
}
