/**
 * Inbox notifications: tell the team, outside the dashboard, that a customer
 * needs a person (a conversation was handed off) or that a ticket was created.
 *
 * Delivery reuses what a workspace already has: an email channel (its Resend
 * key) or a Slack app. A deployment can also configure one platform sender
 * (NOTIFICATION_EMAIL_API_KEY + NOTIFICATION_EMAIL_FROM, with Resend or
 * Postmark as NOTIFICATION_EMAIL_PROVIDER) so email works for a workspace that
 * has connected neither.
 *
 * A notification is best effort. It never fails or delays the customer's turn
 * beyond a short cap, and a failed delivery is recorded on the settings
 * document for the owner to see, not retried.
 */
import { isEmailAddress } from '@ayooda/shared'
import { adminAuth, adminDb } from './firebase-admin'
import { decryptSecret } from './crypto'
import { sendEmail, type EmailProvider } from './email/client'
import { sendSlackMessage } from './slack/client'

export type InboxNotificationKind = 'handoff' | 'ticket'

/** `email.transportChannelId` value meaning "send with the platform sender". */
export const PLATFORM_EMAIL_TRANSPORT = 'platform'

export interface InboxNotificationSettings {
  enabled: boolean
  events: { handoff: boolean; ticket: boolean }
  email: { enabled: boolean; address: string; transportChannelId: string }
  slack: { enabled: boolean; destination: string; transportChannelId: string }
}

export interface InboxNotificationDelivery {
  delivered: number
  failed: number
  detail: string | null
}

export interface InboxNotificationContent {
  kind: InboxNotificationKind
  agentName: string
  customerName: string | null
  customerEmail: string | null
  channelType: string | null
  /** Why the conversation was handed off (workflow rule name), when known. */
  reason?: string | null
  /** The customer's message that triggered the hand-off, when known. */
  customerMessage?: string | null
  ticket?: { number: number; subject: string; description: string; priority: string } | null
  dashboardUrl: string
}

const SETTINGS_CACHE_MS = 60_000
const SLACK_DESTINATION_RE = /^[CDG][A-Z0-9]{8,32}$/i
const QUOTE_LIMIT = 600
const settingsCache = new Map<string, { value: InboxNotificationSettings; expiresAt: number }>()

const CHANNEL_NAMES: Record<string, string> = {
  web_widget: 'Web widget', telegram: 'Telegram', email: 'Email', slack: 'Slack', sms: 'SMS',
}

