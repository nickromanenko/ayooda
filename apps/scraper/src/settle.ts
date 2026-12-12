/**
 * A page built in the browser (a client-rendered React app, for example) has
 * little or no text when its HTML arrives; the text appears once its scripts
 * have run. Reading it straight after navigation indexed nothing for such
 * sites. This waits until the visible text has stopped growing.
 */
export interface SettleOptions {
  /** Time between two readings. */
  intervalMs?: number
  /** Give up waiting after this long and use what is there. */
  timeoutMs?: number
  /** Text shorter than this is treated as "not rendered yet". */
  minLength?: number
  /** Consecutive equal readings that count as settled. */
  stableReads?: number
}

/**
 * Resolves with the last text length read, once `stableReads` consecutive
 * readings of at least `minLength` are equal or `timeoutMs` has passed.
 * A reading that fails (the page navigated, for instance) counts as zero.
 */
export async function waitForStableText(
  readLength: () => Promise<number>,
  { intervalMs = 400, timeoutMs = 6_000, minLength = 100, stableReads = 2 }: SettleOptions = {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<number> {
  let previous = -1
  let equal = 0
  let length = 0
  for (let waited = 0; ; waited += intervalMs) {
    length = await readLength().catch(() => 0)
    equal = length >= minLength && length === previous ? equal + 1 : 0
    if (equal >= stableReads || waited >= timeoutMs) return length
    previous = length
    await sleep(intervalMs)
  }
}
