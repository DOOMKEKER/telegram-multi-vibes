import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TurnRecoveryStore, type RecoverableTurn } from './turn-recovery'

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

