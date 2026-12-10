import { Database } from 'bun:sqlite'
import { randomUUID } from 'crypto'
import { chmodSync, mkdirSync } from 'fs'
import { dirname, isAbsolute } from 'path'

export type ScheduleKind = 'once' | 'daily'
export type ScheduleStatus = 'active' | 'paused' | 'completed'
export type ScheduleRunStatus = 'running' | 'success' | 'failed' | 'interrupted'

export type ScheduleSpec =
  | { kind: 'once'; fireAt: string; timezone?: string }
  | { kind: 'daily'; time: string; timezone?: string }

export type ScheduleTask = {
  id: string
  chatId: string
  threadId?: string
  cwd: string
  name: string
  prompt: string
  kind: ScheduleKind
  timezone: string
  fireAt?: number
  minuteOfDay?: number
  status: ScheduleStatus
  nextRunAt?: number
  createdAt: number
  updatedAt: number
  lastRunAt?: number
  lastStatus?: ScheduleRunStatus
  lastError?: string
}

export type ScheduleDraft = {
  name: string
  prompt: string
  schedule: ScheduleSpec
}

export type ScheduleDraftChanges = {
  name?: string
  prompt?: string
  schedule?: ScheduleSpec
}

export type ScheduleRun = {
  id: string
  taskId: string
  scheduledFor: number
  trigger: 'scheduled' | 'manual'
  status: ScheduleRunStatus
  startedAt: number
}

export type ScheduleProposal = {
  id: string
  chatId: string
  threadId?: string
  action: 'create' | 'update' | 'delete'
  payload: unknown
  createdAt: number
  expiresAt: number
}

export type ConfirmedScheduleProposal = {
  action: ScheduleProposal['action']
  task?: ScheduleTask
  deletedTaskId?: string
  deletedTaskName?: string
}

type ScheduleRow = {
  id: string
  chat_id: string
  thread_id: string | null
  cwd: string
  name: string
  prompt: string
  kind: ScheduleKind
  timezone: string
  fire_at: number | null
  minute_of_day: number | null
  status: ScheduleStatus
  next_run_at: number | null
  created_at: number
  updated_at: number
  last_run_at: number | null
  last_status: ScheduleRunStatus | null
  last_error: string | null
}

type ProposalRow = {
  id: string
  chat_id: string
  thread_id: string | null
  action: ScheduleProposal['action']
  payload: string
  created_at: number
  expires_at: number
}

type NormalizedDraft = {
  name: string
  prompt: string
  kind: ScheduleKind
  timezone: string
  fireAt?: number
  minuteOfDay?: number
  nextRunAt: number
}

type CreateProposalPayload = {
  cwd: string
  draft: NormalizedDraft
}

type UpdateProposalPayload = {
  taskId: string
  draft: NormalizedDraft
}

type DeleteProposalPayload = {
  taskId: string
  name: string
}

type ClaimedRun = {
  task: ScheduleTask
  run: ScheduleRun
}

export type SchedulerOptions = {
  now?: () => number
  onRun: (task: ScheduleTask, run: ScheduleRun) => Promise<void>
  onInterrupted?: (task: ScheduleTask) => Promise<void>
  log?: (message: string) => void
  proposalTtlMs?: number
  maxTimerMs?: number
}

const DEFAULT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_TIMER_MS = 60_000
const MAX_NAME_LENGTH = 80
const MAX_PROMPT_LENGTH = 3_000

