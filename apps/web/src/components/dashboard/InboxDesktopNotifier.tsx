'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { collection, limit, onSnapshot, orderBy, query, type Timestamp } from 'firebase/firestore'
import { db } from '@/lib/firebase'
import { useAuth } from '@/components/providers/AuthProvider'
import {
  INBOX_ALERTS_CHANGED_EVENT,
  INBOX_ALERTS_STORAGE_KEY,
  desktopAlertAvailability,
  detectInboxAlerts,
  type InboxAlert,
  type InboxAlertRow,
  type InboxAlertState,
} from '@/lib/inbox-desktop-alerts'

/** The newest conversations are enough: anything that changes moves to the top. */
const WATCHED_CONVERSATIONS = 30

function optedIn(): boolean {
  try {
    return window.localStorage.getItem(INBOX_ALERTS_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function isActive(): boolean {
  const permission = typeof Notification === 'undefined' ? null : Notification.permission
  return desktopAlertAvailability(permission, optedIn()) === 'on'
}

/**
 * Shows a desktop notification when a conversation starts waiting for a
 * person or gets a ticket. Runs on every dashboard page, only in a browser
 * where the teammate switched it on in Settings, and renders nothing.
 */
export default function InboxDesktopNotifier({ workspaceId }: { workspaceId: string }) {
  const router = useRouter()
  const { user } = useAuth()
  const [active, setActive] = useState(false)

  useEffect(() => {
    const sync = () => setActive(isActive())
    sync()
    window.addEventListener(INBOX_ALERTS_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(INBOX_ALERTS_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const uid = user?.uid
  useEffect(() => {
    if (!active || !uid || !workspaceId) return

    function show(alert: InboxAlert) {
      // Someone already looking at the Inbox sees the conversation move to the top.
      if (document.visibilityState === 'visible' && document.hasFocus() && window.location.pathname.startsWith('/dashboard/inbox')) return
      try {
        const notification = new Notification(alert.title, { body: alert.body, tag: `ayooda-${alert.kind}-${alert.conversationId}` })
        notification.onclick = () => {
          window.focus()
          router.push(`/dashboard/inbox?conversation=${encodeURIComponent(alert.conversationId)}`)
          notification.close()
        }
      } catch {
        // Some browsers allow notifications only from a service worker; nothing to show there.
      }
    }

    const since = Date.now()
    let state: InboxAlertState | null = null
    const watched = query(
      collection(db, `workspaces/${workspaceId}/conversations`),
      orderBy('updatedAt', 'desc'),
      limit(WATCHED_CONVERSATIONS),
    )
    return onSnapshot(watched, (snapshot) => {
      const rows = snapshot.docs.map((item) => {
        const data = item.data() as Omit<InboxAlertRow, 'id' | 'updatedAtMs'> & { updatedAt?: Timestamp | null }
        return { ...data, id: item.id, updatedAtMs: data.updatedAt?.toMillis?.() ?? null }
      })
      const result = detectInboxAlerts(state, rows, since)
      state = result.state
      result.alerts.forEach(show)
    }, () => {
      // A dropped listener only means no notification; the Inbox reports its own connection errors.
    })
  }, [active, uid, workspaceId, router])

  return null
}
