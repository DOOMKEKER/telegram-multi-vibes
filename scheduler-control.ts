import {
  describeSchedule,
  formatLocalDateTime,
  type ScheduleDraft,
  type ScheduleDraftChanges,
  type ScheduleSpec,
  type ScheduleTask,
} from './scheduler'

export const SCHEDULE_CONTROL_PREFIX = '[[TG_SCHEDULE_V1 '

export type ScheduleControl =
  | { action: 'create'; draft: ScheduleDraft }
  | { action: 'list' }
  | { action: 'pause' | 'resume' | 'delete' | 'run_now'; taskId: string }
  | { action: 'update'; taskId: string; changes: ScheduleDraftChanges }

export type ParsedScheduleReply = {
  text: string
  control?: ScheduleControl
  error?: string
  pending: boolean
}

type InstructionOptions = {
  now: number
  timezone: string
  morningTime: string
  tasks: ScheduleTask[]
}

function taskContext(task: ScheduleTask): string {
  const id = task.id.slice(0, 8)
  return `- ${id} | ${task.status} | ${task.name} | ${describeSchedule(task)}`
}

export function buildScheduleDeveloperInstruction(options: InstructionOptions): string {
  const tasks = options.tasks.slice(0, 20)
  const current = formatLocalDateTime(options.now, options.timezone)
  const taskList = tasks.length ? tasks.map(taskContext).join('\n') : '(none)'
  return [
    'Telegram has a persistent scheduler controlled by one hidden metadata line in your final answer.',
    'Emit metadata only when the user explicitly asks to create, list, change, pause, resume, delete, or run a concrete scheduled task. Do not emit it for discussion, planning, examples, or questions about scheduler implementation.',
    'The metadata must be the first line of the final answer (after [[TG_TITLE: ...]] when that separate title instruction is active), contain compact valid JSON on one line, and never be mentioned to the user.',
    'Create once:',
    '[[TG_SCHEDULE_V1 {"action":"create","draft":{"name":"short name","prompt":"self-contained imperative task for a future agent","schedule":{"kind":"once","fireAt":"2026-07-24T21:00:00+03:00","timezone":"Europe/Moscow"}}}]]',
    'Create daily:',
    '[[TG_SCHEDULE_V1 {"action":"create","draft":{"name":"short name","prompt":"self-contained imperative task for a future agent","schedule":{"kind":"daily","time":"09:00","timezone":"Europe/Moscow"}}}]]',
    'Other actions:',
    '[[TG_SCHEDULE_V1 {"action":"list"}]]',
    '[[TG_SCHEDULE_V1 {"action":"pause","taskId":"8-char id"}]]',
    '[[TG_SCHEDULE_V1 {"action":"resume","taskId":"8-char id"}]]',
    '[[TG_SCHEDULE_V1 {"action":"delete","taskId":"8-char id"}]]',
    '[[TG_SCHEDULE_V1 {"action":"run_now","taskId":"8-char id"}]]',
    '[[TG_SCHEDULE_V1 {"action":"update","taskId":"8-char id","changes":{"name":"optional","prompt":"optional self-contained imperative task","schedule":{"kind":"daily","time":"10:30","timezone":"Europe/Moscow"}}}]]',
    'For create/update, write prompt so a future agent can execute it without this chat history: include objective, paths/URLs/tools, constraints, and expected output. Do not use words such as "this", "above", or "as discussed" to refer to missing context.',
    `Current time: ${current}; current ISO instant: ${new Date(options.now).toISOString()}; default timezone: ${options.timezone}.`,
    `Interpret "утром"/"in the morning" as ${options.morningTime} unless the user specifies another time. Ask a clarification and emit no metadata for any other ambiguous date or time.`,
    'For a date without a year, choose the next future occurrence and include the resolved year and UTC offset in fireAt. Never schedule a past instant.',
    'After the metadata line, briefly tell the user what will be proposed or changed. Creation, updates, and deletion still require a Telegram confirmation button.',
    'A run_now action opens the scheduler controls; the user must press the explicit Run now button before execution.',
    'Schedules in this Telegram topic:',
    taskList,
  ].join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(
  value: Record<string, unknown>,
  key: string,
  required = true,
): string | undefined {
  const field = value[key]
  if (field == null && !required) return undefined
  if (typeof field !== 'string' || !field.trim()) throw new Error(`${key} must be a non-empty string`)
  return field.trim()
}

function parseScheduleSpec(value: unknown): ScheduleSpec {
  if (!isRecord(value)) throw new Error('schedule must be an object')
  const kind = stringField(value, 'kind')
  const timezone = stringField(value, 'timezone', false)
  if (kind === 'once') {
    return {
      kind,
      fireAt: stringField(value, 'fireAt')!,
      ...(timezone ? { timezone } : {}),
    }
  }
  if (kind === 'daily') {
    return {
      kind,
      time: stringField(value, 'time')!,
      ...(timezone ? { timezone } : {}),
    }
  }
  throw new Error(`unsupported schedule kind: ${kind}`)
}

function parseDraft(value: unknown): ScheduleDraft {
  if (!isRecord(value)) throw new Error('draft must be an object')
  return {
    name: stringField(value, 'name')!,
    prompt: stringField(value, 'prompt')!,
    schedule: parseScheduleSpec(value.schedule),
  }
}

function parseTaskId(value: Record<string, unknown>): string {
  const taskId = stringField(value, 'taskId')!
  if (!/^[a-zA-Z0-9-]{4,64}$/.test(taskId)) throw new Error('invalid taskId')
  return taskId
}

function parseControl(value: unknown): ScheduleControl {
  if (!isRecord(value)) throw new Error('control must be a JSON object')
  const action = stringField(value, 'action')
  if (action === 'create') return { action, draft: parseDraft(value.draft) }
  if (action === 'list') return { action }
  if (action === 'pause' || action === 'resume' || action === 'delete' || action === 'run_now') {
    return { action, taskId: parseTaskId(value) }
  }
  if (action === 'update') {
    if (!isRecord(value.changes)) throw new Error('changes must be an object')
    const changes: ScheduleDraftChanges = {
      ...(value.changes.name != null ? { name: stringField(value.changes, 'name') } : {}),
      ...(value.changes.prompt != null ? { prompt: stringField(value.changes, 'prompt') } : {}),
      ...(value.changes.schedule != null ? { schedule: parseScheduleSpec(value.changes.schedule) } : {}),
    }
    if (!changes.name && !changes.prompt && !changes.schedule) throw new Error('update has no changes')
    return { action, taskId: parseTaskId(value), changes }
  }
  throw new Error(`unsupported scheduler action: ${action}`)
}

const LEADING_CONTROL_RE =
  /^\s*\[\[TG_SCHEDULE_V1\s+([^\r\n]*)\]\][ \t]*(?:\r?\n)?/i
const ANY_CONTROL_RE =
  /(?:^|\r?\n)[ \t]*\[\[TG_SCHEDULE_V1\s+([^\r\n]*)\]\][ \t]*(?=\r?\n|$)/i

function parsedControl(
  text: string,
  rawJson: string,
): ParsedScheduleReply {
  try {
    return {
      text,
      control: parseControl(JSON.parse(rawJson)),
      pending: false,
    }
  } catch (err) {
    return {
      text,
      error: err instanceof Error ? err.message : String(err),
      pending: false,
    }
  }
}

/** Strip the scheduler envelope, including partial bytes during streaming. */
export function parseScheduleReply(
  raw: string,
  options: { final?: boolean } = {},
): ParsedScheduleReply {
  const { final = false } = options
  const leading = raw.match(LEADING_CONTROL_RE)
  if (leading) return parsedControl(raw.slice(leading[0].length), leading[1])

  // Codex can emit an earlier progress message before its final answer. Strip a
  // complete control line anywhere in the accumulated stream in that case.
  const anywhere = raw.match(ANY_CONTROL_RE)
  if (anywhere && anywhere.index != null) {
    const before = raw.slice(0, anywhere.index)
    const after = raw.slice(anywhere.index + anywhere[0].length)
    return parsedControl(
      `${before}${after}`.replace(/^\r?\n/, '').trimEnd(),
      anywhere[1],
    )
  }

  const candidate = raw.trimStart()
  const upper = candidate.toLocaleUpperCase()
  const prefix = SCHEDULE_CONTROL_PREFIX.toLocaleUpperCase()
  if (!final && candidate && (
    prefix.startsWith(upper) ||
    (upper.startsWith(prefix) && !candidate.split(/\r?\n/, 1)[0].includes(']]'))
  )) {
    return { text: '', pending: true }
  }

  if (!final) {
    const lineStart = raw.lastIndexOf('\n') + 1
    const tail = raw.slice(lineStart).trimStart()
    const tailUpper = tail.toLocaleUpperCase()
    if (tail && (
      prefix.startsWith(tailUpper) ||
      (tailUpper.startsWith(prefix) && !tail.includes(']]'))
    )) {
      return {
        text: raw.slice(0, lineStart).trimEnd(),
        pending: true,
      }
    }
  }
  return { text: raw, pending: false }
}