function rowToTask(row: ScheduleRow): ScheduleTask {
  return {
    id: row.id,
    chatId: row.chat_id,
    ...(row.thread_id != null ? { threadId: row.thread_id } : {}),
    cwd: row.cwd,
    name: row.name,
    prompt: row.prompt,
    kind: row.kind,
    timezone: row.timezone,
    ...(row.fire_at != null ? { fireAt: row.fire_at } : {}),
    ...(row.minute_of_day != null ? { minuteOfDay: row.minute_of_day } : {}),
    status: row.status,
    ...(row.next_run_at != null ? { nextRunAt: row.next_run_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_run_at != null ? { lastRunAt: row.last_run_at } : {}),
    ...(row.last_status != null ? { lastStatus: row.last_status } : {}),
    ...(row.last_error != null ? { lastError: row.last_error } : {}),
  }
}

function rowToProposal(row: ProposalRow): ScheduleProposal {
  return {
    id: row.id,
    chatId: row.chat_id,
    ...(row.thread_id != null ? { threadId: row.thread_id } : {}),
    action: row.action,
    payload: JSON.parse(row.payload),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }
}

function normalizeName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim()
  if (!name) throw new Error('название задачи пустое')
  if (name.length > MAX_NAME_LENGTH) throw new Error(`название длиннее ${MAX_NAME_LENGTH} символов`)
  return name
}

function normalizePrompt(raw: string): string {
  const prompt = raw.trim()
  if (!prompt) throw new Error('описание задачи пустое')
  if (prompt.length > MAX_PROMPT_LENGTH) throw new Error(`описание длиннее ${MAX_PROMPT_LENGTH} символов`)
  return prompt
}

export function assertTimeZone(timezone: string): string {
  const value = timezone.trim()
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0)
  } catch {
    throw new Error(`неизвестный часовой пояс: ${value}`)
  }
  return value
}

export function parseTimeOfDay(value: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim())
  if (!match) throw new Error(`время должно быть в формате HH:MM, получено: ${value}`)
  return Number(match[1]) * 60 + Number(match[2])
}

export function formatTimeOfDay(minuteOfDay: number): string {
  const hour = Math.floor(minuteOfDay / 60)
  const minute = minuteOfDay % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

type DateParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const datePartFormatters = new Map<string, Intl.DateTimeFormat>()

function dateParts(timestamp: number, timezone: string): DateParts {
  let formatter = datePartFormatters.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    datePartFormatters.set(timezone, formatter)
  }
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(timestamp))) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  }
}

function zonedDateTimeToUtc(parts: DateParts, timezone: string): number {
  const target = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  )
  let candidate = target
  for (let i = 0; i < 4; i++) {
    const actual = dateParts(candidate, timezone)
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    )
    const correction = target - actualAsUtc
    candidate += correction
    if (correction === 0) break
  }
  return candidate
}

function nextCalendarDate(parts: DateParts): Pick<DateParts, 'year' | 'month' | 'day'> {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1))
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

/** Return the first daily occurrence strictly after `afterMs`. */
export function nextDailyOccurrence(
  minuteOfDay: number,
  timezone: string,
  afterMs: number,
): number {
  assertTimeZone(timezone)
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay >= 24 * 60) {
    throw new Error(`invalid minuteOfDay: ${minuteOfDay}`)
  }
  const local = dateParts(afterMs, timezone)
  const hour = Math.floor(minuteOfDay / 60)
  const minute = minuteOfDay % 60
  let candidate = zonedDateTimeToUtc({ ...local, hour, minute, second: 0 }, timezone)
  if (candidate <= afterMs) {
    const tomorrow = nextCalendarDate(local)
    candidate = zonedDateTimeToUtc({ ...tomorrow, hour, minute, second: 0 }, timezone)
  }
  return candidate
}

export function formatLocalDateTime(timestamp: number, timezone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp))
}

export function describeSchedule(task: Pick<
  ScheduleTask,
  'kind' | 'timezone' | 'fireAt' | 'minuteOfDay'
>): string {
  if (task.kind === 'once') {
    return `${formatLocalDateTime(task.fireAt!, task.timezone)} (${task.timezone})`
  }
  return `каждый день в ${formatTimeOfDay(task.minuteOfDay!)} (${task.timezone})`
}

