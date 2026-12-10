import { randomBytes } from 'crypto'

/**
 * One interactive agent turn at a time per Telegram topic.
 *
 * Whatever arrives while a topic's turn runs waits here as ONE batch with ONE
 * status message ("⏳ В очереди…") instead of a "💭 Думаю…" per message, and
 * runs as a single follow-up turn when the current one ends — N messages during
 * a turn cost one more agent run, not N.
 *
 * The status message offers "⏭ Прервать и ответить": it aborts only the running
 * turn, so the waiting batch starts right away. ⏹ Стоп, /clear and /cd call
 * stop(): the running turn is aborted and the waiting batch is cancelled.
 *
 * Telegram I/O and the recovery journal stay in the daemon (hooks), so this
 * module is testable without a bot.
 */

/** Thrown by a status hook when Telegram answered 429 Too Many Requests. */
export class RateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Telegram rate limit, retry after ${retryAfterMs}ms`)
  }
}

export const INTERRUPT_BUTTON = '⏭ Прервать и ответить'

/** callback_data of the interrupt button (Telegram allows 1–64 bytes). */
export function interruptCallbackData(token: string): string {
  return `qint:${token}`
}

/** The interrupt token in a button's callback_data, if it is one. */
export function parseInterruptCallback(data: string): string | undefined {
  return /^qint:([a-f0-9]{12})$/.exec(data)?.[1]
}

export type QueueStatusView = {
  /** User messages waiting. */
  waiting: number
  /** How long the current turn has been running. */
  runningMs: number
  interrupting: boolean
}

export function formatQueueStatus(v: QueueStatusView): string {
  if (v.interrupting) {
    return `⏭ Прерываю прошлую задачу — сейчас отвечу на новые сообщения (${v.waiting}).`
  }
  const minutes = Math.floor(v.runningMs / 60_000)
  const elapsed = minutes < 1 ? 'меньше минуты' : `${minutes} мин`
  return `⏳ В очереди: сейчас идёт прошлая задача (${elapsed}). ` +
    `Отвечу на новые сообщения (${v.waiting}) одним ответом после неё.`
}

export type TopicQueueHooks<T> = {
  /** Run one agent turn to the end. `signal` aborts this turn only;
   *  `afterInterrupt`: the previous turn was cut short by the interrupt button. */
  run(job: T, signal: AbortSignal, info: { afterInterrupt: boolean }): Promise<void>
  /** Fold a job that arrived while the topic was busy into the waiting one;
   *  `waiting` is undefined for the first such job. */
  enqueue(waiting: T | undefined, arrived: T): T
  /** User messages in a waiting job, shown in its status. */
  count(job: T): number
  /** Persist the waiting job (it grew or its status message got an id). */
  saveWaiting(job: T, statusMessageId: number | undefined): void
  /** Forget a waiting job that was cancelled. */
  dropWaiting(job: T): void
  /** Post the status with the interrupt button; resolves to its message id. */
  sendStatus(job: T, text: string, interruptToken: string): Promise<number>
  /** Without a token the status no longer offers the interrupt button. */
  editStatus(job: T, messageId: number, text: string, interruptToken?: string): Promise<void>
  /** The waiting batch started: remove its status so nothing stays hanging. */
  deleteStatus(job: T, messageId: number): Promise<void>
  log(message: string): void
}

export type TopicQueueOptions = {
  /** Minimum gap between two edits of one status message. */
  editEveryMs?: number
  /** Refresh of the "N мин" counter while a batch waits. */
  tickMs?: number
  now?: () => number
}

type Active<T> = { job: T; since: number; abort: AbortController }

type Waiting<T> = {
  job: T
  token: string
  interrupting: boolean
  messageId?: number
  sendStarted: boolean
  /** Text last sent to Telegram for this status. */
  shown?: string
  /** No edit before this time (throttle, 429 retry_after). */
  notBefore: number
  timer?: ReturnType<typeof setTimeout>
  ticker?: ReturnType<typeof setInterval>
  /** Status API calls run one after another, so a late edit can never land
   *  after the delete or the final "cancelled" text. */
  ops: Promise<void>
  closed: boolean
}

type Topic<T> = { active?: Active<T>; waiting?: Waiting<T> }

export class TopicTurnQueue<T> {
  private readonly topics = new Map<string, Topic<T>>()
  /** Interrupt button token -> topic key. */
  private readonly tokens = new Map<string, string>()
  private readonly editEveryMs: number
  private readonly tickMs: number
  private readonly now: () => number

  constructor(private readonly hooks: TopicQueueHooks<T>, opts: TopicQueueOptions = {}) {
    this.editEveryMs = opts.editEveryMs ?? 3_000
    this.tickMs = opts.tickMs ?? 60_000
    this.now = opts.now ?? Date.now
  }

  /** Start the job now if the topic is idle, otherwise add it to the topic's
   *  waiting batch. */
  submit(key: string, job: T): 'started' | 'queued' {
    let topic = this.topics.get(key)
    if (!topic) {
      topic = {}
      this.topics.set(key, topic)
    }
    if (!topic.active) {
      this.start(key, topic, job, false)
      return 'started'
    }
    let w = topic.waiting
    if (w) {
      w.job = this.hooks.enqueue(w.job, job)
    } else {
      const created: Waiting<T> = {
        job: this.hooks.enqueue(undefined, job),
        token: randomBytes(6).toString('hex'),
        interrupting: false,
        sendStarted: false,
        notBefore: 0,
        ops: Promise.resolve(),
        closed: false,
      }
      created.ticker = setInterval(() => this.render(key, created), this.tickMs)
      created.ticker.unref?.()
      topic.waiting = w = created
      this.tokens.set(created.token, key)
    }
    this.hooks.saveWaiting(w.job, w.messageId)
    this.render(key, w)
    return 'queued'
  }

  isBusy(key: string): boolean {
    return !!this.topics.get(key)?.active
  }

  /** "⏭ Прервать и ответить": abort only the running turn; the waiting batch
   *  starts as soon as that turn ends. False when the batch already started
   *  or was cancelled. */
  interrupt(token: string): boolean {
    const key = this.tokens.get(token)
    const topic = key != null ? this.topics.get(key) : undefined
    const w = topic?.waiting
    if (key == null || !topic?.active || !w || w.token !== token) return false
    if (!w.interrupting) {
      w.interrupting = true
      this.hooks.log(`topic ${key}: interrupt — ${this.hooks.count(w.job)} waiting message(s) go next`)
      topic.active.abort.abort()
      this.render(key, w)
    }
    return true
  }

  /** ⏹ Стоп, /clear, /cd: abort the running turn and cancel the waiting batch;
   *  its status message is replaced by `cancelledText(count)`. */
  stop(key: string, cancelledText: (count: number) => string): { stoppedTurn: boolean; cancelledMessages: number } {
    const topic = this.topics.get(key)
    if (!topic) return { stoppedTurn: false, cancelledMessages: 0 }
    const stoppedTurn = !!topic.active && !topic.active.abort.signal.aborted
    topic.active?.abort.abort()
    let cancelledMessages = 0
    const w = topic.waiting
    if (w) {
      cancelledMessages = this.hooks.count(w.job)
      topic.waiting = undefined
      this.tokens.delete(w.token)
      this.hooks.dropWaiting(w.job)
      this.close(w, cancelledText(cancelledMessages))
      this.hooks.log(`topic ${key}: cancelled ${cancelledMessages} waiting message(s)`)
    }
    if (!topic.active) this.topics.delete(key)
    return { stoppedTurn, cancelledMessages }
  }

  private start(key: string, topic: Topic<T>, job: T, afterInterrupt: boolean): void {
    const active: Active<T> = { job, since: this.now(), abort: new AbortController() }
    topic.active = active
    let done: Promise<void>
    try {
      done = this.hooks.run(job, active.abort.signal, { afterInterrupt })
    } catch (err) {
      done = Promise.reject(err)
    }
    void done
      .catch(err => this.hooks.log(`topic ${key}: turn failed: ${err}`))
      .finally(() => this.finished(key, active))
  }

  private finished(key: string, active: Active<T>): void {
    const topic = this.topics.get(key)
    if (!topic || topic.active !== active) return
    topic.active = undefined
    const w = topic.waiting
    if (!w) {
      this.topics.delete(key)
      return
    }
    topic.waiting = undefined
    this.tokens.delete(w.token)
    this.close(w)
    this.hooks.log(`topic ${key}: running ${this.hooks.count(w.job)} waiting message(s) as one turn`)
    this.start(key, topic, w.job, w.interrupting)
  }

  private statusText(key: string, w: Waiting<T>): string {
    const active = this.topics.get(key)?.active
    return formatQueueStatus({
      waiting: this.hooks.count(w.job),
      runningMs: active ? this.now() - active.since : 0,
      interrupting: w.interrupting,
    })
  }

  private op(w: Waiting<T>, fn: () => Promise<void>): void {
    w.ops = w.ops.then(fn).catch(() => {})
  }

  /** Bring the status message up to date: send it once, then edit it no more
   *  often than editEveryMs (trailing edge, so the latest count always shows). */
  private render(key: string, w: Waiting<T>): void {
    if (w.closed) return
    if (!w.sendStarted) {
      if (this.now() < w.notBefore) {
        this.schedule(key, w)
        return
      }
      w.sendStarted = true
      const text = this.statusText(key, w)
      this.op(w, async () => {
        try {
          const id = await this.hooks.sendStatus(w.job, text, w.token)
          w.messageId = id
          w.shown = text
          w.notBefore = this.now() + this.editEveryMs
          if (w.closed) return // close() queued the cleanup right behind this send
          this.hooks.saveWaiting(w.job, id)
          this.render(key, w) // messages that arrived during the send
        } catch (err) {
          w.sendStarted = false
          if (err instanceof RateLimited) {
            w.notBefore = this.now() + err.retryAfterMs
            this.schedule(key, w)
          } else {
            // The next arrival or tick tries again.
            this.hooks.log(`topic ${key}: queue status send failed: ${err}`)
          }
        }
      })
      return
    }
    if (w.messageId == null) return // the send in flight re-renders when it lands
    if (this.statusText(key, w) === w.shown) return
    this.schedule(key, w)
  }

  private schedule(key: string, w: Waiting<T>): void {
    if (w.timer || w.closed) return
    w.timer = setTimeout(() => {
      w.timer = undefined
      this.flushEdit(key, w)
    }, Math.max(0, w.notBefore - this.now()))
    w.timer.unref?.()
  }

  private flushEdit(key: string, w: Waiting<T>): void {
    if (w.closed) return
    if (w.messageId == null) {
      this.render(key, w)
      return
    }
    // A 429 that landed after this timer was armed moved notBefore further.
    if (this.now() < w.notBefore) {
      this.schedule(key, w)
      return
    }
    const text = this.statusText(key, w)
    if (text === w.shown) return
    const messageId = w.messageId
    w.shown = text
    w.notBefore = this.now() + this.editEveryMs
    this.op(w, async () => {
      // Stale by the time its turn came: a 429 on the edit before it reset
      // `shown` (the retry after retry_after sends the latest text), or a
      // newer text is already queued behind it.
      if (w.closed || w.shown !== text) return
      try {
        await this.hooks.editStatus(w.job, messageId, text, w.interrupting ? undefined : w.token)
      } catch (err) {
        if (err instanceof RateLimited) {
          w.shown = undefined
          w.notBefore = this.now() + err.retryAfterMs
          this.schedule(key, w)
        } else {
          this.hooks.log(`topic ${key}: queue status edit failed: ${err}`)
        }
      }
    })
  }

  /** The batch left the queue: delete its status (it started) or show the
   *  final `cancelledText` without the button (it was cancelled). */
  private close(w: Waiting<T>, cancelledText?: string): void {
    w.closed = true
    clearTimeout(w.timer)
    clearInterval(w.ticker)
    w.timer = undefined
    w.ticker = undefined
    this.op(w, async () => {
      const id = w.messageId
      if (id == null) return // never sent (or the send failed): nothing to clean
      const cleanup = () => cancelledText == null
        ? this.hooks.deleteStatus(w.job, id)
        : this.hooks.editStatus(w.job, id, cancelledText)
      try {
        await cleanup()
      } catch (err) {
        if (!(err instanceof RateLimited)) {
          this.hooks.log(`queue status cleanup failed: ${err}`)
          return
        }
        await new Promise(resolve => setTimeout(resolve, err.retryAfterMs))
        await cleanup().catch(e => this.hooks.log(`queue status cleanup failed after retry: ${e}`))
      }
    })
  }
}
