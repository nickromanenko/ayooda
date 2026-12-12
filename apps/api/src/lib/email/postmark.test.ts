import { afterEach, describe, expect, test } from 'bun:test'
import { sendEmail } from './client'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

function capture(response: Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return response }) as unknown as typeof fetch
  return calls
}

const message = { apiKey: 'server-token', from: 'Ayooda <hello@example.com>', to: 'team@example.com', subject: 'Customer waiting', text: 'plain', html: '<p>rich</p>' }

describe('sendEmail provider', () => {
  test('Postmark gets its own endpoint, token header and field names', async () => {
    const calls = capture(new Response(JSON.stringify({ ErrorCode: 0, Message: 'OK' }), { status: 200 }))
    await sendEmail({ ...message, provider: 'postmark', inReplyTo: '<m1@example.com>' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.postmarkapp.com/email')
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['X-Postmark-Server-Token']).toBe('server-token')
    expect(headers.Authorization).toBeUndefined()
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      From: 'Ayooda <hello@example.com>',
      To: 'team@example.com',
      Subject: 'Customer waiting',
      TextBody: 'plain',
      HtmlBody: '<p>rich</p>',
      Headers: [
        { Name: 'In-Reply-To', Value: '<m1@example.com>' },
        { Name: 'References', Value: '<m1@example.com>' },
      ],
    })
  })

  test('a Postmark rejection carries its status and message', async () => {
    capture(new Response(JSON.stringify({ ErrorCode: 400, Message: 'Sender signature not found' }), { status: 422 }))
    await expect(sendEmail({ ...message, provider: 'postmark' })).rejects.toThrow(/Postmark send failed \(422\).*Sender signature not found/)
  })

  test('without a provider the message goes to Resend', async () => {
    const calls = capture(new Response('{}', { status: 200 }))
    await sendEmail(message)
    expect(calls[0]!.url).toBe('https://api.resend.com/emails')
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer server-token')
  })
})
