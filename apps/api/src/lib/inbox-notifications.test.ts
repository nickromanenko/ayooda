import { describe, expect, mock, test } from 'bun:test'

mock.module('./firebase-admin', () => ({ adminDb: {}, adminAuth: {}, adminBucket: () => ({}) }))

const {
  PLATFORM_EMAIL_TRANSPORT,
  PLATFORM_RECIPIENT_ERROR,
  createSendLimiter,
  defaultInboxNotificationSettings,
  dispatchInboxNotification,
  escapeSlackText,
  inboxDashboardUrl,
  inboxNotificationCopy,
  normalizeInboxNotificationSettings,
  platformEmailSender,
  platformRecipientAllowed,
  validateInboxNotificationSettings,
  wantsInboxNotification,
} = await import('./inbox-notifications')

const valid = {
  enabled: true,
  events: { handoff: true, ticket: false },
  email: { enabled: true, address: ' Team@Example.com ', transportChannelId: 'ch1' },
  slack: { enabled: false, destination: '', transportChannelId: '' },
}

const handoff = {
  kind: 'handoff' as const,
  agentName: 'Mila',
  customerName: 'Ada',
  customerEmail: 'ada@example.com',
  channelType: 'web_widget',
  reason: 'Customer asks for a person',
  customerMessage: 'Can I talk to a real person?',
  dashboardUrl: 'https://app.example.com/dashboard/inbox?conversation=c1',
}

describe('inbox notification settings', () => {
  test('are off by default with both events selected', () => {
    expect(defaultInboxNotificationSettings()).toEqual({
      enabled: false,
      events: { handoff: true, ticket: true },
      email: { enabled: false, address: '', transportChannelId: '' },
      slack: { enabled: false, destination: '', transportChannelId: '' },
    })
    expect(normalizeInboxNotificationSettings(undefined)).toEqual(defaultInboxNotificationSettings())
  })

  test('normalizes addresses and Slack ids', () => {
    const result = validateInboxNotificationSettings({ ...valid, slack: { enabled: true, destination: 'c0123456789', transportChannelId: 's1' } })
    expect(result).toEqual({
      ok: true,
      value: {
        enabled: true,
        events: { handoff: true, ticket: false },
        email: { enabled: true, address: 'team@example.com', transportChannelId: 'ch1' },
        slack: { enabled: true, destination: 'C0123456789', transportChannelId: 's1' },
      },
    })
  })

  test('rejects incomplete or unusable settings', () => {
    const error = (value: unknown) => {
      const result = validateInboxNotificationSettings(value)
      return result.ok ? null : result.error
    }
    expect(error(null)).toBe('Notification enabled state is required.')
    expect(error({ ...valid, events: { handoff: true } })).toBe('Choose which events send a notification.')
    expect(error({ ...valid, email: { ...valid.email, address: 'not-an-email' } })).toBe('Enter a valid notification email address.')
    expect(error({ ...valid, email: { ...valid.email, transportChannelId: '' } })).toBe('Choose how notification emails are sent.')
    expect(error({ ...valid, slack: { enabled: true, destination: '#support', transportChannelId: 's1' } })).toContain('Slack channel or conversation ID')
    expect(error({ ...valid, email: { ...valid.email, enabled: false } })).toBe('Enable at least one notification destination.')
    expect(error({ ...valid, events: { handoff: false, ticket: false } })).toBe('Choose at least one event to be notified about.')
  })

  test('keeps destinations while notifications are switched off', () => {
    expect(validateInboxNotificationSettings({ ...valid, enabled: false, events: { handoff: false, ticket: false } }).ok).toBe(true)
  })

  test('the platform sender needs both a key and a From address', () => {
    expect(platformEmailSender({})).toBeNull()
    expect(platformEmailSender({ NOTIFICATION_EMAIL_API_KEY: 'k' })).toBeNull()
    expect(platformEmailSender({ NOTIFICATION_EMAIL_API_KEY: ' k ', NOTIFICATION_EMAIL_FROM: 'Ayooda <alerts@example.com>' }))
      .toEqual({ apiKey: 'k', from: 'Ayooda <alerts@example.com>', provider: 'resend' })
  })

  test('the platform sender uses the named provider and is off for an unknown one', () => {
    const env = { NOTIFICATION_EMAIL_API_KEY: 'k', NOTIFICATION_EMAIL_FROM: 'alerts@example.com' }
    expect(platformEmailSender({ ...env, NOTIFICATION_EMAIL_PROVIDER: ' Postmark ' })?.provider).toBe('postmark')
    expect(platformEmailSender({ ...env, NOTIFICATION_EMAIL_PROVIDER: '' })?.provider).toBe('resend')
    expect(platformEmailSender({ ...env, NOTIFICATION_EMAIL_PROVIDER: 'sendgrid' })).toBeNull()
  })
})

