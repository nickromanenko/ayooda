'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { BellRing, Loader2, Save, Send } from 'lucide-react'
import { toast } from '@heroui/react'
import { apiRequest } from '@/lib/api'
import { AppSelect } from '@/components/ui/AppSelect'
import { AppSwitch } from '@/components/ui/AppSwitch'
import {
  INBOX_ALERTS_CHANGED_EVENT,
  INBOX_ALERTS_STORAGE_KEY,
  desktopAlertAvailability,
} from '@/lib/inbox-desktop-alerts'
import styles from './InboxNotificationSettings.module.css'

type Transport = { id: string; label: string }

type TeamSettings = {
  enabled: boolean
  events: { handoff: boolean; ticket: boolean }
  email: { enabled: boolean; address: string; transportChannelId: string }
  slack: { enabled: boolean; destination: string; transportChannelId: string }
}

type LastDelivery = { at: string | null; kind: string | null; status: string | null; detail: string | null }

type TeamResponse = {
  settings: TeamSettings
  transports: { email: Transport[]; slack: Transport[] }
  lastDelivery: LastDelivery | null
}

/** `transportChannelId` of the deployment's own sender (PLATFORM_EMAIL_TRANSPORT in the API). */
const PLATFORM_SENDER = 'platform'

const DESKTOP_DESCRIPTIONS = {
  unsupported: 'This browser cannot show desktop notifications.',
  blocked: 'Notifications are blocked for this site. Allow them in the browser’s site settings, then switch this on.',
  off: 'Shows a notification on this device while the dashboard is open in a tab.',
  on: 'On for this browser. Keep a dashboard tab open to receive them.',
} as const

const DELIVERY_KINDS: Record<string, string> = { handoff: 'Hand-off notification', ticket: 'Ticket notification', test: 'Test notification' }
const DELIVERY_STATUSES: Record<string, string> = { delivered: 'delivered', partial: 'partly delivered', failed: 'failed' }

function browserPermission(): NotificationPermission | null {
  return typeof Notification === 'undefined' ? null : Notification.permission
}

