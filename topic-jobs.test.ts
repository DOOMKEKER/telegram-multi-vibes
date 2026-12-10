import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentInboundItem } from './agent-batch'
import { INTERRUPTED_NOTE, enqueueTopicJob, planRecovery, startedTurn, type TopicJob } from './topic-jobs'
import { TurnRecoveryStore, type RecoverableTurn } from './turn-recovery'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function journalPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-topic-jobs-'))
  dirs.push(dir)
  return join(dir, 'active-turns.json')
}

function item(messageId: number, text: string): AgentInboundItem {
  return {
    chat_id: '1', threadId: 7, tkey: '7', messageId, user: '@owner', user_id: '1',
    ts: `2026-12-03T20:0${messageId}:00.000Z`, text, attachments: [], attachmentDownloads: [],
  }
}

function job(id: string, messageId: number, text: string, extra: Partial<TopicJob> = {}): TopicJob {
  return {
    turn: {
      id, chatId: '1', threadId: 7, topicKey: '7', replyTo: messageId, prompt: text,
      titleSource: text, requestTopicTitle: false, createdAt: messageId, recoveryCount: 0,
    },
    items: [item(messageId, text)],
    shouldRenameTopic: false,
    recovered: false,
    ...extra,
  }
}

test('batches arriving during a turn fold into one waiting job answering the latest message', () => {
  const first = enqueueTopicJob(undefined, job('w', 1, 'проверь CI'))
  const merged = enqueueTopicJob(first, job('x', 2, 'и деплой', { shouldRenameTopic: true }))
  const all = enqueueTopicJob(merged, job('y', 3, 'и логи'))

  expect(all.turn.id).toBe('w') // the journal entry of the waiting batch keeps its id
  expect(all.items.map(i => i.text)).toEqual(['проверь CI', 'и деплой', 'и логи'])
  expect(all.turn.replyTo).toBe(3)
  expect(all.turn.prompt).toStartWith('While you were working on your previous turn, 3 new Telegram messages')
  for (const text of ['проверь CI', 'и деплой', 'и логи']) expect(all.turn.prompt).toContain(text)
  expect(all.turn.titleSource).toBe('проверь CI\nи деплой\nи логи')
  expect(all.shouldRenameTopic).toBe(true)
  expect(all.turn.queued).toBeUndefined() // only the journal write marks it queued
})

test('a recovered request merged with new messages is kept once, ahead of them', () => {
  const recovered = job('r', 1, '', { items: [], recovered: true, lead: 'RECOVERED REQUEST' })
  const once = enqueueTopicJob(recovered, job('a', 2, 'first new'))
  const twice = enqueueTopicJob(once, job('b', 3, 'second new'))
  expect(twice.turn.prompt.indexOf('RECOVERED REQUEST')).toBe(0)
  expect(twice.turn.prompt.split('RECOVERED REQUEST')).toHaveLength(2)
  expect(twice.turn.prompt.split('first new')).toHaveLength(2)
  expect(twice.recovered).toBe(true)
})

test('after "Прервать и ответить" the agent is told its previous turn was cut short', () => {
  const waiting = enqueueTopicJob(undefined, job('w', 1, 'new question'))
  expect(startedTurn(waiting, true).prompt).toStartWith(INTERRUPTED_NOTE)
  expect(startedTurn(waiting, true).prompt).toContain('new question')
  expect(startedTurn(waiting, false).prompt).toBe(waiting.turn.prompt)
})

test('a restart resumes each topic once; finishing that turn leaves nothing for a second reply', () => {
  const path = journalPath()
  const store = new TurnRecoveryStore(path)
  const t = (id: string, createdAt: number, extra: Partial<RecoverableTurn> = {}): RecoverableTurn => ({
    id, chatId: '1', threadId: 7, topicKey: '7', replyTo: createdAt, prompt: `prompt ${id}`,
    titleSource: '', requestTopicTitle: false, createdAt, recoveryCount: 0, ...extra,
  })
  store.put(t('running', 1))
  store.put(t('waiting', 2, { queued: true, statusMessageId: 55 }))
  store.put(t('done-thrice', 3, { chatId: '2', topicKey: '9', threadId: 9, recoveryCount: 3 }))

  const plan = planRecovery(store)
  expect(plan.jobs).toHaveLength(1)
  expect(plan.jobs[0].recovered).toBe(true)
  expect(plan.jobs[0].staleStatusMessageIds).toEqual([55])
  expect(plan.jobs[0].turn.recoveryCount).toBe(1)
  expect(plan.jobs[0].lead).toBe(plan.jobs[0].turn.prompt)
  expect(plan.givenUp.map(g => g.turn.id)).toEqual(['done-thrice'])
  // The journal now holds exactly the one merged turn...
  expect(new TurnRecoveryStore(path).list().map(e => e.id)).toEqual(['running'])
  // ...so when it finishes (executeRecoverableTurn removes it) nothing is left.
  store.remove(plan.jobs[0].turn.id)
  expect(new TurnRecoveryStore(path).list()).toEqual([])
})