describe('inbox notification copy', () => {
  test('a hand-off names the customer, the reason and the message, and links to the conversation', () => {
    const copy = inboxNotificationCopy(handoff)
    expect(copy.subject).toBe('Customer waiting for a person: Ada')
    expect(copy.text).toContain('Ada is waiting for a person in a conversation with Mila. The agent has stopped replying.')
    expect(copy.text).toContain('Customer: Ada <ada@example.com>')
    expect(copy.text).toContain('Channel: Web widget')
    expect(copy.text).toContain('Reason: Customer asks for a person')
    expect(copy.text).toContain('Last message:\nCan I talk to a real person?')
    expect(copy.text.endsWith('Open the conversation: https://app.example.com/dashboard/inbox?conversation=c1')).toBe(true)
  })

  test('an anonymous visitor is described without inventing contact details', () => {
    const copy = inboxNotificationCopy({ ...handoff, customerName: null, customerEmail: null, reason: null, customerMessage: null })
    expect(copy.subject).toBe('Customer waiting for a person: A visitor')
    expect(copy.text).toContain('Customer: Visitor (no contact details)')
    expect(copy.text).not.toContain('Reason:')
    expect(copy.text).not.toContain('Last message:')
  })

  test('a ticket leads with its number and subject', () => {
    const copy = inboxNotificationCopy({
      ...handoff, kind: 'ticket', customerName: null,
      ticket: { number: 12, subject: 'Wrong name on the cover', description: 'The cover says Anna, it should be Hanna.', priority: 'normal' },
    })
    expect(copy.subject).toBe('New ticket #12: Wrong name on the cover')
    expect(copy.text).toContain('ada@example.com left a request with Mila.')
    expect(copy.text).toContain('Ticket: #12 · Wrong name on the cover')
    expect(copy.text).toContain('Request:\nThe cover says Anna, it should be Hanna.')
  })

  test('customer text is escaped in the HTML body and long messages are cut', () => {
    const copy = inboxNotificationCopy({ ...handoff, customerName: '<b>Ada</b>', customerMessage: `<script>alert(1)</script>${'x'.repeat(2000)}` })
    expect(copy.html).not.toContain('<script>')
    expect(copy.html).toContain('&lt;b&gt;Ada&lt;/b&gt;')
    expect(copy.text.length).toBeLessThan(1200)
  })

  test('the dashboard link uses the configured web origin', () => {
    expect(inboxDashboardUrl('a b', { WEB_PUBLIC_URL: 'https://app.example.com/' })).toBe('https://app.example.com/dashboard/inbox?conversation=a%20b')
  })
})