function normalizeDraft(
  draft: ScheduleDraft,
  defaultTimezone: string,
  now: number,
): NormalizedDraft {
  const name = normalizeName(draft.name)
  const prompt = normalizePrompt(draft.prompt)
  const timezone = assertTimeZone(draft.schedule.timezone ?? defaultTimezone)
  if (draft.schedule.kind === 'once') {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(draft.schedule.fireAt)) {
      throw new Error('разовая дата должна быть полной ISO-датой с годом, временем и UTC-смещением')
    }
    const fireAt = Date.parse(draft.schedule.fireAt)
    if (!Number.isFinite(fireAt)) throw new Error(`не удалось разобрать дату: ${draft.schedule.fireAt}`)
    if (fireAt <= now) throw new Error('время запуска уже прошло')
    return { name, prompt, kind: 'once', timezone, fireAt, nextRunAt: fireAt }
  }
  const minuteOfDay = parseTimeOfDay(draft.schedule.time)
  return {
    name,
    prompt,
    kind: 'daily',
    timezone,
    minuteOfDay,
    nextRunAt: nextDailyOccurrence(minuteOfDay, timezone, now),
  }
}

function sameTopic(
  left: { chatId: string; threadId?: string },
  chatId: string,
  threadId: string | undefined,
): boolean {
  return left.chatId === chatId && (left.threadId ?? '') === (threadId ?? '')
}

export class Scheduler {
  private readonly db: Database
  private readonly now: () => number
  private readonly onRun: SchedulerOptions['onRun']
  private readonly onInterrupted?: SchedulerOptions['onInterrupted']
  private readonly log: (message: string) => void
  private readonly proposalTtlMs: number
  private readonly maxTimerMs: number
  private timer?: ReturnType<typeof setTimeout>
  private started = false

