import { describe, expect, it } from 'bun:test'
import { widgetStreamUrl } from './widget-stream'

describe('widgetStreamUrl', () => {
  it('is absent unless configured', () => {
    expect(widgetStreamUrl('')).toBeUndefined()
    expect(widgetStreamUrl(undefined)).toBeUndefined()
  })
  it('returns the configured https base without a trailing slash', () => {
    expect(widgetStreamUrl('https://ayooda-api-123.us-central1.run.app/')).toBe('https://ayooda-api-123.us-central1.run.app')
    expect(widgetStreamUrl(' https://stream.example.com ')).toBe('https://stream.example.com')
  })
  it('allows plain http only on a local host', () => {
    expect(widgetStreamUrl('http://localhost:3001')).toBe('http://localhost:3001')
    expect(widgetStreamUrl('http://stream.example.com')).toBeUndefined()
  })
  it('ignores a value that is not a URL', () => {
    expect(widgetStreamUrl('stream.example.com')).toBeUndefined()
  })
})
