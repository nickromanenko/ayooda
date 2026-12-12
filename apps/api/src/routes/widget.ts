/**
 * Public widget routes — no auth required.
 * These are called directly from embedded scripts on customer websites.
 *
 * GET  /widget/config/:channelId   — widget appearance + agent info
 * POST /widget/chat                — RAG chat: embed → retrieve → generate → save
 */

import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { widgetStreamUrl } from '../lib/widget-stream'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '../lib/firebase-admin'
import { canHideBranding } from '../lib/channels/branding'
import { runAgentTurn } from '../lib/chat/tools'
import { rateLimit } from '../lib/rate-limit'
import { DEFAULT_WIDGET_APPEARANCE } from '@ayooda/shared'
import {
  channelIdentitySecrets, createWidgetSession, resolveWidgetSession, revokeWidgetSession,
  normalizeUnverifiedWidgetCustomer, resumeUnverifiedWidgetSession,
  verifyWidgetIdentityToken, type WidgetCustomer,
} from '../lib/widget-identity'

const widget = new Hono()

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

const RATE_WINDOW_MS = 60_000
const CHAT_LIMIT_PER_CHANNEL = 60
const CHAT_LIMIT_PER_IP = 30
const EVENTS_LIMIT_PER_IP = 20
const CONFIG_HEARTBEATS_PER_IP = 120

/** Best-effort client IP from Cloud Run's forwarding headers. */
function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const xff = c.req.header('x-forwarded-for')
  if (xff) return xff.split(',')[0]!.trim()
  return c.req.header('x-real-ip') ?? 'unknown'
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Look up a channel doc by its stored `id` field (collection group query). */
async function findChannel(channelId: string) {
  const snap = await adminDb
    .collectionGroup('channels')
    .where('id', '==', channelId)
    .limit(1)
    .get()
  if (snap.empty) return null
  return snap.docs[0]
}

function requestHostname(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const value = c.req.header('origin') ?? c.req.header('referer')
  if (!value) return null
  try { return new URL(value).hostname.toLowerCase() } catch { return null }
}

function domainAllowed(c: { req: { header: (name: string) => string | undefined } }, data: { config?: { allowedDomains?: unknown } }): boolean {
  const allowed = Array.isArray(data.config?.allowedDomains) ? data.config.allowedDomains as string[] : []
  if (allowed.length === 0) return true
  const host = requestHostname(c)
  if (!host) return false
  return allowed.some((domain) => domain.startsWith('*.')
    ? host.endsWith(domain.slice(1)) && host !== domain.slice(2)
    : host === domain)
}

type WidgetIdentity = { visitorId: string; customer?: WidgetCustomer }

async function resolveIdentity(
  workspaceId: string,
  channelId: string,
  channelData: Record<string, unknown>,
  visitorId?: string | null,
  sessionToken?: string | null,
): Promise<WidgetIdentity | null> {
  const session = await resolveWidgetSession(workspaceId, channelId, sessionToken)
  if (session) return session
  // Never silently downgrade an invalid/expired authenticated session to a
  // caller-controlled guest identity, even when this widget also allows guests.
  if (sessionToken) return null
  const settings = channelData.identityVerification as { requireAuthentication?: boolean } | undefined
  if (settings?.requireAuthentication) return null
  if (!visitorId || visitorId.length > 200 || !/^[A-Za-z0-9_-]+$/.test(visitorId)) return null
  return { visitorId }
}

// ---------------------------------------------------------------------------
// GET /widget/ping
// ---------------------------------------------------------------------------

