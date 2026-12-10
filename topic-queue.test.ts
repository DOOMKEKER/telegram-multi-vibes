import { expect, test } from 'bun:test'
import {
  RateLimited,
  TopicTurnQueue,
  formatQueueStatus,
  interruptCallbackData,
  parseInterruptCallback,
  type TopicQueueHooks,
} from './topic-queue'

type Job = { ids: string[] }

/** Fake hooks: every turn runs until the test finishes it or it is aborted
 *  (the runner returns "⏹ Остановлено." then); Telegram calls are recorded. */
function harness() {
  const h = {
    runs: [] as { job: Job; signal: AbortSignal; afterInterrupt: boolean; finish: () => void }[],
    sends: [] as { text: string; token: string; id: number }[],
    edits: [] as { id: number; text: string; token?: string }[],
    deletes: [] as number[],
    saved: [] as { ids: string[]; statusId?: number }[],
    dropped: [] as string[][],
    editFailures: [] as Error[],
    sendGate: undefined as Promise<void> | undefined,
    hooks: undefined as unknown as TopicQueueHooks<Job>,
  }
  let nextId = 100
  h.hooks = {
    run: (job, signal, info) => new Promise<void>(resolve => {
      h.runs.push({ job, signal, afterInterrupt: info.afterInterrupt, finish: resolve })
      signal.addEventListener('abort', () => resolve())
    }),
    enqueue: (waiting, arrived) => ({ ids: [...(waiting?.ids ?? []), ...arrived.ids] }),
    count: job => job.ids.length,
    saveWaiting: (job, statusId) => { h.saved.push({ ids: job.ids, statusId }) },
    dropWaiting: job => { h.dropped.push(job.ids) },
    sendStatus: async (_job, text, token) => {
      if (h.sendGate) await h.sendGate
      const id = nextId++
      h.sends.push({ text, token, id })
      return id
    },
    editStatus: async (_job, id, text, token) => {
      const failure = h.editFailures.shift()
      if (failure) throw failure
      h.edits.push({ id, text, token })
    },
    deleteStatus: async (_job, id) => { h.deletes.push(id) },
    log: () => {},
  }
  return h
}

test('messages that arrive during a turn wait and run as ONE follow-up turn', async () => {
  const h = harness()
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 20 })

  expect(q.submit('chat:1', { ids: ['a'] })).toBe('started')
  expect(q.submit('chat:1', { ids: ['b'] })).toBe('queued')
  expect(q.submit('chat:1', { ids: ['c'] })).toBe('queued')
  expect(q.submit('chat:1', { ids: ['d'] })).toBe('queued')
  // Another topic is not held up by this one.
  expect(q.submit('chat:2', { ids: ['x'] })).toBe('started')
  await Bun.sleep(80)

  expect(h.runs.map(r => r.job.ids)).toEqual([['a'], ['x']])
  // One status message for the whole waiting batch, brought up to date by edits.
  expect(h.sends).toHaveLength(1)
  expect(h.sends[0].text).toContain('⏳ В очереди')
  expect(h.edits.at(-1)?.text).toContain('Отвечу на новые сообщения (3)')
  expect(h.saved.at(-1)).toEqual({ ids: ['b', 'c', 'd'], statusId: h.sends[0].id })

  h.runs[0].finish()
  await Bun.sleep(20)
  expect(h.runs.map(r => r.job.ids)).toEqual([['a'], ['x'], ['b', 'c', 'd']])
  // The status leaves with the batch: deleted, never left hanging.
  expect(h.deletes).toEqual([h.sends[0].id])

  h.runs[2].finish()
  h.runs[1].finish()
  await Bun.sleep(20)
  expect(h.runs).toHaveLength(3)
  expect(q.isBusy('chat:1')).toBe(false)
  expect(q.isBusy('chat:2')).toBe(false)
  expect(q.submit('chat:1', { ids: ['e'] })).toBe('started')
})

test('"Прервать и ответить" aborts only the running turn and starts the waiting batch', async () => {
  const h = harness()
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 10 })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  q.submit('chat:1', { ids: ['c'] })
  await Bun.sleep(30)
  const token = h.sends[0].token

  expect(q.interrupt('000000000000')).toBe(false)
  expect(q.interrupt(token)).toBe(true)
  expect(h.runs[0].signal.aborted).toBe(true)
  await Bun.sleep(30)

  expect(h.runs.map(r => r.job.ids)).toEqual([['a'], ['b', 'c']])
  expect(h.runs[1].signal.aborted).toBe(false)
  expect(h.runs.map(r => r.afterInterrupt)).toEqual([false, true])
  // The button's callback_data round-trips and fits Telegram's 64-byte limit.
  const data = interruptCallbackData(token)
  expect(parseInterruptCallback(data)).toBe(token)
  expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64)
  expect(parseInterruptCallback('stop:1:2')).toBeUndefined()
  expect(h.dropped).toEqual([])
  expect(h.deletes).toEqual([h.sends[0].id])
  // The batch already started: a second press changes nothing.
  expect(q.interrupt(token)).toBe(false)
  expect(h.runs[1].signal.aborted).toBe(false)
})

