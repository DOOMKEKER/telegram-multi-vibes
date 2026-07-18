import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  initAgentRunner,
  resetTopicSession,
  runAgentTurn,
  setTopicCwd,
} from './agent-runner'

let stateDir = ''
let projectDir = ''

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'telegram-agent-runner-'))
  projectDir = join(stateDir, 'project')
  const fakeAgent = join(stateDir, 'fake-codex.sh')
  writeFileSync(fakeAgent, '#!/bin/sh\nsleep 2\n', { mode: 0o700 })
  chmodSync(fakeAgent, 0o700)
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    provider: 'codex',
    agentBin: fakeAgent,
    permissionMode: 'auto',
    timeoutMs: 5_000,
    idleMs: 5_000,
  })
})

afterAll(() => {
  rmSync(stateDir, { recursive: true, force: true })
})

test('resetTopicSession keeps cwd and replaces the persisted session', () => {
  setTopicCwd('42', '7', projectDir)
  const path = join(stateDir, 'sessions-codex.json')
  const before = JSON.parse(readFileSync(path, 'utf8'))['42:7']

  const result = resetTopicSession('42', '7')
  const after = JSON.parse(readFileSync(path, 'utf8'))['42:7']

  expect(result.cwd).toBe(projectDir)
  expect(after.cwd).toBe(projectDir)
  expect(after.sessionId).not.toBe(before.sessionId)
  expect(after.started).toBe(false)
})

test('resetTopicSession invalidates running and queued turns', async () => {
  setTopicCwd('42', '8', projectDir)
  const running = runAgentTurn('42', '8', 'first')
  const queued = runAgentTurn('42', '8', 'second')
  await Bun.sleep(50)

  const result = resetTopicSession('42', '8')

  expect(result.stoppedActiveTurn).toBe(true)
  expect(await running).toBe('⏹ Остановлено.')
  expect(await queued).toBe('⏹ Остановлено.')
})