// The widget calls this on the streaming host (WIDGET_STREAM_URL) before it
// moves its streams there, to learn whether the host page's network and
// Content-Security-Policy let it through.
widget.get('/ping', (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// GET /widget/config/:channelId
// ---------------------------------------------------------------------------

widget.get('/config/:channelId', async (c) => {
  const channelId = c.req.param('channelId')
  const channelDoc = await findChannel(channelId)
  if (!channelDoc) return c.json({ error: 'Channel not found' }, 404)
  const data = channelDoc.data()
  // `code` lets the widget tell a deliberate pause from a broken install and stay silent.
  if (data.isActive === false) return c.json({ error: 'This widget is paused.', code: 'paused' }, 404)
  if (!domainAllowed(c, data)) return c.json({ error: 'This widget is not allowed on this domain.' }, 403)
  const config = { ...DEFAULT_WIDGET_APPEARANCE, ...(data.config ?? {}) }
  const originHeader = c.req.header('origin') ?? c.req.header('referer')
  let lastSeenOrigin: string | null = null
  if (originHeader) {
    try { lastSeenOrigin = new URL(originHeader).hostname } catch { /* malformed headers are ignored */ }
  }

  // This is also the installation heartbeat shown in Deploy. It records only
  // the host, never a customer page path or query string.
  if (rateLimit(`widget-config:${clientIp(c)}`, CONFIG_HEARTBEATS_PER_IP, RATE_WINDOW_MS).ok) {
    const day = `d${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`
    void channelDoc.ref.update({
      lastSeenAt: new Date(),
      'stats.views': FieldValue.increment(1),
      [`stats.daily.${day}.loads`]: FieldValue.increment(1),
      ...(lastSeenOrigin ? {
        lastSeenOrigin,
        observedDomains: [...new Set([...(Array.isArray(data.observedDomains) ? data.observedDomains : []).slice(-19), lastSeenOrigin])],
      } : {}),
    }).catch((err) => console.warn('[widget] installation heartbeat failed:', err))
  }

  // The channel carries a cached copy of the agent's name and photo, refreshed
  // only when a channel is reassigned to a different agent. Renaming an agent or
  // uploading a logo would therefore never reach an already-embedded widget, so
  // read the agent live and fall back to the cache only if it has gone.
  // Appearance (colour, position, welcome message) stays channel-level.
  let agentName: string = config.agentName
  let agentPhotoURL: string | null = config.agentPhotoURL ?? null
  const workspaceId = channelDoc.ref.parent.parent?.id
  const agentId = data.agentId as string | undefined
  if (workspaceId && agentId) {
    try {
      const agentSnap = await adminDb.doc(`workspaces/${workspaceId}/agents/${agentId}`).get()
      if (agentSnap.exists) {
        const a = agentSnap.data()!
        agentName = a.name ?? agentName
        agentPhotoURL = a.photoURL ?? null
      }
    } catch (err) {
      // Non-fatal: a stale name beats a widget that fails to load.
      console.warn('[widget] live agent lookup failed, using cached identity:', err)
    }
  }

  // Branding is re-checked here, not just when it is saved: a workspace that
  // turned the line off on a paid plan and later downgraded or lapsed must get
  // it back, and this endpoint is the only thing the embedded widget trusts.
  let showBranding = config.showBranding !== false
  if (!showBranding && workspaceId) {
    try {
      const wsSnap = await adminDb.doc(`workspaces/${workspaceId}`).get()
      if (!canHideBranding(wsSnap.data()?.subscription)) showBranding = true
    } catch (err) {
      // Fail closed — a lookup failure must not silently strip attribution.
      console.warn('[widget] branding tier check failed, showing the line:', err)
      showBranding = true
    }
  }

  return c.json({
    ...config,
    agentName,
    agentPhotoURL,
    showBranding,
    allowedDomains: undefined,
    streamUrl: widgetStreamUrl(),
    identityVerification: {
      enabled: Boolean(data.identityVerification?.enabled),
      requireAuthentication: Boolean(data.identityVerification?.requireAuthentication),
      allowUnverifiedIdentification: data.identityVerification?.allowUnverifiedIdentification !== false,
    },
  })
})

// Exchange either a short-lived, server-signed JWT or browser-provided profile
// for an opaque session. Browser profiles improve operator context but never
// prove identity and cannot restore history from their public ID alone.
widget.post('/session', async (c) => {
  c.header('Cache-Control', 'no-store')
  type SessionBody = { channelId?: string; identityToken?: string; user?: unknown; resumeToken?: string }
  const body: SessionBody = await c.req.json<SessionBody>().catch(() => ({}))
  const hasToken = typeof body.identityToken === 'string' && Boolean(body.identityToken)
  const hasUser = body.user !== undefined
  if (!body.channelId || hasToken === hasUser || (hasToken && body.identityToken!.length > 8192)) {
    return c.json({ error: 'Provide channelId and exactly one of identityToken or user.' }, 400)
  }
  if (!rateLimit(`widget-session:${clientIp(c)}`, 120, RATE_WINDOW_MS).ok) return c.json({ error: 'Too many requests' }, 429)
  const channelDoc = await findChannel(body.channelId)
  if (!channelDoc || channelDoc.data().isActive === false || !domainAllowed(c, channelDoc.data())) return c.json({ error: 'Not found' }, 404)
  const data = channelDoc.data()
  const identitySettings = data.identityVerification ?? {}
  let customer: WidgetCustomer
  let session
  if (hasToken) {
    if (!identitySettings.enabled) return c.json({ error: 'Verified visitors are not enabled for this widget.' }, 403)
    const secrets = channelIdentitySecrets(data)
    if (!secrets.length) return c.json({ error: 'Widget identity verification is not configured.' }, 503)
    try {
      let verified: WidgetCustomer | null = null
      for (const secret of secrets) {
        try { verified = verifyWidgetIdentityToken(body.identityToken!, secret, body.channelId); break } catch { /* try rotation grace key */ }
      }
      if (!verified) throw new Error('Invalid identity token')
      customer = verified
    } catch (error) {
      await channelDoc.ref.update({ 'identityVerification.lastFailureAt': new Date(), 'identityVerification.failureCount': FieldValue.increment(1) }).catch(() => {})
      return c.json({ error: error instanceof Error ? error.message : 'Invalid identity token.' }, 401)
    }
    session = await createWidgetSession(data.workspaceId, body.channelId, customer)
    await channelDoc.ref.update({ 'identityVerification.lastVerifiedAt': new Date() }).catch(() => {})
  } else {
    if (identitySettings.requireAuthentication || identitySettings.allowUnverifiedIdentification === false) {
      return c.json({ error: identitySettings.requireAuthentication ? 'Verified identity is required.' : 'Browser identification is disabled.' }, 403)
    }
    let unverifiedCustomer: ReturnType<typeof normalizeUnverifiedWidgetCustomer>
    try { unverifiedCustomer = normalizeUnverifiedWidgetCustomer(body.user) }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Invalid user.' }, 400) }
    customer = unverifiedCustomer
    session = await resumeUnverifiedWidgetSession(data.workspaceId, body.channelId, body.resumeToken, unverifiedCustomer)
      ?? await createWidgetSession(data.workspaceId, body.channelId, unverifiedCustomer)
    await channelDoc.ref.update({ 'identityVerification.lastUnverifiedAt': new Date() }).catch(() => {})
  }
  const workspaceId: string = data.workspaceId
  // A visitor ID is already scoped to the widget channel. Keep this query on a
  // single field so identity initialization does not depend on a separately
  // deployed composite index, then choose the newest matching conversation.
  const conversations = await adminDb.collection(`workspaces/${workspaceId}/conversations`)
    .where('visitorId', '==', session.visitorId)
    .get()
  const existing = conversations.docs
    .filter((doc) => doc.data().channelId === body.channelId)
    .sort((a, b) => {
      const updatedAt = (doc: typeof a) => doc.data().updatedAt?.toMillis?.() ?? 0
      return updatedAt(b) - updatedAt(a)
    })[0]
  return c.json({
    sessionToken: session.token,
    expiresAt: session.expiresAt.toISOString(),
    conversationId: existing?.id ?? crypto.randomUUID(),
    // Lets the widget skip loading history and the live feed for an id nothing is stored under yet.
    conversationIsNew: !existing,
    identityTrust: customer.trust,
  })
})

widget.delete('/session', async (c) => {
  const body = await c.req.json<{ channelId?: string; sessionToken?: string }>().catch(() => ({} as { channelId?: string; sessionToken?: string }))
  if (!body.channelId || !body.sessionToken) return c.json({ ok: true })
  const channelDoc = await findChannel(body.channelId)
  if (channelDoc) await revokeWidgetSession(channelDoc.data().workspaceId, body.sessionToken)
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// POST /widget/event — small, privacy-safe engagement counters
// ---------------------------------------------------------------------------

widget.post('/event', async (c) => {
  const body: { channelId?: string; event?: string } = await c.req
    .json<{ channelId?: string; event?: string }>()
    .catch(() => ({}))
  if (!body.channelId || !['visible', 'open', 'conversation_started'].includes(body.event ?? '')) {
    return c.json({ error: 'Invalid widget event.' }, 400)
  }
  const limit = rateLimit(`widget-event:${clientIp(c)}`, 120, RATE_WINDOW_MS)
  if (!limit.ok) return c.json({ ok: true })
  const channelDoc = await findChannel(body.channelId)
  if (!channelDoc || channelDoc.data().isActive === false || !domainAllowed(c, channelDoc.data())) {
    return c.json({ error: 'Not found' }, 404)
  }
  const field = body.event === 'visible' ? 'stats.visible' : body.event === 'open' ? 'stats.opens' : 'stats.conversations'
  const dailyField = body.event === 'conversation_started' ? 'conversations' : body.event
  const day = `d${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`
  await channelDoc.ref.update({ [field]: FieldValue.increment(1), [`stats.daily.${day}.${dailyField}`]: FieldValue.increment(1) })
  return c.json({ ok: true })
})

// ---------------------------------------------------------------------------
// POST /widget/conversations/:conversationId/messages/:messageId/feedback
// ---------------------------------------------------------------------------

widget.post('/conversations/:conversationId/messages/:messageId/feedback', async (c) => {
  const conversationId = c.req.param('conversationId')
  const messageId = c.req.param('messageId')
  const body = await c.req.json<{ channelId?: string; visitorId?: string; sessionToken?: string; value?: string }>()
    .catch(() => ({} as { channelId?: string; visitorId?: string; sessionToken?: string; value?: string }))
  if (!body.channelId || !['helpful', 'unhelpful'].includes(body.value ?? '')) {
    return c.json({ error: 'Invalid feedback.' }, 400)
  }
  if (!rateLimit(`widget-feedback:${clientIp(c)}`, 60, RATE_WINDOW_MS).ok) return c.json({ ok: true })

  const channelDoc = await findChannel(body.channelId)
  if (!channelDoc || channelDoc.data().isActive === false || !domainAllowed(c, channelDoc.data())) {
    return c.json({ error: 'Not found' }, 404)
  }
  const workspaceId: string = channelDoc.data().workspaceId
  const identity = await resolveIdentity(workspaceId, body.channelId, channelDoc.data(), body.visitorId, body.sessionToken)
  if (!identity) return c.json({ error: 'Authentication required' }, 401)
  const conversationRef = adminDb.doc(`workspaces/${workspaceId}/conversations/${conversationId}`)
  const messageRef = conversationRef.collection('messages').doc(messageId)
  const value = body.value as 'helpful' | 'unhelpful'

  const found = await adminDb.runTransaction(async (transaction) => {
    const [conversation, message] = await Promise.all([transaction.get(conversationRef), transaction.get(messageRef)])
    if (!conversation.exists || conversation.data()!.visitorId !== identity.visitorId || !message.exists || message.data()!.role === 'user') return false
    const previous = message.data()!.metadata?.visitorFeedback as 'helpful' | 'unhelpful' | undefined
    if (previous === value) return true
    transaction.update(messageRef, { 'metadata.visitorFeedback': value })
    const updates: Record<string, FieldValue> = { [`stats.feedback.${value}`]: FieldValue.increment(1) }
    if (previous) updates[`stats.feedback.${previous}`] = FieldValue.increment(-1)
    transaction.update(channelDoc.ref, updates)
    return true
  })
  return found ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404)
})

// ---------------------------------------------------------------------------
// POST /widget/chat
// ---------------------------------------------------------------------------

interface ChatBody {
  channelId: string
  conversationId: string
  message: string
  visitorId?: string
  sessionToken?: string
}

widget.post('/chat', async (c) => {
  const body = await c.req.json<ChatBody>()
  const { channelId, conversationId, message } = body

  if (!channelId || !conversationId || !message?.trim()) {
    return c.json({ error: 'channelId, conversationId, and message are required' }, 400)
  }

  // Rate limit before any Firestore/LLM work
  const ip = clientIp(c)
  const chLimit = rateLimit(`chat:ch:${channelId}`, CHAT_LIMIT_PER_CHANNEL, RATE_WINDOW_MS)
  const ipLimit = rateLimit(`chat:ip:${ip}`, CHAT_LIMIT_PER_IP, RATE_WINDOW_MS)
  const worst =
    !chLimit.ok && !ipLimit.ok
      ? (chLimit.retryAfterMs >= ipLimit.retryAfterMs ? chLimit : ipLimit)
      : !chLimit.ok
        ? chLimit
        : !ipLimit.ok
          ? ipLimit
          : null
  if (worst) {
    c.header('Retry-After', String(Math.ceil(worst.retryAfterMs / 1000)))
    return c.json({ error: 'Too many requests' }, 429)
  }

  // 1. Look up channel → get workspaceId + agent config
  const channelDoc = await findChannel(channelId)
  if (!channelDoc) return c.json({ error: 'Channel not found' }, 404)
  if (channelDoc.data().isActive === false) return c.json({ error: 'This widget is paused.' }, 404)
  if (!domainAllowed(c, channelDoc.data())) return c.json({ error: 'This widget is not allowed on this domain.' }, 403)

  const workspaceId: string = channelDoc.data().workspaceId
  const identity = await resolveIdentity(workspaceId, channelId, channelDoc.data(), body.visitorId, body.sessionToken)
  if (!identity) return c.json({ error: 'Authentication required' }, 401)

  const { prepareTurn } = await import('../lib/chat/agent-turn')
  const prepared = await prepareTurn({
    workspaceId, channelId, conversationId, visitorId: identity.visitorId, customer: identity.customer, message, channelType: 'web_widget',
    agentId: channelDoc.data().agentId,
  })

  if (prepared.kind === 'gated') {
    return c.json({ error: 'This workspace has reached its plan limit or its trial has ended.', reason: prepared.reason }, 402)
  }
  if (prepared.kind === 'error') {
    return c.json({ error: "This agent's AI model needs an OpenRouter API key. Add one in Settings." }, 502)
  }

  if (prepared.kind === 'silent') {
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'done', data: JSON.stringify({ conversationId, sources: [] }) })
    })
  }
  if (prepared.kind === 'workflow') {
    const message = prepared.message
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'chunk', data: JSON.stringify({ text: message }) })
      await stream.writeSSE({ event: 'done', data: JSON.stringify({ conversationId, messageId: prepared.messageId, sources: prepared.sources, status: prepared.status, workflowAction: prepared.action }) })
    })
  }

  const { chatParams, sources, trace, llmModel, tools, skillTools, mcpTools, trustedTools, persist } = prepared
  const generation = trace.generation({ name: 'llm-chat', model: llmModel, input: { system: chatParams.systemPrompt, messages: chatParams.messages } })

  return streamSSE(c, async (stream) => {
    let generated = ''
    let generationEnded = false
    try {
      if (prepared.prefix) {
        await stream.writeSSE({ event: 'chunk', data: JSON.stringify({ text: `${prepared.prefix}\n\n` }) })
      }
      const gen = runAgentTurn(chatParams, tools, trace, {}, skillTools, mcpTools, trustedTools)
      let promptTokens = 0
      let completionTokens = 0
      while (true) {
        const next = await gen.next()
        if (next.done) { promptTokens = next.value.promptTokens; completionTokens = next.value.completionTokens; break }
        generated += next.value.text
        await stream.writeSSE({ event: 'chunk', data: JSON.stringify({ text: next.value.text }) })
      }
      generated = generated.trim()
      generation.end({ output: generated, usage: { input: promptTokens, output: completionTokens, total: promptTokens + completionTokens } })
      generationEnded = true

      const reply = [prepared.prefix, generated].filter(Boolean).join('\n\n')
      const messageId = await persist(reply, promptTokens, completionTokens)
      await stream.writeSSE({ event: 'done', data: JSON.stringify({ conversationId, messageId, sources }) })
    } catch (err) {
      console.error('[widget/chat] LLM stream failed:', err)
      if (!generationEnded) generation.end({ level: 'ERROR', statusMessage: err instanceof Error ? err.message : String(err) })
      trace.update({ output: { error: 'llm_failed' } })
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: 'Failed to generate response' }) }).catch(() => {})
    }
  })
})