test('⏹ Стоп aborts the running turn and cancels the waiting batch', async () => {
  const h = harness()
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 10 })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  q.submit('chat:1', { ids: ['c'] })
  await Bun.sleep(30)

  const result = q.stop('chat:1', n => `отменены (${n})`)
  expect(result).toEqual({ stoppedTurn: true, cancelledMessages: 2 })
  expect(h.runs[0].signal.aborted).toBe(true)
  await Bun.sleep(30)

  expect(h.runs).toHaveLength(1)
  expect(h.dropped).toEqual([['b', 'c']])
  // Final text, and no interrupt button any more.
  expect(h.edits.at(-1)).toEqual({ id: h.sends[0].id, text: 'отменены (2)', token: undefined })
  expect(h.deletes).toEqual([])
  expect(q.interrupt(h.sends[0].token)).toBe(false)
  expect(q.isBusy('chat:1')).toBe(false)
  // A message sent after the stop is answered normally.
  expect(q.submit('chat:1', { ids: ['d'] })).toBe('started')
  expect(q.stop('chat:none', () => '')).toEqual({ stoppedTurn: false, cancelledMessages: 0 })
})

test('status edits are throttled, back off on 429 and track the running time', async () => {
  const h = harness()
  // Real time plus a skew, so "3 minutes later" needs no 3-minute wait.
  const t0 = Date.now()
  let skew = 0
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 40, tickMs: 25, now: () => Date.now() - t0 + skew })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  await Bun.sleep(5)
  expect(h.sends[0].text).toContain('меньше минуты')
  expect(h.sends[0].text).toContain('(1)')

  // A burst right after the send becomes one edit once the throttle allows it.
  q.submit('chat:1', { ids: ['c'] })
  q.submit('chat:1', { ids: ['d'] })
  expect(h.edits).toHaveLength(0)
  await Bun.sleep(70)
  expect(h.edits).toHaveLength(1)
  expect(h.edits[0].text).toContain('(3)')
  expect(h.edits[0].token).toBe(h.sends[0].token)

  // 429: retried after retry_after with the latest text.
  h.editFailures.push(new RateLimited(30))
  skew += 3 * 60_000
  await Bun.sleep(150)
  expect(h.editFailures).toHaveLength(0) // the 429 really happened
  expect(h.edits.at(-1)?.text).toContain('прошлая задача (3 мин)')
  expect(h.edits.at(-1)?.text).toContain('(3)')
  q.stop('chat:1', () => 'stop')
})

test('a 429 holds back an edit that was already scheduled when it arrived', async () => {
  const h = harness()
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 30 })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  await Bun.sleep(5)
  // Edit #1 goes out slowly and comes back 429; meanwhile a new message arms
  // the throttle timer for the next edit.
  let failEdit!: () => void
  const original = h.hooks.editStatus
  h.hooks.editStatus = (job, id, text, token) => {
    h.hooks.editStatus = original
    return new Promise<void>((_, reject) => { failEdit = () => reject(new RateLimited(300)) })
  }
  q.submit('chat:1', { ids: ['c'] })
  await Bun.sleep(40) // edit #1 is in flight
  q.submit('chat:1', { ids: ['d'] })
  failEdit()
  const failedAt = Date.now()
  await Bun.sleep(150)
  expect(h.edits).toHaveLength(0) // nothing during retry_after
  await Bun.sleep(250)
  expect(h.edits).toHaveLength(1)
  expect(h.edits[0].text).toContain('(3)')
  expect(Date.now() - failedAt).toBeGreaterThanOrEqual(300)
  q.stop('chat:1', () => 'stop')
})

test('an edit already waiting behind one that gets a 429 does not go out during retry_after', async () => {
  const h = harness()
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 30 })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  await Bun.sleep(5)
  let failEdit!: () => void
  const original = h.hooks.editStatus
  h.hooks.editStatus = () => {
    h.hooks.editStatus = original
    return new Promise<void>((_, reject) => { failEdit = () => reject(new RateLimited(300)) })
  }
  q.submit('chat:1', { ids: ['c'] })
  await Bun.sleep(40) // edit #1 is in flight
  q.submit('chat:1', { ids: ['d'] })
  await Bun.sleep(45) // the throttle timer fired: edit #2 waits behind #1
  failEdit()
  const failedAt = Date.now()
  await Bun.sleep(150)
  expect(h.edits).toHaveLength(0)
  await Bun.sleep(250)
  expect(h.edits).toHaveLength(1)
  expect(h.edits[0].text).toContain('(3)')
  expect(Date.now() - failedAt).toBeGreaterThanOrEqual(300)
  q.stop('chat:1', () => 'stop')
})

test('a status still being sent when the batch starts is removed, not left hanging', async () => {
  const h = harness()
  let release!: () => void
  h.sendGate = new Promise(resolve => { release = resolve })
  const q = new TopicTurnQueue(h.hooks, { editEveryMs: 10 })
  q.submit('chat:1', { ids: ['a'] })
  q.submit('chat:1', { ids: ['b'] })
  h.runs[0].finish()
  await Bun.sleep(10)
  expect(h.runs.map(r => r.job.ids)).toEqual([['a'], ['b']])

  release()
  await Bun.sleep(10)
  expect(h.sends).toHaveLength(1)
  expect(h.deletes).toEqual([h.sends[0].id])
  // A started batch is never written back to the journal as waiting.
  expect(h.saved.filter(s => s.statusId != null)).toEqual([])
})

test('queue status wording', () => {
  expect(formatQueueStatus({ waiting: 2, runningMs: 7 * 60_000 + 5_000, interrupting: false })).toBe(
    '⏳ В очереди: сейчас идёт прошлая задача (7 мин). Отвечу на новые сообщения (2) одним ответом после неё.',
  )
  expect(formatQueueStatus({ waiting: 1, runningMs: 10_000, interrupting: false })).toContain('(меньше минуты)')
  expect(formatQueueStatus({ waiting: 3, runningMs: 0, interrupting: true })).toBe(
    '⏭ Прерываю прошлую задачу — сейчас отвечу на новые сообщения (3).',
  )
})
