import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  Scheduler,
  nextDailyOccurrence,
  type ScheduleRun,
  type ScheduleTask,
} from './scheduler'
import {
  buildScheduleDeveloperInstruction,
  parseScheduleReply,
} from './scheduler-control'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-scheduler-'))
  tempDirs.push(dir)
  return join(dir, 'schedules.sqlite')
}

describe('daily occurrence calculation', () => {
  test('uses the requested local Moscow time', () => {
    const after = Date.parse('2026-07-16T08:00:00+03:00')
    expect(new Date(nextDailyOccurrence(9 * 60, 'Europe/Moscow', after)).toISOString())
      .toBe('2026-07-16T06:00:00.000Z')
  })

  test('moves to tomorrow once today has passed', () => {
    const after = Date.parse('2026-07-16T10:00:00+03:00')
    expect(new Date(nextDailyOccurrence(9 * 60, 'Europe/Moscow', after)).toISOString())
      .toBe('2026-07-17T06:00:00.000Z')
  })
})

describe('persistent scheduler', () => {
  test('requires confirmation, then runs a one-shot task exactly once', async () => {
    let now = Date.parse('2026-07-16T12:00:00+03:00')
    const runs: Array<{ task: ScheduleTask; run: ScheduleRun }> = []
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async (task, run) => { runs.push({ task, run }) },
    })

    const proposal = scheduler.proposeCreate('42', '7', '/tmp/project', {
      name: 'Проверка сервера',
      prompt: 'Проверь состояние сервера и верни краткий отчёт.',
      schedule: {
        kind: 'once',
        fireAt: '2026-07-16T13:00:00+03:00',
        timezone: 'Europe/Moscow',
      },
    })
    expect(scheduler.list('42', '7')).toHaveLength(0)

    const confirmed = scheduler.confirmProposal(proposal.id, '42', '7')
    expect(confirmed.task?.status).toBe('active')
    expect(scheduler.list('42', '7')).toHaveLength(1)

    now = Date.parse('2026-07-16T13:00:00+03:00')
    await scheduler.tick()
    await scheduler.tick()

    expect(runs).toHaveLength(1)
    expect(scheduler.list('42', '7')[0].status).toBe('completed')
    expect(scheduler.list('42', '7')[0].lastStatus).toBe('success')
    scheduler.close()
  })

  test('shows the exact autonomous prompt in the confirmation', () => {
    const now = Date.parse('2026-07-16T12:00:00+03:00')
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async () => {},
    })
    const proposal = scheduler.proposeCreate('42', undefined, '/tmp/project', {
      name: 'Проверка',
      prompt: 'Проверь сервер и не вноси изменений.',
      schedule: { kind: 'daily', time: '09:00' },
    })
    expect(scheduler.describeProposal(proposal))
      .toContain('Задача:\nПроверь сервер и не вноси изменений.')
    scheduler.close()
  })

  test('coalesces missed daily runs into one execution', async () => {
    let now = Date.parse('2026-07-16T08:00:00+03:00')
    const runs: ScheduleRun[] = []
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async (_task, run) => { runs.push(run) },
    })
    const proposal = scheduler.proposeCreate('42', undefined, '/tmp/project', {
      name: 'Утренний отчёт',
      prompt: 'Собери утренний отчёт и верни только актуальные результаты.',
      schedule: { kind: 'daily', time: '09:00', timezone: 'Europe/Moscow' },
    })
    scheduler.confirmProposal(proposal.id, '42', undefined)

    now = Date.parse('2026-07-19T10:00:00+03:00')
    await scheduler.tick()

    expect(runs).toHaveLength(1)
    expect(new Date(runs[0].scheduledFor).toISOString()).toBe('2026-07-16T06:00:00.000Z')
    expect(new Date(scheduler.list('42', undefined)[0].nextRunAt!).toISOString())
      .toBe('2026-07-20T06:00:00.000Z')
    scheduler.close()
  })

  test('persists tasks and deduplication across scheduler restarts', async () => {
    let now = Date.parse('2026-07-16T12:00:00+03:00')
    const db = tempDb()
    let runCount = 0
    const first = new Scheduler(db, 'Europe/Moscow', {
      now: () => now,
      onRun: async () => { runCount++ },
    })
    const proposal = first.proposeCreate('42', '7', '/tmp/project', {
      name: 'Разовый запуск',
      prompt: 'Выполни разовую проверку.',
      schedule: { kind: 'once', fireAt: '2026-07-16T13:00:00+03:00' },
    })
    first.confirmProposal(proposal.id, '42', '7')
    first.close()

    now = Date.parse('2026-07-16T13:00:00+03:00')
    const second = new Scheduler(db, 'Europe/Moscow', {
      now: () => now,
      onRun: async () => { runCount++ },
    })
    await second.tick()
    second.close()

    const third = new Scheduler(db, 'Europe/Moscow', {
      now: () => now,
      onRun: async () => { runCount++ },
    })
    await third.tick()
    expect(runCount).toBe(1)
    expect(third.list('42', '7')[0].status).toBe('completed')
    third.close()
  })

  test('updates a schedule only after a second confirmation', () => {
    const now = Date.parse('2026-07-16T08:00:00+03:00')
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async () => {},
    })
    const create = scheduler.proposeCreate('42', undefined, '/tmp/project', {
      name: 'Отчёт',
      prompt: 'Собери отчёт.',
      schedule: { kind: 'daily', time: '09:00' },
    })
    const task = scheduler.confirmProposal(create.id, '42', undefined).task!
    const update = scheduler.proposeUpdate('42', undefined, task.id.slice(0, 8), {
      schedule: { kind: 'daily', time: '10:30' },
    })
    expect(scheduler.list('42', undefined)[0].minuteOfDay).toBe(540)
    scheduler.confirmProposal(update.id, '42', undefined)
    expect(scheduler.list('42', undefined)[0].minuteOfDay).toBe(630)
    scheduler.close()
  })

  test('does not start the same task twice while it is running', async () => {
    const now = Date.parse('2026-07-16T08:00:00+03:00')
    let release!: () => void
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: () => new Promise<void>(resolve => { release = resolve }),
    })
    const create = scheduler.proposeCreate('42', undefined, '/tmp/project', {
      name: 'Долгая проверка',
      prompt: 'Выполни долгую проверку.',
      schedule: { kind: 'daily', time: '09:00' },
    })
    const task = scheduler.confirmProposal(create.id, '42', undefined).task!
    scheduler.runNow('42', undefined, task.id)
    expect(() => scheduler.runNow('42', undefined, task.id)).toThrow('уже выполняется')
    release()
    await Bun.sleep(1)
    scheduler.close()
  })

  test('rejects an ambiguous one-shot timestamp without UTC offset', () => {
    const now = Date.parse('2026-07-16T08:00:00+03:00')
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async () => {},
    })
    expect(() => scheduler.proposeCreate('42', undefined, '/tmp/project', {
      name: 'Отчёт',
      prompt: 'Собери отчёт.',
      schedule: { kind: 'once', fireAt: '2026-07-24T21:00:00' },
    })).toThrow('UTC-смещением')
    scheduler.close()
  })

  test('keeps tasks isolated by Telegram topic', () => {
    const now = Date.parse('2026-07-16T08:00:00+03:00')
    const scheduler = new Scheduler(tempDb(), 'Europe/Moscow', {
      now: () => now,
      onRun: async () => {},
    })
    const proposal = scheduler.proposeCreate('42', '7', '/tmp/project', {
      name: 'Отчёт',
      prompt: 'Собери отчёт.',
      schedule: { kind: 'daily', time: '09:00' },
    })
    expect(() => scheduler.confirmProposal(proposal.id, '42', '8')).toThrow()
    expect(scheduler.cancelProposal(proposal.id, '42', '8')).toBe(false)
    scheduler.close()
  })
})

