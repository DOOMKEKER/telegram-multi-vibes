import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'

export type RecoverableTurn = {
  id: string
  chatId: string
  threadId?: number
  topicKey?: string
  replyTo?: number
  prompt: string
  titleSource: string
  requestTopicTitle: boolean
  createdAt: number
  recoveryCount: number
  /** Messages waiting for the topic's running turn to end; not started yet. */
  queued?: boolean
  /** The "⏳ В очереди" status message of a queued batch, removed after a restart. */
  statusMessageId?: number
}

function optionalInteger(value: unknown): number | undefined {
  return Number.isInteger(value) ? value as number : undefined
}

/** Topic of a journaled turn: the same `chat:thread` key the agent runner uses. */
export function recoveryTopicKey(turn: RecoverableTurn): string {
  return `${turn.chatId}:${turn.topicKey ?? ''}`
}

export type MergedRecovery = {
  turn: RecoverableTurn
  /** Journal ids the merged turn replaces (empty when the topic had one plain turn). */
  replaces: string[]
  /** Queue status messages left in the chat by the previous process. */
  staleStatusMessageIds: number[]
}

/**
 * After a restart every topic resumes with ONE turn: the turn that was running
 * plus the messages that were waiting behind it, answered in one reply. A
 * journal written by an older daemon has no `queued` flags; its entries were a
 * strict FIFO, so the oldest one was running and the rest were waiting.
 */
export function mergeRecoveredTurns(turns: RecoverableTurn[]): MergedRecovery[] {
  const byTopic = new Map<string, RecoverableTurn[]>()
  for (const turn of [...turns].sort((a, b) => a.createdAt - b.createdAt)) {
    const key = recoveryTopicKey(turn)
    byTopic.set(key, [...(byTopic.get(key) ?? []), turn])
  }
  const merged: MergedRecovery[] = []
  for (const group of byTopic.values()) {
    const staleStatusMessageIds = group.flatMap(t => (t.statusMessageId != null ? [t.statusMessageId] : []))
    if (group.length === 1 && !group[0].queued) {
      merged.push({ turn: group[0], replaces: [], staleStatusMessageIds })
      continue
    }
    const running = group.find(t => !t.queued)
    const waiting = group.filter(t => t !== running)
    const waitingPrompt = waiting.map(t => t.prompt).join('\n\n')
    const prompt = running
      ? [
          running.prompt,
          'Messages that arrived while that turn was running (not answered yet) — answer them in the same reply:',
          waitingPrompt,
        ].join('\n\n')
      : waitingPrompt
    const first = running ?? group[0]
    const replyTo = [...group].reverse().find(t => t.replyTo != null)?.replyTo
    merged.push({
      turn: {
        id: first.id,
        chatId: first.chatId,
        ...(first.threadId != null ? { threadId: first.threadId } : {}),
        ...(first.topicKey ? { topicKey: first.topicKey } : {}),
        ...(replyTo != null ? { replyTo } : {}),
        prompt,
        titleSource: group.map(t => t.titleSource).filter(Boolean).join('\n'),
        requestTopicTitle: group.some(t => t.requestTopicTitle),
        createdAt: group[0].createdAt,
        recoveryCount: Math.max(...group.map(t => t.recoveryCount)),
      },
      replaces: group.map(t => t.id),
      staleStatusMessageIds,
    })
  }
  return merged
}

function parseTurn(value: unknown): RecoverableTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (
    typeof item.id !== 'string' || !item.id ||
    typeof item.chatId !== 'string' || !item.chatId ||
    typeof item.prompt !== 'string' || !item.prompt ||
    typeof item.titleSource !== 'string' ||
    typeof item.requestTopicTitle !== 'boolean' ||
    typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt) ||
    typeof item.recoveryCount !== 'number' || !Number.isInteger(item.recoveryCount)
  ) return undefined
  return {
    id: item.id,
    chatId: item.chatId,
    ...(optionalInteger(item.threadId) != null ? { threadId: optionalInteger(item.threadId) } : {}),
    ...(typeof item.topicKey === 'string' && item.topicKey ? { topicKey: item.topicKey } : {}),
    ...(optionalInteger(item.replyTo) != null ? { replyTo: optionalInteger(item.replyTo) } : {}),
    prompt: item.prompt,
    titleSource: item.titleSource,
    requestTopicTitle: item.requestTopicTitle,
    createdAt: item.createdAt,
    recoveryCount: item.recoveryCount,
    ...(item.queued === true ? { queued: true } : {}),
    ...(optionalInteger(item.statusMessageId) != null ? { statusMessageId: optionalInteger(item.statusMessageId) } : {}),
  }
}

export class TurnRecoveryStore {
  private readonly turns = new Map<string, RecoverableTurn>()

  constructor(private readonly path: string) {
    this.load()
  }

  list(): RecoverableTurn[] {
    return [...this.turns.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  put(turn: RecoverableTurn): void {
    this.turns.set(turn.id, { ...turn })
    this.save()
  }

  remove(id: string): void {
    if (!this.turns.delete(id)) return
    this.save()
  }

  /** Swap several entries for one in a single write, so a crash in between
   *  can neither lose the merged turn nor keep the entries it replaces. */
  replace(ids: string[], turn: RecoverableTurn): void {
    for (const id of ids) this.turns.delete(id)
    this.turns.set(turn.id, { ...turn })
    this.save()
  }

  incrementRecovery(id: string): RecoverableTurn | undefined {
    const turn = this.turns.get(id)
    if (!turn) return undefined
    const updated = { ...turn, recoveryCount: turn.recoveryCount + 1 }
    this.turns.set(id, updated)
    this.save()
    return updated
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
      if (!Array.isArray(raw)) throw new Error('recovery journal must be an array')
      for (const value of raw) {
        const turn = parseTurn(value)
        if (turn) this.turns.set(turn.id, turn)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      try { renameSync(this.path, `${this.path}.corrupt-${Date.now()}`) } catch {}
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.list(), null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