describe('dispatchInboxNotification', () => {
  const settings = normalizeInboxNotificationSettings({
    ...valid,
    email: { enabled: true, address: 'team@example.com', transportChannelId: PLATFORM_EMAIL_TRANSPORT },
    slack: { enabled: true, destination: 'C0123456789', transportChannelId: 's1' },
  })

  test('the email goes out with the transport\'s provider', async () => {
    const emails: any[] = []
    await dispatchInboxNotification('w', { ...settings, slack: { ...settings.slack, enabled: false } }, handoff, {
      emailTransport: async () => ({ apiKey: 'k', from: 'alerts@example.com', provider: 'postmark' }),
      platformRecipientAllowed: async () => true,
      slackToken: async () => 'xoxb',
      sendEmail: async (input) => { emails.push(input) },
      sendSlackMessage: async () => {},
    })
    expect(emails).toHaveLength(1)
    expect(emails[0]).toMatchObject({ provider: 'postmark', apiKey: 'k', to: 'team@example.com' })
  })

  test('sends to every enabled destination', async () => {
    const emails: any[] = []
    const slack: any[] = []
    const result = await dispatchInboxNotification('w', settings, handoff, {
      emailTransport: async (workspaceId, id) => ({ apiKey: `key-${workspaceId}-${id}`, from: 'alerts@example.com' }),
      platformRecipientAllowed: async () => true,
      slackToken: async () => 'xoxb',
      sendEmail: async (input) => { emails.push(input) },
      sendSlackMessage: async (token, channel, text) => { slack.push({ token, channel, text }) },
    })

    expect(result).toEqual({ delivered: 2, failed: 0, detail: null })
    expect(emails[0]).toMatchObject({ apiKey: 'key-w-platform', from: 'alerts@example.com', to: 'team@example.com', subject: 'Customer waiting for a person: Ada' })
    expect(slack[0]).toMatchObject({ token: 'xoxb', channel: 'C0123456789' })
    expect(slack[0].text.startsWith('*Customer waiting for a person: Ada*\n')).toBe(true)
  })

  test('one failing destination does not stop the other and is reported', async () => {
    let slackSent = false
    const result = await dispatchInboxNotification('w', settings, handoff, {
      emailTransport: async () => { throw new Error('Configured notification email channel is unavailable.') },
      platformRecipientAllowed: async () => true,
      slackToken: async () => 'xoxb',
      sendEmail: async () => {},
      sendSlackMessage: async () => { slackSent = true },
    })
    expect(slackSent).toBe(true)
    expect(result).toEqual({ delivered: 1, failed: 1, detail: 'Configured notification email channel is unavailable.' })
  })

  test('the platform sender refuses an address that is not a verified teammate', async () => {
    let emailed = false
    const result = await dispatchInboxNotification('w', settings, handoff, {
      emailTransport: async () => ({ apiKey: 'k', from: 'alerts@example.com' }),
      platformRecipientAllowed: async () => false,
      slackToken: async () => 'xoxb',
      sendEmail: async () => { emailed = true },
      sendSlackMessage: async () => {},
    })
    expect(emailed).toBe(false)
    expect(result).toEqual({ delivered: 1, failed: 1, detail: PLATFORM_RECIPIENT_ERROR })
  })

  test('a workspace email channel may write to any address', async () => {
    const own = normalizeInboxNotificationSettings({ ...valid, email: { enabled: true, address: 'support@customer.example', transportChannelId: 'ch1' } })
    const emails: any[] = []
    const result = await dispatchInboxNotification('w', own, handoff, {
      emailTransport: async () => ({ apiKey: 'k', from: 'help@customer.example' }),
      platformRecipientAllowed: async () => { throw new Error('must not be asked') },
      slackToken: async () => 'xoxb',
      sendEmail: async (input) => { emails.push(input) },
      sendSlackMessage: async () => {},
    })
    expect(result).toEqual({ delivered: 1, failed: 0, detail: null })
    expect(emails[0].to).toBe('support@customer.example')
  })

  test('what the customer typed cannot become a Slack link or mention', async () => {
    const slack: string[] = []
    await dispatchInboxNotification('w', settings, { ...handoff, customerName: '<!channel>', customerMessage: 'see <https://evil.example|your invoice> & reply' }, {
      emailTransport: async () => ({ apiKey: 'k', from: 'alerts@example.com' }),
      platformRecipientAllowed: async () => true,
      slackToken: async () => 'xoxb',
      sendEmail: async () => {},
      sendSlackMessage: async (_token, _channel, text) => { slack.push(text) },
    })
    expect(slack[0]).not.toContain('<')
    expect(slack[0]).not.toContain('>')
    expect(slack[0]).toContain('&lt;!channel&gt;')
    expect(slack[0]).toContain('see &lt;https://evil.example|your invoice&gt; &amp; reply')
  })

  test('sends nothing when no destination is enabled', async () => {
    const off = normalizeInboxNotificationSettings({ ...valid, email: { ...valid.email, enabled: false } })
    const fail = async () => { throw new Error('must not be called') }
    const result = await dispatchInboxNotification('w', off, handoff, { emailTransport: fail, platformRecipientAllowed: fail, slackToken: fail, sendEmail: fail, sendSlackMessage: fail })
    expect(result).toEqual({ delivered: 0, failed: 0, detail: null })
  })
})