function storedOptIn(): boolean {
  try {
    return window.localStorage.getItem(INBOX_ALERTS_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function deliveryLine(delivery: LastDelivery): string {
  const kind = DELIVERY_KINDS[delivery.kind ?? ''] ?? 'Notification'
  const status = DELIVERY_STATUSES[delivery.status ?? ''] ?? 'sent'
  const when = delivery.at ? ` on ${new Date(delivery.at).toLocaleString()}` : ''
  return `${kind} ${status}${when}${delivery.detail ? ` · ${delivery.detail}` : ''}`
}

/**
 * How a teammate hears about a customer who needs a person. Desktop
 * notifications are a per-browser choice open to everyone; email and Slack
 * are one workspace policy that only owners can read or change.
 */
export default function InboxNotificationSettings() {
  const [permission, setPermission] = useState<NotificationPermission | null>(null)
  const [optedIn, setOptedIn] = useState(false)

  const [team, setTeam] = useState<TeamResponse | null>(null)
  const [baseline, setBaseline] = useState('')
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    setPermission(browserPermission())
    setOptedIn(storedOptIn())
  }, [])

  const loadTeam = useCallback(async () => {
    setLoadError('')
    try {
      const response = await apiRequest('/notifications/inbox')
      // Members cannot read the workspace policy; they still get the desktop switch.
      if (response.status === 403) { setTeam(null); return }
      const body = await response.json().catch(() => ({})) as TeamResponse & { error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Could not load notification settings.')
      setTeam(body)
      setBaseline(JSON.stringify(body.settings))
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : 'Could not load notification settings.')
    }
  }, [])

  useEffect(() => { void loadTeam() }, [loadTeam])

  function storeOptIn(next: boolean) {
    try {
      window.localStorage.setItem(INBOX_ALERTS_STORAGE_KEY, next ? '1' : '0')
    } catch {
      // Private browsing can refuse storage; the choice then lasts for this page only.
    }
    setOptedIn(next)
    window.dispatchEvent(new Event(INBOX_ALERTS_CHANGED_EVENT))
  }

  async function toggleDesktop(next: boolean) {
    if (!next) { storeOptIn(false); return }
    if (typeof Notification === 'undefined') return
    const granted = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
    setPermission(granted)
    if (granted !== 'granted') return
    storeOptIn(true)
    try {
      new Notification('Desktop notifications are on', { body: 'You will see one when a customer is waiting for a person or a ticket is opened.', tag: 'ayooda-desktop-alerts' })
    } catch {
      // Browsers that only notify from a service worker stay silent here.
    }
  }

  function update(change: (settings: TeamSettings) => TeamSettings) {
    setError('')
    setTeam((current) => current ? { ...current, settings: change(current.settings) } : current)
  }

  async function save() {
    if (!team) return
    setSaving(true); setError('')
    try {
      const response = await apiRequest('/notifications/inbox', { method: 'PUT', body: JSON.stringify(team.settings) })
      const body = await response.json().catch(() => ({})) as { settings?: TeamSettings; error?: string }
      if (!response.ok || !body.settings) throw new Error(body.error ?? 'Could not save notification settings.')
      setTeam({ ...team, settings: body.settings })
      setBaseline(JSON.stringify(body.settings))
      toast.success(body.settings.enabled ? 'Inbox notifications are on' : 'Inbox notifications saved')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save notification settings.')
    } finally {
      setSaving(false)
    }
  }

  async function sendTest() {
    setTesting(true); setError('')
    try {
      const response = await apiRequest('/notifications/inbox/test', { method: 'POST' })
      const body = await response.json().catch(() => ({})) as { delivered?: number; failed?: number; detail?: string | null; error?: string }
      if (!response.ok) throw new Error(body.error ?? 'The test notification could not be delivered.')
      if (body.failed) setError(`One destination failed: ${body.detail ?? 'unknown error'}`)
      else toast.success('Test notification sent')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The test notification could not be delivered.')
    } finally {
      setTesting(false)
      await loadLastDelivery()
    }
  }

  /** Refresh only the delivery line, so unsaved edits in the form survive a test. */
  async function loadLastDelivery() {
    try {
      const response = await apiRequest('/notifications/inbox')
      if (!response.ok) return
      const body = await response.json() as TeamResponse
      setTeam((current) => current ? { ...current, lastDelivery: body.lastDelivery } : current)
    } catch {
      // The line is informational; the next page load shows it.
    }
  }

  const availability = desktopAlertAvailability(permission, optedIn)
  const settings = team?.settings
  const dirty = Boolean(team) && JSON.stringify(settings) !== baseline
  const saved = baseline ? JSON.parse(baseline) as TeamSettings : null
  const canTest = Boolean(saved && (saved.email.enabled || saved.slack.enabled)) && !dirty
  const hasTransport = Boolean(team && (team.transports.email.length || team.transports.slack.length))
  const off = !settings?.enabled

  return (
    <section className={styles.card} aria-labelledby="inbox-notifications-title">
      <div className={styles.header}>
        <span className={styles.icon}><BellRing size={18} strokeWidth={1.7} /></span>
        <div>
          <h2 id="inbox-notifications-title" className={styles.title}>Inbox notifications</h2>
          <p className={styles.description}>Hear about it when an agent hands a customer to a person or opens a ticket.</p>
        </div>
      </div>

      <div className={styles.block}>
        <p className={styles.blockLabel}>This browser</p>
        <AppSwitch
          label="Desktop notifications"
          description={DESKTOP_DESCRIPTIONS[availability]}
          checked={availability === 'on'}
          disabled={availability === 'unsupported' || availability === 'blocked'}
          onChange={(next) => void toggleDesktop(next)}
        />
      </div>

      {loadError && <p className={styles.failed} role="alert">{loadError} <button type="button" className={styles.textButton} onClick={() => void loadTeam()}>Retry</button></p>}

      {team && settings && <div className={styles.block}>
        <p className={styles.blockLabel}>Whole team</p>
        <AppSwitch
          label="Email and Slack"
          description={hasTransport ? 'Sent the moment it happens, with or without the dashboard open.' : 'Needs a way to send: connect an email or Slack channel on any agent first.'}
          checked={settings.enabled}
          disabled={!hasTransport}
          onChange={(enabled) => update((current) => ({ ...current, enabled }))}
        />
        {!hasTransport && <p className={styles.hint}><Link href="/dashboard/agents" className={styles.link}>Choose an agent</Link> and add an email or Slack channel under Deploy. Desktop notifications above work without one.</p>}

        {hasTransport && <div className={styles.form} aria-disabled={off}>
          <div className={styles.group}>
            <span className={styles.fieldLabel}>Notify when</span>
            <AppSwitch compact label="A customer is handed off to a person" checked={settings.events.handoff} disabled={off} onChange={(handoff) => update((current) => ({ ...current, events: { ...current.events, handoff } }))} />
            <AppSwitch compact label="An agent opens a ticket" checked={settings.events.ticket} disabled={off} onChange={(ticket) => update((current) => ({ ...current, events: { ...current.events, ticket } }))} />
          </div>

          <div className={styles.destination}>
            <AppSwitch checked={settings.email.enabled} disabled={off || team.transports.email.length === 0} onChange={(enabled) => update((current) => ({ ...current, email: { ...current.email, enabled } }))} label="Email" description={team.transports.email.length ? 'One address: a person or a shared mailbox.' : 'Connect an email channel to enable this.'} />
            {settings.email.enabled && <div className={styles.destinationFields}>
              <label className={styles.field}><span className={styles.fieldLabel}>Recipient</span><input className={styles.input} type="email" autoComplete="email" value={settings.email.address} disabled={off} onChange={(event) => update((current) => ({ ...current, email: { ...current.email, address: event.target.value } }))} /></label>
              <div className={styles.field}><span className={styles.fieldLabel}>Send with</span><AppSelect ariaLabel="Email sender" value={settings.email.transportChannelId} disabled={off} onChange={(value) => update((current) => ({ ...current, email: { ...current.email, transportChannelId: value } }))} options={team.transports.email.map((transport) => ({ value: transport.id, label: transport.label }))} /></div>
              {settings.email.transportChannelId === PLATFORM_SENDER && <p className={styles.fieldsHint}>Ayooda only emails the verified sign-in address of someone in this workspace. To notify any other address, send with your own email channel.</p>}
            </div>}
          </div>

          <div className={styles.destination}>
            <AppSwitch checked={settings.slack.enabled} disabled={off || team.transports.slack.length === 0} onChange={(enabled) => update((current) => ({ ...current, slack: { ...current.slack, enabled } }))} label="Slack" description={team.transports.slack.length ? 'Posts to one channel through a connected Slack app.' : 'Connect a Slack channel to enable this.'} />
            {settings.slack.enabled && <div className={styles.destinationFields}>
              <label className={styles.field}><span className={styles.fieldLabel}>Channel ID</span><input className={styles.input} value={settings.slack.destination} disabled={off} placeholder="C0123456789" onChange={(event) => update((current) => ({ ...current, slack: { ...current.slack, destination: event.target.value } }))} /></label>
              <div className={styles.field}><span className={styles.fieldLabel}>Send with</span><AppSelect ariaLabel="Slack app" value={settings.slack.transportChannelId} disabled={off} onChange={(value) => update((current) => ({ ...current, slack: { ...current.slack, transportChannelId: value } }))} options={team.transports.slack.map((transport) => ({ value: transport.id, label: transport.label }))} /></div>
            </div>}
          </div>
        </div>}

        {error && <p className={styles.failed} role="alert">{error}</p>}

        {hasTransport && <div className={styles.footer}>
          <p className={`${styles.hint} ${team.lastDelivery?.status === 'failed' ? styles.failed : ''}`}>
            {team.lastDelivery ? deliveryLine(team.lastDelivery) : 'Each event is sent once. A failed delivery is shown here, not retried.'}
          </p>
          <div className={styles.actions}>
            <button className={styles.button} type="button" disabled={!canTest || testing} title={canTest ? undefined : 'Save a destination first'} onClick={() => void sendTest()}>{testing ? <Loader2 size={14} className={styles.spin} /> : <Send size={14} />}{testing ? 'Sending…' : 'Send test'}</button>
            <button className={`${styles.button} ${styles.primary}`} type="button" disabled={!dirty || saving} onClick={() => void save()}>{saving ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </div>}
      </div>}
    </section>
  )
}
