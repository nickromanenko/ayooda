import { describe, expect, test } from 'bun:test'
import { forgetNewConversation, isNewConversation, rememberNewConversation } from './new-conversation'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

const blocked = {
  getItem: () => { throw new Error('blocked') },
  setItem: () => { throw new Error('blocked') },
  removeItem: () => { throw new Error('blocked') },
}

describe('new conversation marker', () => {
  test('an id is new until its first message is sent', () => {
    const storage = memoryStorage()
    expect(isNewConversation('a1', storage, 'conv')).toBe(false)
    rememberNewConversation('a1', storage, 'conv')
    expect(isNewConversation('a1', storage, 'conv')).toBe(true)
    forgetNewConversation('a1', storage, 'conv')
    expect(isNewConversation('a1', storage, 'conv')).toBe(false)
    expect(storage.values.size).toBe(0)
  })

  test('the stored marker survives a reload, when memory is empty', () => {
    const storage = memoryStorage()
    storage.setItem('conv_new', 'b1')
    expect(isNewConversation('b1', storage, 'conv')).toBe(true)
    expect(isNewConversation('other', storage, 'conv')).toBe(false)
  })

  test('a stored id without a marker is treated as an existing conversation', () => {
    expect(isNewConversation('c1', memoryStorage(), 'conv')).toBe(false)
  })

  test('sending in an older conversation leaves a newer marker alone', () => {
    const storage = memoryStorage()
    rememberNewConversation('d2', storage, 'conv')
    forgetNewConversation('d1', storage, 'conv')
    expect(isNewConversation('d2', storage, 'conv')).toBe(true)
  })

  test('works in memory without storage and when storage throws', () => {
    rememberNewConversation('e1')
    expect(isNewConversation('e1')).toBe(true)
    forgetNewConversation('e1')
    expect(isNewConversation('e1')).toBe(false)

    rememberNewConversation('e2', blocked, 'conv')
    expect(isNewConversation('e2', blocked, 'conv')).toBe(true)
    forgetNewConversation('e2', blocked, 'conv')
    expect(isNewConversation('e2', blocked, 'conv')).toBe(false)
  })
})