  constructor(
    dbPath: string,
    private readonly defaultTimezone: string,
    options: SchedulerOptions,
  ) {
    assertTimeZone(defaultTimezone)
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    this.db = new Database(dbPath, { create: true })
    try { chmodSync(dbPath, 0o600) } catch {}
    this.now = options.now ?? Date.now
    this.onRun = options.onRun
    this.onInterrupted = options.onInterrupted
    this.log = options.log ?? (() => {})
    this.proposalTtlMs = options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS
    this.maxTimerMs = options.maxTimerMs ?? DEFAULT_MAX_TIMER_MS
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        thread_id TEXT,
        cwd TEXT NOT NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('once', 'daily')),
        timezone TEXT NOT NULL,
        fire_at INTEGER,
        minute_of_day INTEGER,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
        next_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS schedules_due_idx
        ON schedules(status, next_run_at);
      CREATE INDEX IF NOT EXISTS schedules_topic_idx
        ON schedules(chat_id, thread_id, created_at);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        scheduled_for INTEGER NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'interrupted')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT,
        UNIQUE(schedule_id, scheduled_for, trigger)
      );

      CREATE TABLE IF NOT EXISTS schedule_proposals (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        thread_id TEXT,
        action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS schedule_proposals_expiry_idx
        ON schedule_proposals(expires_at);
    `)
  }

  start(): void {
    if (this.started) return
    this.started = true
    const now = this.now()
    const interrupted = this.db.query(
      `SELECT DISTINCT s.*
       FROM schedules s
       JOIN schedule_runs r ON r.schedule_id = s.id
       WHERE r.status = 'running'`,
    ).all() as ScheduleRow[]
    this.db.query(
      `UPDATE schedule_runs
       SET status = 'interrupted', finished_at = ?, error = 'daemon restarted during execution'
       WHERE status = 'running'`,
    ).run(now)
    for (const row of interrupted) {
      this.db.query(
        `UPDATE schedules
         SET last_status = 'interrupted', last_error = 'daemon restarted during execution', updated_at = ?
         WHERE id = ?`,
      ).run(now, row.id)
      if (this.onInterrupted) {
        void this.onInterrupted(rowToTask(row)).catch(err => {
          this.log(`failed to notify about interrupted task ${row.id}: ${err}`)
        })
      }
    }
    if (interrupted.length) this.log(`marked ${interrupted.length} interrupted scheduled run(s)`)
    this.triggerTick()
  }

  stop(): void {
    this.started = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  close(): void {
    this.stop()
    this.db.close()
  }

  list(chatId: string, threadId: string | undefined): ScheduleTask[] {
    return (this.db.query(
      `SELECT * FROM schedules
       WHERE chat_id = ? AND COALESCE(thread_id, '') = ?
       ORDER BY
         CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
         COALESCE(next_run_at, 9223372036854775807),
         created_at`,
    ).all(chatId, threadId ?? '') as ScheduleRow[]).map(rowToTask)
  }

  get(chatId: string, threadId: string | undefined, taskRef: string): ScheduleTask {
    const ref = taskRef.trim().toLowerCase()
    if (!/^[a-z0-9-]{4,64}$/.test(ref)) throw new Error('неверный ID расписания')
    const rows = this.db.query(
      `SELECT * FROM schedules
       WHERE chat_id = ? AND COALESCE(thread_id, '') = ? AND lower(id) LIKE ?
       ORDER BY created_at
       LIMIT 2`,
    ).all(chatId, threadId ?? '', `${ref}%`) as ScheduleRow[]
    if (rows.length === 0) throw new Error(`расписание ${taskRef} не найдено`)
    if (rows.length > 1) throw new Error(`ID ${taskRef} неоднозначен, укажите больше символов`)
    return rowToTask(rows[0])
  }

  proposeCreate(
    chatId: string,
    threadId: string | undefined,
    cwd: string,
    draft: ScheduleDraft,
  ): ScheduleProposal {
    if (!isAbsolute(cwd)) throw new Error('рабочая папка расписания должна быть абсолютным путём')
    const normalized = normalizeDraft(draft, this.defaultTimezone, this.now())
    return this.insertProposal(chatId, threadId, 'create', { cwd, draft: normalized })
  }

  proposeUpdate(
    chatId: string,
    threadId: string | undefined,
    taskRef: string,
    changes: ScheduleDraftChanges,
  ): ScheduleProposal {
    const task = this.get(chatId, threadId, taskRef)
    const schedule: ScheduleSpec = changes.schedule ?? (
      task.kind === 'once'
        ? {
            kind: 'once',
            fireAt: new Date(task.fireAt!).toISOString(),
            timezone: task.timezone,
          }
        : {
            kind: 'daily',
            time: formatTimeOfDay(task.minuteOfDay!),
            timezone: task.timezone,
          }
    )
    const normalized = normalizeDraft({
      name: changes.name ?? task.name,
      prompt: changes.prompt ?? task.prompt,
      schedule,
    }, this.defaultTimezone, this.now())
    return this.insertProposal(chatId, threadId, 'update', {
      taskId: task.id,
      draft: normalized,
    })
  }

  proposeDelete(
    chatId: string,
    threadId: string | undefined,
    taskRef: string,
  ): ScheduleProposal {
    const task = this.get(chatId, threadId, taskRef)
    return this.insertProposal(chatId, threadId, 'delete', {
      taskId: task.id,
      name: task.name,
    })
  }

  private insertProposal(
    chatId: string,
    threadId: string | undefined,
    action: ScheduleProposal['action'],
    payload: CreateProposalPayload | UpdateProposalPayload | DeleteProposalPayload,
  ): ScheduleProposal {
    const now = this.now()
    const proposal: ScheduleProposal = {
      id: randomUUID(),
      chatId,
      ...(threadId != null ? { threadId } : {}),
      action,
      payload,
      createdAt: now,
      expiresAt: now + this.proposalTtlMs,
    }
    this.db.query(
      `INSERT INTO schedule_proposals
       (id, chat_id, thread_id, action, payload, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      proposal.id,
      chatId,
      threadId ?? null,
      action,
      JSON.stringify(payload),
      proposal.createdAt,
      proposal.expiresAt,
    )
    return proposal
  }

  getProposal(proposalId: string): ScheduleProposal | undefined {
    const row = this.db.query(
      `SELECT * FROM schedule_proposals WHERE id = ?`,
    ).get(proposalId) as ProposalRow | null
    return row ? rowToProposal(row) : undefined
  }

  describeProposal(proposal: ScheduleProposal): string {
    if (proposal.action === 'delete') {
      const payload = proposal.payload as DeleteProposalPayload
      return `Удалить расписание «${payload.name}»?`
    }
    const payload = proposal.payload as CreateProposalPayload | UpdateProposalPayload
    const draft = payload.draft
    const schedule = describeSchedule({
      kind: draft.kind,
      timezone: draft.timezone,
      fireAt: draft.fireAt,
      minuteOfDay: draft.minuteOfDay,
    })
    const lead = proposal.action === 'create' ? 'Создать расписание' : 'Изменить расписание'
    return `${lead} «${draft.name}»?\n\n⏰ ${schedule}\n\nЗадача:\n${draft.prompt}`
  }

  cancelProposal(
    proposalId: string,
    chatId: string,
    threadId: string | undefined,
  ): boolean {
    const proposal = this.getProposal(proposalId)
    if (!proposal || !sameTopic(proposal, chatId, threadId)) return false
    return this.db.query(`DELETE FROM schedule_proposals WHERE id = ?`).run(proposalId).changes > 0
  }

  confirmProposal(
    proposalId: string,
    chatId: string,
    threadId: string | undefined,
  ): ConfirmedScheduleProposal {
    const now = this.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.query(
        `SELECT * FROM schedule_proposals WHERE id = ?`,
      ).get(proposalId) as ProposalRow | null
      if (!row) throw new Error('предложение уже обработано или не найдено')
      const proposal = rowToProposal(row)
      if (!sameTopic(proposal, chatId, threadId)) throw new Error('это предложение относится к другому треду')
      if (proposal.expiresAt <= now) throw new Error('время подтверждения истекло')

      let result: ConfirmedScheduleProposal
      if (proposal.action === 'create') {
        const payload = proposal.payload as CreateProposalPayload
        this.assertDraftStillRunnable(payload.draft, now)
        const task = this.insertTask(chatId, threadId, payload.cwd, payload.draft, now)
        result = { action: 'create', task }
      } else if (proposal.action === 'update') {
        const payload = proposal.payload as UpdateProposalPayload
        this.assertDraftStillRunnable(payload.draft, now)
        const current = this.getByIdForTopic(payload.taskId, chatId, threadId)
        this.db.query(
          `UPDATE schedules
           SET name = ?, prompt = ?, kind = ?, timezone = ?, fire_at = ?,
               minute_of_day = ?, status = 'active', next_run_at = ?, updated_at = ?,
               last_error = NULL
           WHERE id = ?`,
        ).run(
          payload.draft.name,
          payload.draft.prompt,
          payload.draft.kind,
          payload.draft.timezone,
          payload.draft.fireAt ?? null,
          payload.draft.minuteOfDay ?? null,
          payload.draft.kind === 'daily'
            ? nextDailyOccurrence(payload.draft.minuteOfDay!, payload.draft.timezone, now)
            : payload.draft.fireAt!,
          now,
          current.id,
        )
        result = { action: 'update', task: this.getByIdForTopic(current.id, chatId, threadId) }
      } else {
        const payload = proposal.payload as DeleteProposalPayload
        const current = this.getByIdForTopic(payload.taskId, chatId, threadId)
        this.db.query(`DELETE FROM schedules WHERE id = ?`).run(current.id)
        result = {
          action: 'delete',
          deletedTaskId: current.id,
          deletedTaskName: current.name,
        }
      }
      this.db.query(`DELETE FROM schedule_proposals WHERE id = ?`).run(proposalId)
      this.db.exec('COMMIT')
      this.refreshTimer()
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private assertDraftStillRunnable(draft: NormalizedDraft, now: number): void {
    if (draft.kind === 'once' && draft.fireAt! <= now) {
      throw new Error('время разового запуска уже прошло; создайте расписание заново')
    }
  }

  private insertTask(
    chatId: string,
    threadId: string | undefined,
    cwd: string,
    draft: NormalizedDraft,
    now: number,
  ): ScheduleTask {
    const id = randomUUID()
    const nextRunAt = draft.kind === 'daily'
      ? nextDailyOccurrence(draft.minuteOfDay!, draft.timezone, now)
      : draft.fireAt!
    this.db.query(
      `INSERT INTO schedules
       (id, chat_id, thread_id, cwd, name, prompt, kind, timezone, fire_at,
        minute_of_day, status, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      id,
      chatId,
      threadId ?? null,
      cwd,
      draft.name,
      draft.prompt,
      draft.kind,
      draft.timezone,
      draft.fireAt ?? null,
      draft.minuteOfDay ?? null,
      nextRunAt,
      now,
      now,
    )
    return this.getByIdForTopic(id, chatId, threadId)
  }

  pause(chatId: string, threadId: string | undefined, taskRef: string): ScheduleTask {
    const task = this.get(chatId, threadId, taskRef)
    if (task.status === 'completed') throw new Error('завершённую разовую задачу нельзя поставить на паузу')
    const now = this.now()
    this.db.query(
      `UPDATE schedules SET status = 'paused', updated_at = ? WHERE id = ?`,
    ).run(now, task.id)
    this.refreshTimer()
    return this.getByIdForTopic(task.id, chatId, threadId)
  }

  resume(chatId: string, threadId: string | undefined, taskRef: string): ScheduleTask {
    const task = this.get(chatId, threadId, taskRef)
    if (task.status !== 'paused') throw new Error('задача не находится на паузе')
    const now = this.now()
    let nextRunAt: number
    if (task.kind === 'once') {
      if (task.fireAt! <= now) throw new Error('время разовой задачи уже прошло')
      nextRunAt = task.fireAt!
    } else {
      nextRunAt = nextDailyOccurrence(task.minuteOfDay!, task.timezone, now)
    }
    this.db.query(
      `UPDATE schedules
       SET status = 'active', next_run_at = ?, updated_at = ?, last_error = NULL
       WHERE id = ?`,
    ).run(nextRunAt, now, task.id)
    this.refreshTimer()
    return this.getByIdForTopic(task.id, chatId, threadId)
  }

  runNow(chatId: string, threadId: string | undefined, taskRef: string): ScheduleTask {
    const task = this.get(chatId, threadId, taskRef)
    const claimed = this.claimManual(task, this.now())
    void this.execute(claimed).catch(err => {
      this.log(`manual task ${task.id} bookkeeping failed: ${err}`)
    })
    return task
  }

  async tick(): Promise<void> {
    const now = this.now()
    this.db.query(`DELETE FROM schedule_proposals WHERE expires_at <= ?`).run(now)
    const claimed = this.claimDue(now)
    this.scheduleNextWake()
    await Promise.allSettled(claimed.map(run => this.execute(run)))
  }

  private claimDue(now: number): ClaimedRun[] {
    const claimed: ClaimedRun[] = []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.db.query(
        `SELECT * FROM schedules
         WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at
         LIMIT 50`,
      ).all(now) as ScheduleRow[]
      for (const row of rows) {
        const task = rowToTask(row)
        const scheduledFor = task.nextRunAt!
        const alreadyRunning = this.db.query(
          `SELECT 1 AS running FROM schedule_runs
           WHERE schedule_id = ? AND status = 'running' LIMIT 1`,
        ).get(task.id)
        if (alreadyRunning) {
          const nextRunAt = task.kind === 'daily'
            ? nextDailyOccurrence(task.minuteOfDay!, task.timezone, now)
            : null
          const nextStatus: ScheduleStatus = task.kind === 'daily' ? 'active' : 'completed'
          this.db.query(
            `UPDATE schedules SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
          ).run(nextStatus, nextRunAt, now, task.id)
          this.log(`coalesced due occurrence for already-running task ${task.id}`)
          continue
        }
        const runId = randomUUID()
        const inserted = this.db.query(
          `INSERT OR IGNORE INTO schedule_runs
           (id, schedule_id, scheduled_for, trigger, status, started_at)
           VALUES (?, ?, ?, 'scheduled', 'running', ?)`,
        ).run(runId, task.id, scheduledFor, now)
        if (inserted.changes === 0) continue

        const nextRunAt = task.kind === 'daily'
          ? nextDailyOccurrence(task.minuteOfDay!, task.timezone, now)
          : null
        const nextStatus: ScheduleStatus = task.kind === 'daily' ? 'active' : 'completed'
        this.db.query(
          `UPDATE schedules
           SET status = ?, next_run_at = ?, last_run_at = ?, last_status = 'running',
               last_error = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(nextStatus, nextRunAt, scheduledFor, now, task.id)
        claimed.push({
          task: this.getByIdForTopic(task.id, task.chatId, task.threadId),
          run: {
            id: runId,
            taskId: task.id,
            scheduledFor,
            trigger: 'scheduled',
            status: 'running',
            startedAt: now,
          },
        })
      }
      this.db.exec('COMMIT')
      return claimed
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private claimManual(task: ScheduleTask, now: number): ClaimedRun {
    const running = this.db.query(
      `SELECT 1 AS running FROM schedule_runs
       WHERE schedule_id = ? AND status = 'running' LIMIT 1`,
    ).get(task.id)
    if (running) throw new Error('задача уже выполняется')
    let scheduledFor = now
    let runId = randomUUID()
    for (;;) {
      const inserted = this.db.query(
        `INSERT OR IGNORE INTO schedule_runs
         (id, schedule_id, scheduled_for, trigger, status, started_at)
         VALUES (?, ?, ?, 'manual', 'running', ?)`,
      ).run(runId, task.id, scheduledFor, now)
      if (inserted.changes > 0) break
      scheduledFor++
      runId = randomUUID()
    }
    this.db.query(
      `UPDATE schedules
       SET last_run_at = ?, last_status = 'running', last_error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(scheduledFor, now, task.id)
    return {
      task: this.getByIdForTopic(task.id, task.chatId, task.threadId),
      run: {
        id: runId,
        taskId: task.id,
        scheduledFor,
        trigger: 'manual',
        status: 'running',
        startedAt: now,
      },
    }
  }

  private async execute(claimed: ClaimedRun): Promise<void> {
    try {
      await this.onRun(claimed.task, claimed.run)
      const finishedAt = this.now()
      this.db.query(
        `UPDATE schedule_runs
         SET status = 'success', finished_at = ?, error = NULL
         WHERE id = ?`,
      ).run(finishedAt, claimed.run.id)
      this.db.query(
        `UPDATE schedules
         SET last_status = 'success', last_error = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(finishedAt, claimed.task.id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const finishedAt = this.now()
      this.db.query(
        `UPDATE schedule_runs
         SET status = 'failed', finished_at = ?, error = ?
         WHERE id = ?`,
      ).run(finishedAt, message.slice(0, 2000), claimed.run.id)
      this.db.query(
        `UPDATE schedules
         SET last_status = 'failed', last_error = ?, updated_at = ?
         WHERE id = ?`,
      ).run(message.slice(0, 2000), finishedAt, claimed.task.id)
      this.log(`task ${claimed.task.id} failed: ${message}`)
    }
  }

  private getByIdForTopic(
    id: string,
    chatId: string,
    threadId: string | undefined,
  ): ScheduleTask {
    const row = this.db.query(
      `SELECT * FROM schedules
       WHERE id = ? AND chat_id = ? AND COALESCE(thread_id, '') = ?`,
    ).get(id, chatId, threadId ?? '') as ScheduleRow | null
    if (!row) throw new Error('расписание не найдено в этом треде')
    return rowToTask(row)
  }

  private refreshTimer(): void {
    if (!this.started) return
    this.scheduleNextWake()
  }

  private triggerTick(): void {
    void this.tick().catch(err => {
      this.log(`scheduler tick failed: ${err}`)
      this.scheduleNextWake()
    })
  }

  private scheduleNextWake(): void {
    if (!this.started) return
    if (this.timer) clearTimeout(this.timer)
    const row = this.db.query(
      `SELECT MIN(next_run_at) AS next_run_at
       FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL`,
    ).get() as { next_run_at: number | null }
    const delay = row.next_run_at == null
      ? this.maxTimerMs
      : Math.max(25, Math.min(row.next_run_at - this.now(), this.maxTimerMs))
    this.timer = setTimeout(() => this.triggerTick(), delay)
  }
}