// ---------------------------------------------------------------------------
// GET /widget/conversations/:conversationId/messages
// ---------------------------------------------------------------------------

widget.get('/conversations/:conversationId/messages', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  const conversationId = c.req.param('conversationId')
  const channelId = c.req.query('channelId')
  const visitorId = c.req.query('visitorId')
  const sessionToken = c.req.query('sessionToken')
  if (!channelId) return c.json({ error: 'channelId is required' }, 400)

  const channelDoc = await findChannel(channelId)
  if (!channelDoc) return c.json({ error: 'Not found' }, 404)
  if (channelDoc.data().isActive === false) return c.json({ error: 'Not found' }, 404)
  if (!domainAllowed(c, channelDoc.data())) return c.json({ error: 'Not found' }, 404)

  const workspaceId: string = channelDoc.data().workspaceId
  const identity = await resolveIdentity(workspaceId, channelId, channelDoc.data(), visitorId, sessionToken)
  if (!identity) return c.json({ error: 'Authentication required' }, 401)
  const convRef = adminDb.doc(`workspaces/${workspaceId}/conversations/${conversationId}`)
  const convSnap = await convRef.get()
  if (!convSnap.exists || convSnap.data()!.visitorId !== identity.visitorId) {
    return c.json({ error: 'Not found' }, 404)
  }

  const snapshot = await convRef.collection('messages').orderBy('createdAt', 'desc').limit(50).get()
  const messages = snapshot.docs.reverse().map((doc) => {
    const data = doc.data()
    return {
      id: doc.id,
      role: data.role,
      content: data.content,
      createdAt: data.createdAt?.toDate?.().toISOString(),
      visitorFeedback: data.metadata?.visitorFeedback,
    }
  })
  return c.json({ messages, status: convSnap.data()!.status ?? 'bot' })
})

