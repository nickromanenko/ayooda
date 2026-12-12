import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { desktopAlertAvailability, detectInboxAlerts, inboxAlertCustomer, type InboxAlertRow } from './inbox-desktop-alerts'

const SINCE = 1_000_000

function row(overrides: Partial<InboxAlertRow> & { id: string }): InboxAlertRow {
  return { status: 'bot', visitorId: 'visitor-123456', lastMessage: 'Hello', updatedAtMs: SINCE + 1, ...overrides }
}

test('the first snapshot records state and announces nothing', () => {
  const { alerts, state } = detectInboxAlerts(null, [row({ id: 'a', status: 'waiting' }), row({ id: 'b', ticketNumber: 4 })], SINCE)
  assert.deepEqual(alerts, [])
  assert.deepEqual(state.get('a'), { waiting: true, ticketNumber: null })
  assert.deepEqual(state.get('b'), { waiting: false, ticketNumber: 4 })
})

test('a conversation that starts waiting is announced once', () => {
  const first = detectInboxAlerts(null, [row({ id: 'a' })], SINCE)
  const second = detectInboxAlerts(first.state, [row({ id: 'a', status: 'waiting', lastMessage: 'I need a person' })], SINCE)
  assert.deepEqual(second.alerts, [{
    kind: 'handoff', conversationId: 'a', title: 'Visitor visitor- is waiting for a person', body: 'I need a person',
  }])
  const third = detectInboxAlerts(second.state, [row({ id: 'a', status: 'waiting', lastMessage: 'Anyone there?' })], SINCE)
  assert.deepEqual(third.alerts, [])
})

test('a conversation taken by an operator and handed off again is announced again', () => {
  let { state } = detectInboxAlerts(null, [row({ id: 'a', status: 'waiting' })], SINCE)
  ;({ state } = detectInboxAlerts(state, [row({ id: 'a', status: 'human' })], SINCE))
  const again = detectInboxAlerts(state, [row({ id: 'a', status: 'waiting' })], SINCE)
  assert.equal(again.alerts.length, 1)
  assert.equal(again.alerts[0]?.kind, 'handoff')
})

test('a new ticket is announced with its number and the customer', () => {
  const first = detectInboxAlerts(null, [row({ id: 'a', emailReplyTo: 'ana@example.com' })], SINCE)
  const second = detectInboxAlerts(first.state, [row({ id: 'a', emailReplyTo: 'ana@example.com', ticketNumber: 12, lastMessage: 'My book is stuck' })], SINCE)
  assert.deepEqual(second.alerts, [{
    kind: 'ticket', conversationId: 'a', title: 'New ticket #12', body: 'ana@example.com: My book is stuck',
  }])
  assert.deepEqual(detectInboxAlerts(second.state, [row({ id: 'a', ticketNumber: 12 })], SINCE).alerts, [])
})

test('a hand-off and a ticket in the same change produce one hand-off alert', () => {
  const first = detectInboxAlerts(null, [row({ id: 'a' })], SINCE)
  const second = detectInboxAlerts(first.state, [row({ id: 'a', status: 'waiting', ticketNumber: 3 })], SINCE)
  assert.deepEqual(second.alerts.map((alert) => alert.kind), ['handoff'])
  assert.deepEqual(detectInboxAlerts(second.state, [row({ id: 'a', status: 'waiting', ticketNumber: 3 })], SINCE).alerts, [])
})

test('a new conversation counts only when it changed after the listener started', () => {
  const first = detectInboxAlerts(null, [], SINCE)
  const second = detectInboxAlerts(first.state, [
    row({ id: 'new', status: 'waiting' }),
    row({ id: 'old', status: 'waiting', updatedAtMs: SINCE - 1 }),
    row({ id: 'pending', status: 'waiting', updatedAtMs: null }),
  ], SINCE)
  assert.deepEqual(second.alerts.map((alert) => alert.conversationId), ['new'])
})

test('a conversation that left the query window is not announced again when it returns', () => {
  const first = detectInboxAlerts(null, [row({ id: 'a', status: 'waiting' })], SINCE)
  const away = detectInboxAlerts(first.state, [row({ id: 'b' })], SINCE)
  const back = detectInboxAlerts(away.state, [row({ id: 'a', status: 'waiting', lastMessage: 'Still here' }), row({ id: 'b' })], SINCE)
  assert.deepEqual(back.alerts, [])
})

test('long messages are shortened and whitespace collapsed', () => {
  const first = detectInboxAlerts(null, [row({ id: 'a' })], SINCE)
  const { alerts } = detectInboxAlerts(first.state, [row({ id: 'a', status: 'waiting', lastMessage: `line one\n\n${'x'.repeat(300)}` })], SINCE)
  assert.equal(alerts[0]?.body.length, 140)
  assert.ok(alerts[0]?.body.startsWith('line one x'))
  assert.ok(alerts[0]?.body.endsWith('…'))
})

test('the customer label prefers a contact over the visitor id', () => {
  assert.equal(inboxAlertCustomer({ id: 'a', emailReplyTo: ' ana@example.com ', visitorId: 'v' }), 'ana@example.com')
  assert.equal(inboxAlertCustomer({ id: 'a', smsFrom: '+15550100' }), '+15550100')
  assert.equal(inboxAlertCustomer({ id: 'a', telegramChatId: 42 }), 'Telegram 42')
  assert.equal(inboxAlertCustomer({ id: 'a' }), 'A customer')
})

test('availability reflects browser support, permission and the stored choice', () => {
  assert.equal(desktopAlertAvailability(null, true), 'unsupported')
  assert.equal(desktopAlertAvailability('denied', true), 'blocked')
  assert.equal(desktopAlertAvailability('default', true), 'off')
  assert.equal(desktopAlertAvailability('granted', false), 'off')
  assert.equal(desktopAlertAvailability('granted', true), 'on')
})

test('the dashboard mounts the notifier and Settings offers the controls', () => {
  const layout = readFileSync(new URL('../app/dashboard/layout.tsx', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../app/dashboard/settings/page.tsx', import.meta.url), 'utf8')
  const notifier = readFileSync(new URL('../components/dashboard/InboxDesktopNotifier.tsx', import.meta.url), 'utf8')
  assert.match(layout, /<InboxDesktopNotifier workspaceId=\{workspaceId\}/)
  assert.match(settings, /<InboxNotificationSettings/)
  assert.match(notifier, /dashboard\/inbox\?conversation=/)
})
