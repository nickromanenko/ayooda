import { describe, expect, it } from 'bun:test'
import { resolveWidgetLocale, widgetStrings } from './strings'

describe('widget strings', () => {
  it('uses the configured locale', () => expect(widgetStrings('es').send).toBe('Enviar'))
  it('detects supported browser locales', () => expect(resolveWidgetLocale('auto', 'fr-CA')).toBe('fr'))
  it('detects Polish and Ukrainian browsers', () => {
    expect(resolveWidgetLocale('auto', 'pl-PL')).toBe('pl')
    expect(widgetStrings('auto', 'uk-UA').send).toBe('Надіслати')
  })
  it('has every string in every locale', () => {
    const keys = Object.keys(widgetStrings('en')).sort()
    for (const locale of ['es', 'fr', 'de', 'pt', 'pl', 'uk', 'ar'] as const) {
      const strings = widgetStrings(locale)
      expect(Object.keys(strings).sort()).toEqual(keys)
      expect(Object.values(strings).every((value) => value.trim().length > 0)).toBe(true)
    }
  })
  it('falls back to English', () => expect(resolveWidgetLocale('auto', 'ja-JP')).toBe('en'))
})