describe('agent scheduler protocol', () => {
  test('parses and removes a create control envelope', () => {
    const raw =
      '[[TG_SCHEDULE_V1 {"nonce":"test-nonce","action":"create","draft":{"name":"Отчёт","prompt":"Собери отчёт.","schedule":{"kind":"daily","time":"09:00","timezone":"Europe/Moscow"}}}]]\n' +
      'Подготовил ежедневный запуск.'
    const parsed = parseScheduleReply(raw, { final: true })
    expect(parsed.text).toBe('Подготовил ежедневный запуск.')
    expect(parsed.control).toEqual({
      action: 'create',
      draft: {
        name: 'Отчёт',
        prompt: 'Собери отчёт.',
        schedule: { kind: 'daily', time: '09:00', timezone: 'Europe/Moscow' },
      },
    })
  })

  test('never exposes a partial control envelope while streaming', () => {
    const full = '[[TG_SCHEDULE_V1 {"action":"list"}]]'
    for (let i = 1; i < full.length; i++) {
      expect(parseScheduleReply(full.slice(0, i)).text).toBe('')
    }
  })

  test('hides a trailing partial envelope after an earlier progress message', () => {
    const raw = 'Проверяю формулировку.\n\n[[TG_SCHEDULE_V1 {"action":"li'
    expect(parseScheduleReply(raw)).toEqual({
      text: 'Проверяю формулировку.',
      pending: true,
    })
  })

  test('includes exact clock context and existing task ids', () => {
    const task: ScheduleTask = {
      id: '12345678-aaaa-bbbb-cccc-123456789012',
      chatId: '42',
      cwd: '/tmp/project',
      name: 'Отчёт',
      prompt: 'Собери отчёт.',
      kind: 'daily',
      timezone: 'Europe/Moscow',
      minuteOfDay: 540,
      status: 'active',
      nextRunAt: Date.parse('2026-07-17T06:00:00Z'),
      createdAt: 1,
      updatedAt: 1,
    }
    const instruction = buildScheduleDeveloperInstruction({
      now: Date.parse('2026-07-16T09:00:00Z'),
      timezone: 'Europe/Moscow',
      morningTime: '09:00',
      tasks: [task],
    })
    expect(instruction).toContain('12345678 | active | Отчёт')
    expect(instruction).toContain('default timezone: Europe/Moscow')
    expect(instruction).not.toContain('"nonce"')
  })

  test('accepts a legacy nonce field from an existing resumed session', () => {
    const parsed = parseScheduleReply(
      '[[TG_SCHEDULE_V1 {"nonce":"wrong","action":"list"}]]\nПокажу задачи.',
      { final: true },
    )
    expect(parsed.control).toEqual({ action: 'list' })
    expect(parsed.error).toBeUndefined()
  })
})
