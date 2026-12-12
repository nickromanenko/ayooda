import { Hono } from 'hono'
import { adminDb } from '../lib/firebase-admin'
import { requireAuth, requireOwner, type AuthVariables } from '../middleware/auth'
import { listAlertTransports } from '../lib/channels/alerts'
import {
  PLATFORM_EMAIL_TRANSPORT,
  PLATFORM_RECIPIENT_ERROR,
  inboxTestAllowed,
  invalidateInboxNotificationSettings,
  loadInboxNotificationSettings,
  platformEmailSender,
  platformRecipientAllowed,
  sendTestInboxNotification,
  validateInboxNotificationSettings,
  type InboxNotificationSettings,
} from '../lib/inbox-notifications'

const notifications = new Hono<{ Variables: AuthVariables }>()

notifications.use('*', requireAuth)
notifications.use('*', requireOwner)

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    return (value.toDate() as Date).toISOString()
  }
  return null
}

/** Usable delivery transports: the workspace's own channels, plus the platform sender when configured. */
async function transportsFor(workspaceId: string) {
  const transports = await listAlertTransports(workspaceId)
  return {
    email: [
      ...(platformEmailSender() ? [{ id: PLATFORM_EMAIL_TRANSPORT, label: 'Ayooda' }] : []),
      ...transports.email,
    ],
    slack: transports.slack,
  }
}

/** Why the policy cannot be used as it stands, or null when it can. */
async function unusablePolicy(workspaceId: string, settings: InboxNotificationSettings): Promise<string | null> {
  const transports = await transportsFor(workspaceId)
  if (settings.email.enabled && !transports.email.some((transport) => transport.id === settings.email.transportChannelId)) {
    return 'The selected email sender is unavailable.'
  }
  if (settings.slack.enabled && !transports.slack.some((transport) => transport.id === settings.slack.transportChannelId)) {
    return 'The selected Slack app is unavailable.'
  }
  // The platform sender mails from Ayooda's domain, so it writes only to teammates.
  if (settings.email.enabled && settings.email.transportChannelId === PLATFORM_EMAIL_TRANSPORT
    && !await platformRecipientAllowed(workspaceId, settings.email.address)) {
    return PLATFORM_RECIPIENT_ERROR
  }
  return null
}

/** GET /notifications/inbox — the notification policy, usable transports and the last delivery. */
notifications.get('/inbox', async (c) => {
  const workspaceId = c.get('workspaceId')
  const [settings, transports, stored] = await Promise.all([
    loadInboxNotificationSettings(workspaceId),
    transportsFor(workspaceId),
    adminDb.doc(`workspaces/${workspaceId}/inboxNotificationSettings/default`).get(),
  ])
  const data = stored.data()
  return c.json({
    settings: {
      ...settings,
      email: {
        ...settings.email,
        address: settings.email.address || c.get('email'),
        transportChannelId: settings.email.transportChannelId || transports.email[0]?.id || '',
      },
      slack: {
        ...settings.slack,
        transportChannelId: settings.slack.transportChannelId || transports.slack[0]?.id || '',
      },
    },
    transports,
    lastDelivery: data?.lastDeliveryAt ? {
      at: iso(data.lastDeliveryAt),
      kind: typeof data.lastDeliveryKind === 'string' ? data.lastDeliveryKind : null,
      status: typeof data.lastDeliveryStatus === 'string' ? data.lastDeliveryStatus : null,
      detail: typeof data.lastDeliveryDetail === 'string' ? data.lastDeliveryDetail : null,
    } : null,
  })
})

/** PUT /notifications/inbox — replace the owner-managed notification policy. */
notifications.put('/inbox', async (c) => {
  const workspaceId = c.get('workspaceId')
  const result = validateInboxNotificationSettings(await c.req.json().catch(() => null))
  if (!result.ok) return c.json({ error: result.error }, 400)
  const unusable = await unusablePolicy(workspaceId, result.value)
  if (unusable) return c.json({ error: unusable }, 400)

  await adminDb.doc(`workspaces/${workspaceId}/inboxNotificationSettings/default`).set({
    ...result.value,
    updatedAt: new Date(),
    updatedBy: c.get('uid'),
  }, { merge: true })
  invalidateInboxNotificationSettings(workspaceId)
  return c.json({ settings: result.value })
})

/** POST /notifications/inbox/test — send a sample notification to the saved destinations. */
notifications.post('/inbox/test', async (c) => {
  const workspaceId = c.get('workspaceId')
  if (!inboxTestAllowed(workspaceId)) {
    return c.json({ error: 'Too many test notifications. Try again in a few minutes.' }, 429)
  }
  invalidateInboxNotificationSettings(workspaceId)
  const settings = await loadInboxNotificationSettings(workspaceId)
  if (!settings.email.enabled && !settings.slack.enabled) {
    return c.json({ error: 'Save at least one notification destination first.' }, 400)
  }
  const unusable = await unusablePolicy(workspaceId, settings)
  if (unusable) return c.json({ error: unusable }, 400)
  const delivery = await sendTestInboxNotification(workspaceId, settings)
  if (delivery.delivered === 0) return c.json({ error: delivery.detail ?? 'The test notification could not be delivered.' }, 502)
  return c.json(delivery)
})

export default notifications
