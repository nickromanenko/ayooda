# Inbox notifications

When an agent hands a customer to a person, the conversation waits in the Inbox. Inbox notifications tell the team about it outside the Inbox, so a waiting customer does not depend on someone looking at the dashboard. The same notifications cover a ticket an agent opens.

Everything is set on **Settings → Inbox notifications**.

## Two kinds

| | Desktop notifications | Email and Slack |
|---|---|---|
| Who sets it | Each teammate, per browser | Workspace owner, once for the workspace |
| Needs | A dashboard tab open in that browser | A connected email or Slack channel (or the platform sender, see below) |
| Sent by | The browser, from a live Firestore listener | The API, when the event happens |
| Stored in | `localStorage` (`ayooda:inbox-desktop-alerts`) | `workspaces/{workspaceId}/inboxNotificationSettings/default` |

Both notify about two events:

- **Hand-off** — a conversation's status becomes `waiting` (a workflow rule or the agent's escalation handed it off).
- **Ticket** — an agent created a ticket in a conversation. A ticket a teammate creates by hand does not notify. When the agent's ticketing is set to hand the conversation off after a ticket, that ticket also counts as a hand-off: it is sent if either event is on, once.

Sandbox and test conversations never notify.

## Desktop notifications

`InboxDesktopNotifier` is mounted in the dashboard layout, so it works on every dashboard page. When the teammate has switched it on and the browser's notification permission is granted, it listens to the 30 most recently updated conversations of the workspace and compares each snapshot with the previous one (`apps/web/src/lib/inbox-desktop-alerts.ts`):

- The first snapshot only records state. Conversations already waiting when the dashboard opens are not announced; the Inbox and the "Needs attention" panel show those.
- A conversation is announced when it starts waiting, and again if it is taken over and handed off a second time. A ticket is announced once. A hand-off and a ticket in the same change produce one hand-off notification.
- Nothing is shown while the teammate is looking at the Inbox in a focused tab.

Clicking a notification opens the conversation in the Inbox. Closing every dashboard tab stops them: there is no service worker and no push subscription.

## Email and Slack

An owner switches the policy on, picks the events, and enables one or both destinations:

- **Email** — one recipient address (a person or a shared mailbox), sent through a connected email channel's Resend key and From address.
- **Slack** — a channel or conversation ID (`C…`, `G…` or `D…`), posted through a connected Slack app that is already a member of it.

`notifyInbox` (`apps/api/src/lib/inbox-notifications.ts`) is called after the hand-off or ticket is stored, from `lib/chat/agent-turn.ts` and `lib/ticketing/service.ts`. The message names the customer, the agent, the channel, the reason or ticket, quotes the customer's last message or the ticket description, and links to the conversation (`WEB_PUBLIC_URL`).

A notification is best effort:

- It never fails the customer's turn, and delays it by at most 2.5 seconds; a slow provider finishes in the background.
- Each event is sent once. A failed delivery is not retried. The last delivery (kind, status, error) is stored on the settings document and shown on the Settings card.
- **Send test** sends a sample through the saved destinations, whatever the event switches say.

### Platform sender

A workspace with no email channel and no Slack app cannot send anything of its own. A deployment can configure one sender for all workspaces with API environment variables:

```
NOTIFICATION_EMAIL_API_KEY    # a Resend API key, or a Postmark Server API token
NOTIFICATION_EMAIL_FROM       # e.g. "Ayooda <notifications@your-domain>", a sender or domain confirmed with that provider
NOTIFICATION_EMAIL_PROVIDER   # optional: "resend" (default) or "postmark"
```

With the key and the From address set, "Ayooda" appears under **Send with** for every workspace. With either missing, or with a provider name the API does not know, the option is not offered and a policy that points at it records a failed delivery. A workspace's own email channel always sends through Resend; the provider setting is only for this sender (`lib/email/postmark.ts`).

This sender mails from the deployment's domain, and anyone can sign up and own a workspace, so it is fenced in:

- It writes only to the **verified sign-in address of someone in the workspace** (`platformRecipientAllowed`): the address must belong to a Firebase Auth user with `emailVerified` whose `users/{uid}.workspaceId` is this workspace. This is checked when the policy is saved and again on every send. Google sign-in addresses are verified; a password account's address is not, because Ayooda has no email-verification step, so such an owner sends with their own email channel or Slack.
- Each workspace may send 30 platform emails an hour (per API instance). A workspace's own email channel and Slack app have no such limits: they send from the workspace's own account.

## Safety of the content

The message quotes what a customer typed. For email it is HTML-escaped. For Slack, `&`, `<` and `>` are escaped (`escapeSlackText`), so a customer cannot plant a link or an `@channel` mention in the team's channel. **Send test** is limited to 5 per workspace in 10 minutes.

## API

All three routes require an owner.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/notifications/inbox` | The policy (with defaults filled in), the usable senders and the last delivery |
| PUT | `/notifications/inbox` | Replace the policy; `400` when a destination is invalid or its sender is unavailable |
| POST | `/notifications/inbox/test` | Send a sample to the saved destinations; `502` when nothing was delivered, `429` after 5 tests in 10 minutes |

The settings document is written only by the API. `firestore.rules` denies clients any access to it.