describe('wantsInboxNotification', () => {
  const policy = normalizeInboxNotificationSettings(valid)

  test('follows the event switches', () => {
    expect(wantsInboxNotification(policy, 'handoff')).toBe(true)
    expect(wantsInboxNotification(policy, 'ticket')).toBe(false)
  })

  test('a ticket that hands the conversation off counts as a hand-off', () => {
    expect(wantsInboxNotification(policy, 'ticket', true)).toBe(true)
    const ticketsOnly = { ...policy, events: { handoff: false, ticket: true } }
    expect(wantsInboxNotification(ticketsOnly, 'ticket', true)).toBe(true)
    expect(wantsInboxNotification({ ...policy, events: { handoff: false, ticket: false } }, 'ticket', true)).toBe(false)
  })

  test('nothing is wanted when the policy is off or has no destination', () => {
    expect(wantsInboxNotification({ ...policy, enabled: false }, 'handoff')).toBe(false)
    expect(wantsInboxNotification({ ...policy, email: { ...policy.email, enabled: false } }, 'handoff')).toBe(false)
    expect(wantsInboxNotification(defaultInboxNotificationSettings(), 'handoff')).toBe(false)
  })
})

describe('escapeSlackText', () => {
  test('escapes the three characters Slack treats as markup', () => {
    expect(escapeSlackText('a < b > c & d')).toBe('a &lt; b &gt; c &amp; d')
    expect(escapeSlackText('&lt;')).toBe('&amp;lt;')
    expect(escapeSlackText('plain text')).toBe('plain text')
  })
})

describe('platformRecipientAllowed', () => {
  const lookups = (user: { uid: string; emailVerified: boolean } | null, workspaceId: string | null) => ({
    asked: [] as string[],
    async userByEmail(address: string) { this.asked.push(address); return user },
    async workspaceOf() { return workspaceId },
  })

  test('allows a verified sign-in address of a teammate', async () => {
    const deps = lookups({ uid: 'u1', emailVerified: true }, 'w')
    expect(await platformRecipientAllowed('w', ' Owner@Example.com ', deps)).toBe(true)
    expect(deps.asked).toEqual(['owner@example.com'])
  })

  test('refuses an address nobody signs in with', async () => {
    expect(await platformRecipientAllowed('w', 'stranger@example.com', lookups(null, null))).toBe(false)
  })

  test('refuses an unverified address, which anyone could have signed up with', async () => {
    expect(await platformRecipientAllowed('w', 'victim@example.com', lookups({ uid: 'u1', emailVerified: false }, 'w'))).toBe(false)
  })

  test('refuses a verified user of another workspace', async () => {
    expect(await platformRecipientAllowed('w', 'other@example.com', lookups({ uid: 'u2', emailVerified: true }, 'other'))).toBe(false)
  })
})

describe('createSendLimiter', () => {
  test('allows the limit inside the window, per key, and recovers after it', () => {
    const allowed = createSendLimiter(2, 1000)
    expect(allowed('w', 0)).toBe(true)
    expect(allowed('w', 100)).toBe(true)
    expect(allowed('w', 200)).toBe(false)
    expect(allowed('other', 200)).toBe(true)
    expect(allowed('w', 1001)).toBe(true)
    expect(allowed('w', 1050)).toBe(false)
  })

  test('a refused attempt does not extend the wait', () => {
    const allowed = createSendLimiter(1, 1000)
    expect(allowed('w', 0)).toBe(true)
    expect(allowed('w', 900)).toBe(false)
    expect(allowed('w', 1001)).toBe(true)
  })
})
