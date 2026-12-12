import type { WidgetLocalizedContent } from '@ayooda/shared'

/**
 * The widget's texts for one visitor language: the workspace's translations
 * for that language laid over the default copy. A blank translation keeps the
 * default. Translated topic starters replace the default list as a whole,
 * because the questions are a set, not positions to fill one by one.
 */
export function applyLocalizedContent<T extends { topicStarters?: string[] }>(
  config: T,
  overrides: WidgetLocalizedContent | undefined,
): T {
  if (!overrides || typeof overrides !== 'object') return config
  const { topicStarters, ...copy } = overrides
  const text = Object.fromEntries(Object.entries(copy).filter(([, value]) => typeof value === 'string' && value.trim()))
  const starters = Array.isArray(topicStarters)
    ? topicStarters.filter((starter) => typeof starter === 'string' && starter.trim())
    : []
  return { ...config, ...text, ...(starters.length ? { topicStarters: starters } : {}) }
}
