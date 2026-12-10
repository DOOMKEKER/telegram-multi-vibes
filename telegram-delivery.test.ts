import { expect, test } from 'bun:test'
import { GrammyError, HttpError } from 'grammy'
import { asRateLimited, classifySendError, deliverInOrder } from './telegram-delivery'
import { RateLimited } from './topic-queue'

const network = () => new HttpError('Network request for sendMessage failed!', new Error('ECONNRESET'))
const api = (code: number, description: string, retry_after?: number) =>
  new GrammyError(`Call to 'sendMessage' failed! (${code}: ${description})`, {
    ok: false,
    error_code: code,
    description,
    ...(retry_after ? { parameters: { retry_after } } : {}),
  }, 'sendMessage', {})

test('network errors, 5xx and 429 are retried; other API errors are final', () => {
  expect(classifySendError(network())).toEqual({ retry: true })
  expect(classifySendError(api(502, 'Bad Gateway'))).toEqual({ retry: true })
  expect(classifySendError(api(429, 'Too Many Requests', 7))).toEqual({ retry: true, afterMs: 7_000 })
  expect(classifySendError(api(400, 'Bad Request: chat not found'))).toEqual({ retry: false })
  expect(classifySendError(new Error('boom'))).toEqual({ retry: false })
})

test('a part lost to the network is re-sent later, in order, without resending earlier parts', async () => {
  const sent: string[] = []
  const logs: string[] = []
  let outage = 2
  const part = (name: string) => async () => {
    if (name === 'b' && outage-- > 0) throw network()
    sent.push(name)
  }
  const result = await deliverInOrder([part('a'), part('b'), part('c')], {
    what: 'reply 1:7',
    log: m => logs.push(m),
    delaysMs: [10, 10, 10],
  })
  expect(result).toBe('retrying')
  expect(sent).toEqual(['a'])
  await Bun.sleep(80)
  expect(sent).toEqual(['a', 'b', 'c'])
  expect(logs.at(-1)).toBe('reply 1:7: delivered after retry')
})

test('a final API error is reported and not retried; retries give up after the last delay', async () => {
  const logs: string[] = []
  let calls = 0
  expect(await deliverInOrder([async () => { calls++; throw api(400, 'Bad Request: chat not found') }], {
    what: 'notice', log: m => logs.push(m), delaysMs: [10],
  })).toBe('failed')
  await Bun.sleep(30)
  expect(calls).toBe(1)
  expect(logs[0]).toContain('not retrying it')

  calls = 0
  expect(await deliverInOrder([async () => { calls++; throw network() }], {
    what: 'notice', log: m => logs.push(m), delaysMs: [5, 5],
  })).toBe('retrying')
  await Bun.sleep(60)
  expect(calls).toBe(3)
  expect(logs.at(-1)).toContain('gave up after 2 retries')
})

test('a final error skips only its own part, in the first pass and on retry', async () => {
  const sent: string[] = []
  expect(await deliverInOrder([
    async () => { sent.push('a') },
    async () => { throw api(400, 'Bad Request: message to be replied not found') },
    async () => { sent.push('c') },
  ], { what: 'x', log: () => {}, delaysMs: [5] })).toBe('failed')
  expect(sent).toEqual(['a', 'c'])

  sent.length = 0
  let n = 0
  const logs: string[] = []
  expect(await deliverInOrder([
    async () => { if (n++ === 0) throw network(); sent.push('a') },
    async () => { throw api(403, 'Forbidden: bot was blocked by the user') },
    async () => { sent.push('c') },
  ], { what: 'x', log: m => logs.push(m), delaysMs: [5, 5] })).toBe('retrying')
  await Bun.sleep(40)
  expect(sent).toEqual(['a', 'c'])
  expect(logs.at(-1)).toBe('x: delivered after retry, 1 part(s) skipped')
})

test('every part gets the full series of retries', async () => {
  // One retry allowed: a fails once, then b fails once — both still arrive.
  const sent: string[] = []
  const failOnce = new Set(['a', 'b'])
  const part = (name: string) => async () => {
    if (failOnce.delete(name)) throw network()
    sent.push(name)
  }
  await deliverInOrder([part('a'), part('b')], { what: 'x', log: () => {}, delaysMs: [5] })
  await Bun.sleep(40)
  expect(sent).toEqual(['a', 'b'])
})

test('429 waits at least retry_after before the next try', async () => {
  const times: number[] = []
  let first = true
  const start = Date.now()
  await deliverInOrder([async () => {
    times.push(Date.now() - start)
    if (first) { first = false; throw api(429, 'Too Many Requests', 0.15 as unknown as number) }
  }], { what: 'x', log: () => {}, delaysMs: [5] })
  await Bun.sleep(250)
  expect(times).toHaveLength(2)
  expect(times[1]).toBeGreaterThanOrEqual(140)
})

test('a Telegram 429 becomes RateLimited for the queue status; other errors pass through', () => {
  const limited = asRateLimited(api(429, 'Too Many Requests', 4))
  expect(limited).toBeInstanceOf(RateLimited)
  expect((limited as RateLimited).retryAfterMs).toBe(4_000)
  const bad = api(400, 'Bad Request: message to edit not found')
  expect(asRateLimited(bad)).toBe(bad)
})