export function defaultInboxNotificationSettings(): InboxNotificationSettings {
  return {
    enabled: false,
    events: { handoff: true, ticket: true },
    email: { enabled: false, address: '', transportChannelId: '' },
    slack: { enabled: false, destination: '', transportChannelId: '' },
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function normalizeInboxNotificationSettings(value: unknown): InboxNotificationSettings {
  const input = record(value)
  const events = record(input.events)
  const email = record(input.email)
  const slack = record(input.slack)
  return {
    enabled: input.enabled === true,
    // Both events default to on: a workspace that enables notifications wants them.
    events: { handoff: events.handoff !== false, ticket: events.ticket !== false },
    email: {
      enabled: email.enabled === true,
      address: typeof email.address === 'string' ? email.address.trim().toLowerCase() : '',
      transportChannelId: typeof email.transportChannelId === 'string' ? email.transportChannelId.trim() : '',
    },
    slack: {
      enabled: slack.enabled === true,
      destination: typeof slack.destination === 'string' ? slack.destination.trim().toUpperCase() : '',
      transportChannelId: typeof slack.transportChannelId === 'string' ? slack.transportChannelId.trim() : '',
    },
  }
}

export function validateInboxNotificationSettings(value: unknown):
  | { ok: true; value: InboxNotificationSettings }
  | { ok: false; error: string } {
  const input = record(value)
  if (typeof input.enabled !== 'boolean') return { ok: false, error: 'Notification enabled state is required.' }
  const events = record(input.events)
  if (typeof events.handoff !== 'boolean' || typeof events.ticket !== 'boolean') {
    return { ok: false, error: 'Choose which events send a notification.' }
  }
  if (typeof record(input.email).enabled !== 'boolean' || typeof record(input.slack).enabled !== 'boolean') {
    return { ok: false, error: 'Each notification destination needs an enabled state.' }
  }
  const settings = normalizeInboxNotificationSettings(value)
  if (settings.email.enabled) {
    if (!isEmailAddress(settings.email.address)) return { ok: false, error: 'Enter a valid notification email address.' }
    if (!settings.email.transportChannelId || settings.email.transportChannelId.length > 128) {
      return { ok: false, error: 'Choose how notification emails are sent.' }
    }
  }
  if (settings.slack.enabled) {
    if (!SLACK_DESTINATION_RE.test(settings.slack.destination)) {
      return { ok: false, error: 'Enter a Slack channel or conversation ID such as C0123456789.' }
    }
    if (!settings.slack.transportChannelId || settings.slack.transportChannelId.length > 128) {
      return { ok: false, error: 'Choose a valid Slack app for notification delivery.' }
    }
  }
  if (settings.enabled) {
    if (!settings.email.enabled && !settings.slack.enabled) return { ok: false, error: 'Enable at least one notification destination.' }
    if (!settings.events.handoff && !settings.events.ticket) return { ok: false, error: 'Choose at least one event to be notified about.' }
  }
  return { ok: true, value: settings }
}

/**
 * The platform sender mails from the deployment's own domain, and anyone can
 * sign up and become a workspace owner. Two rules keep it from being a relay
 * for mail to strangers: it only writes to a teammate's verified sign-in
 * address (platformRecipientAllowed), and each workspace gets a small hourly
 * budget.
 */
const PLATFORM_EMAILS_PER_HOUR = 30
const HOUR_MS = 60 * 60 * 1000
const TESTS_PER_WINDOW = 5
const TEST_WINDOW_MS = 10 * 60 * 1000

/**
 * A sliding-window limiter with its own window. (lib/rate-limit shares one
 * sweep across callers and assumes they all use the same window, so an hourly
 * budget cannot live there.) Per instance, like that one.
 */
export function createSendLimiter(limit: number, windowMs: number): (key: string, now?: number) => boolean {
  const sent = new Map<string, number[]>()
  return (key, now = Date.now()) => {
    const live = (sent.get(key) ?? []).filter((time) => time > now - windowMs)
    if (live.length >= limit) {
      sent.set(key, live)
      return false
    }
    live.push(now)
    sent.set(key, live)
    return true
  }
}

const platformEmailAllowed = createSendLimiter(PLATFORM_EMAILS_PER_HOUR, HOUR_MS)
/** Whether this workspace may send another test notification now; counts the attempt. */
export const inboxTestAllowed = createSendLimiter(TESTS_PER_WINDOW, TEST_WINDOW_MS)

export const PLATFORM_RECIPIENT_ERROR = 'The Ayooda sender can only email the verified sign-in address of someone in this workspace. Use that address, or send with your own email channel.'

export interface PlatformRecipientLookups {
  /** The account that signs in with this address, or null. */
  userByEmail(address: string): Promise<{ uid: string; emailVerified: boolean } | null>
  /** The workspace that account belongs to, or null. */
  workspaceOf(uid: string): Promise<string | null>
}

const liveRecipientLookups: PlatformRecipientLookups = {
  async userByEmail(address) {
    try {
      const user = await adminAuth.getUserByEmail(address)
      return { uid: user.uid, emailVerified: user.emailVerified }
    } catch {
      return null
    }
  },
  async workspaceOf(uid) {
    const snap = await adminDb.doc(`users/${uid}`).get()
    const workspaceId = snap.data()?.workspaceId
    return typeof workspaceId === 'string' ? workspaceId : null
  },
}

/** Whether the platform sender may write to this address on behalf of this workspace. */
export async function platformRecipientAllowed(
  workspaceId: string,
  address: string,
  lookups: PlatformRecipientLookups = liveRecipientLookups,
): Promise<boolean> {
  const user = await lookups.userByEmail(address.trim().toLowerCase())
  if (!user?.emailVerified) return false
  return await lookups.workspaceOf(user.uid) === workspaceId
}

export interface EmailTransport {
  apiKey: string
  from: string
  /** Resend when omitted. */
  provider?: EmailProvider
}

const PLATFORM_EMAIL_PROVIDERS: readonly EmailProvider[] = ['resend', 'postmark']

/**
 * The deployment-wide email sender, when one is configured. An unknown
 * NOTIFICATION_EMAIL_PROVIDER counts as not configured: guessing would hand
 * the key to the wrong provider.
 */
export function platformEmailSender(env: Record<string, string | undefined> = process.env): Required<EmailTransport> | null {
  const apiKey = env.NOTIFICATION_EMAIL_API_KEY?.trim()
  const from = env.NOTIFICATION_EMAIL_FROM?.trim()
  const provider = (env.NOTIFICATION_EMAIL_PROVIDER?.trim().toLowerCase() || 'resend') as EmailProvider
  if (!apiKey || !from || !PLATFORM_EMAIL_PROVIDERS.includes(provider)) return null
  return { apiKey, from, provider }
}

function settingsRef(workspaceId: string) {
  return adminDb.doc(`workspaces/${workspaceId}/inboxNotificationSettings/default`)
}

export async function loadInboxNotificationSettings(workspaceId: string): Promise<InboxNotificationSettings> {
  const cached = settingsCache.get(workspaceId)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  const snap = await settingsRef(workspaceId).get()
  const value = normalizeInboxNotificationSettings(snap.data())
  settingsCache.set(workspaceId, { value, expiresAt: Date.now() + SETTINGS_CACHE_MS })
  return value
}

export function invalidateInboxNotificationSettings(workspaceId: string): void {
  settingsCache.delete(workspaceId)
}

/**
 * Slack reads `<…>` in message text as links and mentions (`<!channel>`,
 * `<https://…|label>`). The text quotes what a customer typed, so those
 * characters are escaped the way Slack documents for literal text.
 */
export function escapeSlackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
}

function oneLine(value: string | null | undefined, limit = 120): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function quote(value: string | null | undefined): string {
  const text = (value ?? '').trim()
  return text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT - 1)}…` : text
}

/** Pure: the subject and body of a notification. */
export function inboxNotificationCopy(content: InboxNotificationContent): { subject: string; text: string; html: string } {
  const customer = content.customerName && content.customerEmail
    ? `${oneLine(content.customerName)} <${content.customerEmail}>`
    : oneLine(content.customerName) || content.customerEmail || 'Visitor (no contact details)'
  const who = oneLine(content.customerName) || content.customerEmail || 'A visitor'
  const channel = content.channelType ? CHANNEL_NAMES[content.channelType] ?? content.channelType.replaceAll('_', ' ') : null
  const agentName = oneLine(content.agentName) || 'Support agent'

  const facts: Array<[string, string]> = [['Customer', customer], ['Agent', agentName]]
  if (channel) facts.push(['Channel', channel])

  let subject: string
  let intro: string
  let quoted = ''
  let quotedLabel = ''
  if (content.kind === 'ticket' && content.ticket) {
    subject = `New ticket #${content.ticket.number}: ${oneLine(content.ticket.subject, 90)}`
    intro = `${who} left a request with ${agentName}.`
    facts.unshift(['Ticket', `#${content.ticket.number} · ${oneLine(content.ticket.subject, 200)}`], ['Priority', content.ticket.priority])
    quoted = quote(content.ticket.description)
    quotedLabel = 'Request'
  } else {
    subject = `Customer waiting for a person: ${oneLine(who, 60)}`
    intro = `${who} is waiting for a person in a conversation with ${agentName}. The agent has stopped replying.`
    if (content.reason) facts.push(['Reason', oneLine(content.reason, 200)])
    quoted = quote(content.customerMessage)
    quotedLabel = 'Last message'
  }

  const text = [
    intro, '',
    ...facts.map(([label, value]) => `${label}: ${value}`),
    ...(quoted ? ['', `${quotedLabel}:`, quoted] : []),
    '', `Open the conversation: ${content.dashboardUrl}`,
  ].join('\n')
  const html = `<p>${escapeHtml(intro)}</p><table cellpadding="0" cellspacing="0">${facts.map(([label, value]) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${escapeHtml(label)}</td><td style="padding:2px 0">${escapeHtml(value)}</td></tr>`).join('')}</table>${quoted ? `<p style="color:#666;margin-bottom:4px">${escapeHtml(quotedLabel)}</p><blockquote style="margin:0;padding:8px 12px;border-left:3px solid #ddd">${escapeHtml(quoted).replace(/\n/g, '<br>')}</blockquote>` : ''}<p><a href="${escapeHtml(content.dashboardUrl)}">Open the conversation</a></p>`
  return { subject, text, html }
}

export interface InboxNotificationTransports {
  /** Resolve the provider key and From address for the configured email transport. */
  emailTransport(workspaceId: string, transportChannelId: string): Promise<EmailTransport>
  /** Whether the platform sender may write to this address for this workspace. */
  platformRecipientAllowed(workspaceId: string, address: string): Promise<boolean>
  /** Resolve the bot token of the configured Slack app. */
  slackToken(workspaceId: string, transportChannelId: string): Promise<string>
  sendEmail: typeof sendEmail
  sendSlackMessage: (token: string, channel: string, text: string) => Promise<void>
}

const liveTransports: InboxNotificationTransports = {
  async emailTransport(workspaceId, transportChannelId) {
    if (transportChannelId === PLATFORM_EMAIL_TRANSPORT) {
      const platform = platformEmailSender()
      if (!platform) throw new Error('The platform email sender is not configured.')
      if (!platformEmailAllowed(workspaceId)) {
        throw new Error('The Ayooda sender reached its hourly limit for this workspace.')
      }
      return platform
    }
    const transport = await adminDb.doc(`workspaces/${workspaceId}/channels/${transportChannelId}`).get()
    const data = transport.data()
    if (!transport.exists || data?.type !== 'email' || data.isActive === false) throw new Error('Configured notification email channel is unavailable.')
    return { apiKey: decryptSecret(String(data.resendApiKeyEnc ?? '')), from: String(data.config?.fromAddress ?? '') }
  },
  async slackToken(workspaceId, transportChannelId) {
    const transport = await adminDb.doc(`workspaces/${workspaceId}/channels/${transportChannelId}`).get()
    const data = transport.data()
    if (!transport.exists || data?.type !== 'slack' || data.isActive === false) throw new Error('Configured notification Slack app is unavailable.')
    return decryptSecret(String(data.slackBotTokenEnc ?? ''))
  },
  platformRecipientAllowed: (workspaceId, address) => platformRecipientAllowed(workspaceId, address),
  sendEmail,
  sendSlackMessage: (token, channel, text) => sendSlackMessage(token, channel, text),
}

/** Send one notification to every enabled destination. Never throws. */
export async function dispatchInboxNotification(
  workspaceId: string,
  settings: InboxNotificationSettings,
  content: InboxNotificationContent,
  transports: InboxNotificationTransports = liveTransports,
): Promise<InboxNotificationDelivery> {
  const copy = inboxNotificationCopy(content)
  const deliveries: Promise<void>[] = []
  if (settings.email.enabled) {
    deliveries.push((async () => {
      // Checked again at send time: the recipient may have left the workspace since the policy was saved.
      if (settings.email.transportChannelId === PLATFORM_EMAIL_TRANSPORT
        && !await transports.platformRecipientAllowed(workspaceId, settings.email.address)) {
        throw new Error(PLATFORM_RECIPIENT_ERROR)
      }
      const transport = await transports.emailTransport(workspaceId, settings.email.transportChannelId)
      await transports.sendEmail({ ...transport, to: settings.email.address, subject: copy.subject, text: copy.text, html: copy.html })
    })())
  }
  if (settings.slack.enabled) {
    deliveries.push((async () => {
      const token = await transports.slackToken(workspaceId, settings.slack.transportChannelId)
      await transports.sendSlackMessage(token, settings.slack.destination, `*${escapeSlackText(copy.subject)}*\n${escapeSlackText(copy.text)}`)
    })())
  }
  const results = await Promise.allSettled(deliveries)
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  return {
    delivered: results.length - failures.length,
    failed: failures.length,
    detail: failures.length
      ? failures.map((failure) => String(failure.reason instanceof Error ? failure.reason.message : failure.reason)).join(' · ').slice(0, 240)
      : null,
  }
}

export function inboxDashboardUrl(conversationId: string, env: Record<string, string | undefined> = process.env): string {
  const base = (env.WEB_PUBLIC_URL ?? 'https://app.ayooda.live').replace(/\/$/, '')
  return `${base}/dashboard/inbox?conversation=${encodeURIComponent(conversationId)}`
}

async function recordDelivery(workspaceId: string, kind: InboxNotificationKind | 'test', delivery: InboxNotificationDelivery): Promise<void> {
  await settingsRef(workspaceId).set({
    lastDeliveryAt: new Date(),
    lastDeliveryKind: kind,
    lastDeliveryStatus: delivery.failed === 0 ? 'delivered' : delivery.delivered > 0 ? 'partial' : 'failed',
    lastDeliveryDetail: delivery.detail,
  }, { merge: true })
}

/** Send a sample notification through the saved destinations, whatever the event switches say. */
export async function sendTestInboxNotification(workspaceId: string, settings: InboxNotificationSettings): Promise<InboxNotificationDelivery> {
  const delivery = await dispatchInboxNotification(workspaceId, settings, {
    kind: 'handoff',
    agentName: 'Your agent',
    customerName: 'Test customer',
    customerEmail: 'customer@example.com',
    channelType: 'web_widget',
    reason: 'Test notification',
    customerMessage: 'This is a test notification from Ayooda. Real ones link to the conversation that needs you.',
    dashboardUrl: inboxDashboardUrl('').replace(/\?conversation=$/, ''),
  })
  await recordDelivery(workspaceId, 'test', delivery).catch((error) => console.warn('[inbox-notifications] could not record the test delivery:', error))
  return delivery
}

const NOTIFY_CAP_MS = 2_500

/**
 * Pure: whether the policy asks for a notification about this event. A ticket
 * that also hands the conversation to a person counts as a hand-off too, so a
 * team that only follows hand-offs still hears about it.
 */
export function wantsInboxNotification(settings: InboxNotificationSettings, kind: InboxNotificationKind, handedOff = false): boolean {
  if (!settings.enabled) return false
  if (!settings.email.enabled && !settings.slack.enabled) return false
  return settings.events[kind] || (handedOff && settings.events.handoff)
}

/**
 * Notify the team about one conversation. Reads the conversation for the
 * customer's identity, so call it after the hand-off or ticket is stored.
 *
 * Resolves within NOTIFY_CAP_MS even if a provider is slow (the delivery keeps
 * going in the background) and never rejects, so it is safe to await in a turn.
 */
export async function notifyInbox(input: {
  workspaceId: string
  conversationId: string
  kind: InboxNotificationKind
  agentId: string
  /** Skips the agent lookup when the caller already has the name. */
  agentName?: string
  reason?: string | null
  customerMessage?: string | null
  ticket?: InboxNotificationContent['ticket']
  /** For a ticket: creating it also left the conversation waiting for a person. */
  handedOff?: boolean
}): Promise<void> {
  const work = (async () => {
    const settings = await loadInboxNotificationSettings(input.workspaceId)
    if (!wantsInboxNotification(settings, input.kind, input.handedOff)) return
    const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null
    const [conversationSnap, agentSnap] = await Promise.all([
      adminDb.doc(`workspaces/${input.workspaceId}/conversations/${input.conversationId}`).get(),
      input.agentName ? null : adminDb.doc(`workspaces/${input.workspaceId}/agents/${input.agentId}`).get(),
    ])
    const conversation = conversationSnap.data() ?? {}
    const delivery = await dispatchInboxNotification(input.workspaceId, settings, {
      kind: input.kind,
      agentName: input.agentName ?? text(agentSnap?.data()?.name) ?? 'Support agent',
      customerName: text(conversation.customerName),
      customerEmail: text(conversation.emailReplyTo) ?? text(conversation.customerEmail),
      channelType: text(conversation.channelType),
      reason: input.reason,
      customerMessage: input.customerMessage,
      ticket: input.ticket,
      dashboardUrl: inboxDashboardUrl(input.conversationId),
    })
    if (delivery.failed) console.warn(`[inbox-notifications] ${input.kind} notification for ${input.workspaceId}: ${delivery.detail}`)
    await recordDelivery(input.workspaceId, input.kind, delivery)
  })().catch((error) => console.warn('[inbox-notifications] notification failed:', error))

  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, NOTIFY_CAP_MS) })])
  if (timer) clearTimeout(timer)
}