// ---------------------------------------------------------------------------
// GET /widget/conversations/:conversationId/events
// ---------------------------------------------------------------------------

// Well under the server's idle timeout (see index.ts) and the idle timeouts of
// proxies in between, so a quiet conversation keeps its connection.
const HEARTBEAT_MS = 15_000

widget.get('/conversations/:conversationId/events', async (c) => {
  c.header('Cache-Control', 'no-store')
  const conversationId = c.req.param('conversationId')
  const channelId = c.req.query('channelId')
  const visitorId = c.req.query('visitorId')
  const sessionToken = c.req.query('sessionToken')
  if (!channelId) {
    return c.json({ error: 'channelId is required' }, 400)
  }

  const ip = clientIp(c)
  const evLimit = rateLimit(`events:ip:${ip}`, EVENTS_LIMIT_PER_IP, RATE_WINDOW_MS)
  if (!evLimit.ok) {
    c.header('Retry-After', String(Math.ceil(evLimit.retryAfterMs / 1000)))
    return c.json({ error: 'Too many requests' }, 429)
  }

  const channelDoc = await findChannel(channelId)
  if (!channelDoc) return c.json({ error: 'Not found' }, 404)
  if (channelDoc.data().isActive === false) return c.json({ error: 'Not found' }, 404)
  if (!domainAllowed(c, channelDoc.data())) return c.json({ error: 'Not found' }, 404)

  const workspaceId: string = channelDoc.data().workspaceId
  const identity = await resolveIdentity(workspaceId, channelId, channelDoc.data(), visitorId, sessionToken)
  if (!identity) return c.json({ error: 'Authentication required' }, 401)
  const convRef = adminDb.doc(`workspaces/${workspaceId}/conversations/${conversationId}`)
  const convSnap = await convRef.get()
  // visitorId must match — conversation IDs are client-generated; this prevents
  // one visitor subscribing to another visitor's conversation.
  if (!convSnap.exists || convSnap.data()!.visitorId !== identity.visitorId) {
    return c.json({ error: 'Not found' }, 404)
  }

  let lastStatus: string = convSnap.data()!.status

  return streamSSE(c, async (stream) => {
    let closed = false

    let unsubConv: (() => void) | null = null
    let unsubMessages: (() => void) | null = null
    const cleanup = () => {
      if (closed) return
      closed = true
      unsubConv?.()
      unsubMessages?.()
    }

    unsubConv = convRef.onSnapshot(
      (snap) => {
        const status = snap.data()?.status
        if (status && status !== lastStatus) {
          lastStatus = status
          stream.writeSSE({ event: 'status', data: JSON.stringify({ status }) }).catch(() => {})
        }
      },
      (err) => {
        console.warn('[widget/events] conversation listener error:', err)
        cleanup() // end the stream so the client reconnects instead of hanging
      },
    )

    unsubMessages = convRef
      .collection('messages')
      .orderBy('createdAt', 'asc')
      .limitToLast(100)
      .onSnapshot(
        (snap) => {
          for (const change of snap.docChanges()) {
            if (change.type !== 'added') continue
            const data = change.doc.data()
            if (data.role === 'user') continue // the visitor typed it themselves
            stream
              .writeSSE({
                event: 'message',
                data: JSON.stringify({
                  id: change.doc.id,
                  role: data.role,
                  content: data.content,
                  createdAt: data.createdAt?.toDate?.().toISOString(),
                  visitorFeedback: data.metadata?.visitorFeedback,
                }),
              })
              .catch(() => {})
          }
        },
        (err) => {
          console.warn('[widget/events] messages listener error:', err)
          cleanup() // end the stream so the client reconnects instead of hanging
        },
      )

    stream.onAbort(cleanup)

    try {
      // An immediate frame makes every hop send the response headers now, so
      // the browser reports the feed as open instead of waiting for a message.
      await stream.writeSSE({ event: 'ping', data: '' })
      while (!closed) {
        await stream.sleep(HEARTBEAT_MS)
        if (closed) break
        await stream.writeSSE({ event: 'ping', data: '' })
      }
    } catch {
      // client went away mid-write
    } finally {
      cleanup()
    }
  })
})

export default widget
