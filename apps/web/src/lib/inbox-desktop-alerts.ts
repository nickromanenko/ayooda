/**
 * Desktop notifications for the Inbox: decide, from successive snapshots of
 * the newest conversations, which ones just started waiting for a person or
 * just got a ticket. The browser side (permission, Notification, Firestore)
 * lives in InboxDesktopNotifier; this file is the logic it runs.
 */

/** Per-browser opt-in. Notifications are a property of the device, not the account. */
export const INBOX_ALERTS_STORAGE_KEY = 'ayooda:inbox-desktop-alerts'
/** Fired on `window` when the opt-in changes in this tab (`storage` covers other tabs). */
export const INBOX_ALERTS_CHANGED_EVENT = 'ayooda:inbox-desktop-alerts-changed'

export interface InboxAlertRow {
  id: string
  status?: string
  ticketNumber?: number | null
  lastMessage?: string
  /** `updatedAt` in milliseconds, or null while the server timestamp is pending. */
  updatedAtMs?: number | null
  emailReplyTo?: string
  smsFrom?: string
  slackUserId?: string
  telegramChatId?: string | number
  visitorId?: string
}

export interface InboxAlert {
  kind: 'handoff' | 'ticket'
  conversationId: string
  title: string
  body: string
}

export type InboxAlertState = Map<string, { waiting: boolean; ticketNumber: number | null }>

const BODY_LIMIT = 140

export function inboxAlertCustomer(row: InboxAlertRow): string {
  if (row.emailReplyTo?.trim()) return row.emailReplyTo.trim()
  if (row.smsFrom?.trim()) return row.smsFrom.trim()
  if (row.slackUserId?.trim()) return `Slack ${row.slackUserId.trim()}`
  if (row.telegramChatId) return `Telegram ${row.telegramChatId}`
  return row.visitorId ? `Visitor ${row.visitorId.slice(0, 8)}` : 'A customer'
}

function excerpt(text: string | undefined): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > BODY_LIMIT ? `${clean.slice(0, BODY_LIMIT - 1)}…` : clean
}

function ticketNumberOf(row: InboxAlertRow): number | null {
  return typeof row.ticketNumber === 'number' && row.ticketNumber > 0 ? row.ticketNumber : null
}

/**
 * Compare a snapshot with what was seen before.
 *
 * `previous` is null for the first snapshot, which only records state: what
 * is already waiting when the dashboard opens is not news. A conversation
 * never seen before counts only when it changed after `sinceMs` (the moment
 * the listener started), so an old conversation sliding into the query
 * window does not notify. The returned state keeps every conversation seen,
 * so one that leaves the window and returns is still compared, not re-announced.
 */
export function detectInboxAlerts(
  previous: InboxAlertState | null,
  rows: readonly InboxAlertRow[],
  sinceMs: number,
): { alerts: InboxAlert[]; state: InboxAlertState } {
  const state: InboxAlertState = new Map(previous ?? [])
  const alerts: InboxAlert[] = []

  for (const row of rows) {
    const waiting = row.status === 'waiting'
    const ticketNumber = ticketNumberOf(row)
    const before = previous?.get(row.id)
    state.set(row.id, { waiting, ticketNumber })
    if (!previous) continue

    const fresh = before !== undefined || (typeof row.updatedAtMs === 'number' && row.updatedAtMs >= sinceMs)
    if (!fresh) continue
    const customer = inboxAlertCustomer(row)

    // A hand-off is the urgent one: when both happen at once, announce it alone.
    if (waiting && !before?.waiting) {
      alerts.push({
        kind: 'handoff',
        conversationId: row.id,
        title: `${customer} is waiting for a person`,
        body: excerpt(row.lastMessage) || 'Open the Inbox to reply.',
      })
    } else if (ticketNumber !== null && (before?.ticketNumber ?? null) === null) {
      alerts.push({
        kind: 'ticket',
        conversationId: row.id,
        title: `New ticket #${ticketNumber}`,
        body: excerpt(row.lastMessage) ? `${customer}: ${excerpt(row.lastMessage)}` : customer,
      })
    }
  }

  return { alerts, state }
}

export type DesktopAlertAvailability = 'unsupported' | 'blocked' | 'off' | 'on'

/** What the opt-in switch should show, from the browser's permission and the stored choice. */
export function desktopAlertAvailability(
  permission: 'default' | 'denied' | 'granted' | null,
  optedIn: boolean,
): DesktopAlertAvailability {
  if (permission === null) return 'unsupported'
  if (permission === 'denied') return 'blocked'
  return permission === 'granted' && optedIn ? 'on' : 'off'
}
