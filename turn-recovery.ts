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
}

function optionalInteger(value: unknown): number | undefined {
  return Number.isInteger(value) ? value as number : undefined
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

