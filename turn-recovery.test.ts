import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TurnRecoveryStore, mergeRecoveredTurns, type RecoverableTurn } from './turn-recovery'

const dirs: string[] = []

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-turn-recovery-'))
  dirs.push(dir)
  return join(dir, 'active-turns.json')
}

function turn(id = 'turn-1'): RecoverableTurn {
  return {
    id,
    chatId: '123',
    threadId: 42,
    topicKey: '42',
    replyTo: 99,
    prompt: 'Inspect the project and finish the task.',
    titleSource: 'Finish project task',
    requestTopicTitle: false,
    createdAt: 1000,
    recoveryCount: 0,
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('turn recovery journal', () => {
  test('persists active turns and removes completed ones', () => {
    const path = tempPath()
    const store = new TurnRecoveryStore(path)
    store.put(turn())

    expect(new TurnRecoveryStore(path).list()).toEqual([turn()])
    store.remove('turn-1')
    expect(new TurnRecoveryStore(path).list()).toEqual([])
  })

  test('persists recovery attempt counts', () => {
    const path = tempPath()
    const store = new TurnRecoveryStore(path)
    store.put(turn())

    expect(store.incrementRecovery('turn-1')?.recoveryCount).toBe(1)
    expect(new TurnRecoveryStore(path).list()[0]?.recoveryCount).toBe(1)
  })

  test('moves a corrupt journal aside and starts empty', () => {
    const path = tempPath()
    writeFileSync(path, '{broken')

    const store = new TurnRecoveryStore(path)
    expect(store.list()).toEqual([])
    expect(() => readFileSync(path, 'utf8')).toThrow()
  })
})


describe('turn recovery after a restart', () => {
  const at = (id: string, createdAt: number, extra: Partial<RecoverableTurn> = {}): RecoverableTurn => ({
    ...turn(id),
    prompt: `prompt ${id}`,
    titleSource: `title ${id}`,
    replyTo: createdAt,
    createdAt,
    ...extra,
  })

  test('the running turn and the batch waiting behind it resume as ONE turn', () => {
    const path = tempPath()
    const store = new TurnRecoveryStore(path)
    store.put(at('running', 1000, { recoveryCount: 1 }))
    store.put(at('waiting', 2000, { queued: true, statusMessageId: 77 }))
    store.put(at('other-topic', 1500, { chatId: '555', topicKey: '9', threadId: 9 }))

    // queued/statusMessageId survive the journal round trip.
    const loaded = new TurnRecoveryStore(path).list()
    expect(loaded.find(t => t.id === 'waiting')).toMatchObject({ queued: true, statusMessageId: 77 })

    const merged = mergeRecoveredTurns(loaded)
    expect(merged).toHaveLength(2)
    const topic = merged.find(m => m.turn.chatId === '123')!
    expect(topic.replaces).toEqual(['running', 'waiting'])
    expect(topic.staleStatusMessageIds).toEqual([77])
    expect(topic.turn.id).toBe('running')
    expect(topic.turn.queued).toBeUndefined()
    expect(topic.turn.replyTo).toBe(2000)
    expect(topic.turn.recoveryCount).toBe(1)
    expect(topic.turn.prompt.indexOf('prompt running')).toBe(0)
    expect(topic.turn.prompt).toContain('arrived while that turn was running')
    expect(topic.turn.prompt.indexOf('prompt waiting')).toBeGreaterThan(0)
    expect(merged.find(m => m.turn.chatId === '555')!.replaces).toEqual([])

    store.replace(topic.replaces, topic.turn)
    expect(new TurnRecoveryStore(path).list().map(t => t.id)).toEqual(['running', 'other-topic'])
  })

  test('a journal from the old strict queue resumes oldest-first as one turn', () => {
    const merged = mergeRecoveredTurns([at('c', 3000), at('a', 1000), at('b', 2000)])
    expect(merged).toHaveLength(1)
    const { prompt } = merged[0].turn
    expect(merged[0].turn.id).toBe('a')
    expect(prompt.indexOf('prompt a')).toBe(0)
    expect(prompt.indexOf('prompt b')).toBeLessThan(prompt.indexOf('prompt c'))
    expect(merged[0].turn.replyTo).toBe(3000)
  })

  test('a single plain turn is resumed untouched; a lone waiting batch keeps its prompt', () => {
    const plain = at('solo', 1000)
    expect(mergeRecoveredTurns([plain])).toEqual([{ turn: plain, replaces: [], staleStatusMessageIds: [] }])

    const [lone] = mergeRecoveredTurns([at('w', 1000, { queued: true, statusMessageId: 5 })])
    expect(lone.turn.prompt).toBe('prompt w')
    expect(lone.turn.queued).toBeUndefined()
    expect(lone.replaces).toEqual(['w'])
    expect(lone.staleStatusMessageIds).toEqual([5])
  })
})
