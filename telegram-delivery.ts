import { GrammyError, HttpError } from 'grammy'
import { RateLimited } from './topic-queue'

/**
 * Delivery of messages the user must not lose: agent replies and error
 * notices. A send that failed because of the network, a Telegram 5xx or a 429
 * is retried in the background with growing delays (429 waits retry_after);
 * a 4xx such as "chat not found" or "message is too long" is final.
 */

export type SendFailure = { retry: boolean; afterMs?: number }

export function classifySendError(e: unknown): SendFailure {
  if (e instanceof HttpError) return { retry: true }
  if (e instanceof GrammyError) {
    if (e.error_code === 429) {
      const ra = e.parameters?.retry_after
      return { retry: true, ...(ra ? { afterMs: ra * 1000 } : {}) }
    }
    return { retry: e.error_code >= 500 }
  }
  return { retry: false }
}

/** A Telegram 429 as RateLimited (so a TopicTurnQueue status backs off for
 *  retry_after); any other error unchanged. */
export function asRateLimited(e: unknown): unknown {
  const ra = e instanceof GrammyError && e.error_code === 429 ? e.parameters?.retry_after : undefined
  return ra ? new RateLimited(ra * 1000) : e
}

export const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000]

export type DeliveryOptions = {
  /** Shown in logs: what is being delivered and where (no message text). */
  what: string
  log: (message: string) => void
  delaysMs?: number[]
}

/**
 * Send `parts` in order. The first pass is awaited; if a part fails with a
 * retryable error, it and the parts after it are retried in the background,
 * still in order, and this resolves to 'retrying' right away so the caller
 * (a topic's turn) is not held up by a network outage. A part that fails with
 * a final error is logged and skipped; the parts after it are still sent.
 */
export async function deliverInOrder(
  parts: (() => Promise<unknown>)[],
  opts: DeliveryOptions,
): Promise<'sent' | 'retrying' | 'failed'> {
  const delays = opts.delaysMs ?? DEFAULT_RETRY_DELAYS_MS
  let failed = false
  for (let i = 0; i < parts.length; i++) {
    try {
      await parts[i]()
    } catch (err) {
      const failure = classifySendError(err)
      if (failure.retry && delays.length) {
        opts.log(`${opts.what}: part ${i + 1}/${parts.length} failed, retrying in background: ${err}`)
        void retryRest(parts.slice(i), failure, delays, opts)
        return 'retrying'
      }
      opts.log(`${opts.what}: part ${i + 1}/${parts.length} failed, not retrying it: ${err}`)
      failed = true
    }
  }
  return failed ? 'failed' : 'sent'
}

async function retryRest(
  parts: (() => Promise<unknown>)[],
  first: SendFailure,
  delays: number[],
  opts: DeliveryOptions,
): Promise<void> {
  // `failure`: why parts[i] has not gone out yet; each part gets the full
  // series of delays.
  let failure: SendFailure | undefined = first
  let attempt = 0
  let skipped = 0
  for (let i = 0; i < parts.length;) {
    if (failure) {
      if (attempt >= delays.length) {
        opts.log(`${opts.what}: gave up after ${attempt} retries, ${parts.length - i} part(s) undelivered`)
        return
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(delays[attempt], failure!.afterMs ?? 0)))
      attempt++
    }
    try {
      await parts[i]()
      i++
      attempt = 0
      failure = undefined
    } catch (err) {
      const next = classifySendError(err)
      if (next.retry) {
        failure = next
        continue
      }
      opts.log(`${opts.what}: a part failed on retry, not retrying it: ${err}`)
      skipped++
      i++
      attempt = 0
      failure = undefined
    }
  }
  opts.log(`${opts.what}: delivered after retry${skipped ? `, ${skipped} part(s) skipped` : ''}`)
}
