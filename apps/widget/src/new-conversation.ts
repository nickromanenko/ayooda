/**
 * Conversation ids are generated in the browser, and the server first hears of
 * one when the visitor sends a message. Until then it has no history and no
 * feed for it, so asking would only produce two 404s in the host page's
 * console for every new visitor. This remembers which id is still unsent.
 *
 * The marker lives next to the stored conversation id (so it survives a
 * reload) and in memory (for widgets that keep nothing in storage).
 */
type MarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const unsent = new Set<string>()
const markerKey = (conversationKey: string) => `${conversationKey}_new`

export function rememberNewConversation(id: string, storage?: MarkerStorage | null, conversationKey?: string): void {
  unsent.add(id)
  if (!storage || !conversationKey) return
  try {
    storage.setItem(markerKey(conversationKey), id)
  } catch {
    // Storage can be full or blocked; the in-memory mark still covers this page.
  }
}

export function isNewConversation(id: string, storage?: MarkerStorage | null, conversationKey?: string): boolean {
  if (unsent.has(id)) return true
  if (!storage || !conversationKey) return false
  try {
    return storage.getItem(markerKey(conversationKey)) === id
  } catch {
    return false
  }
}

/** Call when the first message is sent: from then on the server knows the conversation. */
export function forgetNewConversation(id: string, storage?: MarkerStorage | null, conversationKey?: string): void {
  unsent.delete(id)
  if (!storage || !conversationKey) return
  try {
    if (storage.getItem(markerKey(conversationKey)) === id) storage.removeItem(markerKey(conversationKey))
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}
