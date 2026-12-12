import { describe, expect, it } from 'bun:test'
import { applyLocalizedContent } from './localized-content'

const base = { welcomeMessage: 'Hi!', inputPlaceholder: 'Ask…', topicStarters: ['How does it work?', 'How much is it?'] }

describe('applyLocalizedContent', () => {
  it('keeps the default copy without translations', () => {
    expect(applyLocalizedContent(base, undefined)).toEqual(base)
    expect(applyLocalizedContent(base, {})).toEqual(base)
  })

  it('lays translated texts over the defaults and skips blank ones', () => {
    expect(applyLocalizedContent(base, { welcomeMessage: 'Cześć!', inputPlaceholder: '  ' }))
      .toEqual({ ...base, welcomeMessage: 'Cześć!' })
  })

  it('replaces the topic starters as a whole list', () => {
    expect(applyLocalizedContent(base, { topicStarters: ['Jak to działa?'] }).topicStarters).toEqual(['Jak to działa?'])
  })

  it('keeps the default starters when the translated list is empty or blank', () => {
    expect(applyLocalizedContent(base, { topicStarters: [] }).topicStarters).toEqual(base.topicStarters)
    expect(applyLocalizedContent(base, { topicStarters: ['', '  '] }).topicStarters).toEqual(base.topicStarters)
  })

  it('ignores a starters value that is not a list', () => {
    expect(applyLocalizedContent(base, { topicStarters: 'Jak to działa?' as unknown as string[] }).topicStarters).toEqual(base.topicStarters)
  })
})
