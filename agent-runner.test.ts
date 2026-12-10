import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getTopicContext,
  getTopicCwd,
  getTopicProvider,
  hasTopicSession,
  initAgentRunner,
  resetTopicSession,
  runAgentTurn,
  setTopicCwd,
  setTopicProvider,
  stopTopic,
} from './agent-runner'
import { buildQueuedAgentPrompt, type AgentInboundItem } from './agent-batch'
import { TopicTurnQueue } from './topic-queue'

let stateDir = ''
let projectDir = ''
let codexHome = ''
let claudeHome = ''

const CLAUDE_STREAM = [
  { type: 'system', subtype: 'init', session_id: 'S', model: 'claude-test' },
  {
    type: 'assistant',
    message: {
      model: 'claude-test',
      usage: { input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 20000, output_tokens: 3 },
    },
  },
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } },
  {
    type: 'result',
    subtype: 'success',
    result: 'hi',
    session_id: 'S',
    modelUsage: {
      'claude-hook-model': { inputTokens: 1, contextWindow: 200000 },
      'claude-test': { inputTokens: 10, cacheReadInputTokens: 20000, cacheCreationInputTokens: 5000, contextWindow: 1000000 },
    },
  },
]

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'telegram-agent-runner-'))
  projectDir = join(stateDir, 'project')
  codexHome = join(stateDir, 'codex-home')
  claudeHome = join(stateDir, 'claude-home')
  process.env.CODEX_HOME = codexHome
  process.env.CLAUDE_CONFIG_DIR = claudeHome

  const fakeCodex = join(stateDir, 'fake-codex.sh')
  writeFileSync(fakeCodex, '#!/bin/sh\nsleep 2\n', { mode: 0o700 })
  chmodSync(fakeCodex, 0o700)
  // Emits a canned stream-json transcript so context usage can be captured.
  const fakeClaude = join(stateDir, 'fake-claude.sh')
  const stream = join(stateDir, 'claude-stream.jsonl')
  writeFileSync(stream, CLAUDE_STREAM.map(o => JSON.stringify(o)).join('\n') + '\n')
  writeFileSync(fakeClaude, `#!/bin/sh\ncat "${stream}"\n`, { mode: 0o700 })
  chmodSync(fakeClaude, 0o700)

  initAgentRunner({
    stateDir,
    cwd: projectDir,
    defaultProvider: 'codex',
    claude: { bin: fakeClaude, model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: fakeCodex, model: 'codex-cfg' },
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

  expect(result.provider).toBe('codex')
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

test('setTopicCwd starts fresh sessions for both providers in that folder', () => {
  const other = join(stateDir, 'other')
  mkdirSync(other, { recursive: true })
  setTopicCwd('42', '9', other)
  const claude = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8'))['42:9']
  const codex = JSON.parse(readFileSync(join(stateDir, 'sessions-codex.json'), 'utf8'))['42:9']
  expect(claude.cwd).toBe(other)
  expect(codex.cwd).toBe(other)
  expect(claude.sessionId).not.toBe(codex.sessionId)
  expect(getTopicCwd('42', '9')).toBe(other)
  expect(hasTopicSession('42', '9')).toBe(true)
})

test('setTopicProvider persists the per-topic choice and reports resume state', () => {
  expect(getTopicProvider('42', '10')).toBe('codex')
  const r = setTopicProvider('42', '10', 'claude')
  expect(r.changed).toBe(true)
  expect(r.previous).toBe('codex')
  expect(r.resumes).toBe(false)
  expect(r.cwd).toBe(projectDir)
  expect(getTopicProvider('42', '10')).toBe('claude')
  expect(JSON.parse(readFileSync(join(stateDir, 'providers.json'), 'utf8'))['42:10']).toBe('claude')

  const again = setTopicProvider('42', '10', 'claude')
  expect(again.changed).toBe(false)

  // Switching runs the *next* turn on the new provider and records its usage.
})

test('a claude turn records context usage; /context shows both providers', async () => {
  setTopicProvider('42', '11', 'claude')
  const reply = await runAgentTurn('42', '11', 'hello', { onDelta: () => {} })
  expect(reply).toBe('hi')

  const entries = getTopicContext('42', '11')
  const claude = entries.find(e => e.provider === 'claude')!
  const codex = entries.find(e => e.provider === 'codex')!
  expect(claude.active).toBe(true)
  expect(claude.hasSession).toBe(true)
  expect(claude.model).toBe('claude-test')
  expect(claude.usage?.used).toBe(25010)
  expect(claude.usage?.window).toBe(1000000)
  expect(codex.active).toBe(false)
  expect(codex.hasSession).toBe(false)
  expect(codex.model).toBe('codex-cfg')

  // Switching back to codex resumes nothing (no session yet) but keeps claude's.
  const sw = setTopicProvider('42', '11', 'codex')
  expect(sw.resumes).toBe(false)
  expect(getTopicContext('42', '11').find(e => e.provider === 'claude')!.usage?.used).toBe(25010)
  const back = setTopicProvider('42', '11', 'claude')
  expect(back.resumes).toBe(true)
})

test('context of a pre-existing codex session is read cold from its rollout', () => {
  // Simulate a session persisted before usage tracking existed.
  const threadId = '01a09654-0000-7f90-9b0f-f9c2fc05855e'
  const day = join(codexHome, 'sessions', '2026', '09', '12')
  mkdirSync(day, { recursive: true })
  const rollout = join(day, `rollout-2026-09-12T18-55-04-${threadId}.jsonl`)
  writeFileSync(rollout, [
    JSON.stringify({ type: 'session_meta', payload: { id: threadId } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 90000, output_tokens: 900, total_tokens: 90900 },
          last_token_usage: { input_tokens: 40000, cached_input_tokens: 30000, output_tokens: 500, reasoning_output_tokens: 400, total_tokens: 40500 },
          model_context_window: 258400,
        },
      },
    }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }),
  ].join('\n') + '\n')
  const sessionsFile = join(stateDir, 'sessions-codex.json')
  const all = JSON.parse(readFileSync(sessionsFile, 'utf8'))
  all['42:12'] = { sessionId: threadId, cwd: projectDir, createdAt: 1, lastActivity: 1, started: true, fails: 0 }
  writeFileSync(sessionsFile, JSON.stringify(all))
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    defaultProvider: 'codex',
    claude: { bin: 'claude', permissionMode: 'auto' },
    codex: { bin: 'codex', model: 'codex-cfg' },
  })

  const codex = getTopicContext('42', '12').find(e => e.provider === 'codex')!
  expect(codex.hasSession).toBe(true)
  expect(codex.usage?.used).toBe(40100)
  expect(codex.usage?.window).toBe(258400)
  // Cached into sessions-codex.json so the next /context skips the file scan.
  expect(JSON.parse(readFileSync(sessionsFile, 'utf8'))['42:12'].usage.used).toBe(40100)
})

test('context of a pre-existing claude session is read cold from its transcript', () => {
  const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const proj = join(claudeHome, 'projects', projectDir.replace(/[^A-Za-z0-9-]/g, '-'))
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(proj, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-old', usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-sub', usage: { input_tokens: 99999 } } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'y' } }),
  ].join('\n') + '\n')
  const sessionsFile = join(stateDir, 'sessions.json')
  const all = JSON.parse(readFileSync(sessionsFile, 'utf8'))
  all['42:13'] = { sessionId, cwd: projectDir, createdAt: 1, lastActivity: 1, started: true, fails: 0 }
  writeFileSync(sessionsFile, JSON.stringify(all))
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    defaultProvider: 'codex',
    claude: { bin: 'claude', permissionMode: 'auto', contextWindow: 200000 },
    codex: { bin: 'codex' },
  })

  const claude = getTopicContext('42', '13').find(e => e.provider === 'claude')!
  expect(claude.usage?.used).toBe(1005)
  expect(claude.usage?.window).toBe(200000)
  expect(claude.model).toBe('claude-old')
})

test('codex retries a pre-tool CLI failure once and keeps the JSON error on final failure', async () => {
  const fake = join(stateDir, 'retry-codex.sh')
  const count = join(stateDir, 'retry-count')
  writeFileSync(fake, `#!/bin/sh
count=0
test -f "${count}" && count=$(cat "${count}")
count=$((count + 1))
printf '%s' "$count" > "${count}"
if test "$count" -eq 1; then
  printf '%s\\n' '{"type":"turn.failed","error":{"message":"network unavailable"}}'
  exit 1
fi
printf '%s\\n' '{"type":"thread.started","thread_id":"test-retry-thread"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"recovered"}}'
exit 0
`, { mode: 0o700 })
  chmodSync(fake, 0o700)
  const config = {
    stateDir, cwd: projectDir, defaultProvider: 'codex' as const,
    claude: { bin: 'claude', permissionMode: 'auto' },
    codex: { bin: fake, model: 'codex-cfg' },
    timeoutMs: 5_000, idleMs: 5_000,
  }
  try {
    initAgentRunner(config)
    expect(await runAgentTurn('42', 'retry', 'hello')).toBe('recovered')
    expect(readFileSync(count, 'utf8')).toBe('2')

    const toolCount = join(stateDir, 'tool-count')
    const toolFake = join(stateDir, 'tool-codex.sh')
    writeFileSync(toolFake, `#!/bin/sh
count=0
test -f "${toolCount}" && count=$(cat "${toolCount}")
printf '%s' "$((count + 1))" > "${toolCount}"
printf '%s\\n' '{"type":"item.started","item":{"type":"command_execution","command":"touch example"}}'
printf '%s\\n' '{"type":"turn.failed","error":{"message":"network unavailable"}}'
exit 1
`, { mode: 0o700 })
    chmodSync(toolFake, 0o700)
    initAgentRunner({ ...config, codex: { ...config.codex, bin: toolFake } })
    await expect(runAgentTurn('42', 'tool-fail', 'hello')).rejects.toThrow('network unavailable')
    expect(readFileSync(toolCount, 'utf8')).toBe('1')

    const capacityCount = join(stateDir, 'capacity-count')
    const capacityFake = join(stateDir, 'capacity-codex.sh')
    writeFileSync(capacityFake, `#!/bin/sh
count=0
test -f "${capacityCount}" && count=$(cat "${capacityCount}")
count=$((count + 1))
printf '%s' "$count" > "${capacityCount}"
if test "$count" -eq 1; then
  printf '%s\\n' '{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}'
  exit 1
fi
case " $* " in
  *' -m fallback-model '*) ;;
  *) exit 2 ;;
esac
printf '%s\\n' '{"type":"thread.started","thread_id":"test-capacity-thread"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"fallback worked"}}'
exit 0
`, { mode: 0o700 })
    chmodSync(capacityFake, 0o700)
    initAgentRunner({ ...config, codex: { ...config.codex, bin: capacityFake, fallbackModel: 'fallback-model' } })
    expect(await runAgentTurn('42', 'capacity', 'hello')).toBe('fallback worked')
    expect(readFileSync(capacityCount, 'utf8')).toBe('2')
  } finally {
    initAgentRunner({ ...config, codex: { ...config.codex, bin: join(stateDir, 'fake-codex.sh') } })
  }
}, 12_000)

// A provider that cannot even start (expired login, broken CLI, model at
// capacity) used to leave the topic mute — worst of all for a scheduled alert,
// which has nobody to retry it by hand.
test('a dead provider hands the turn to the other agent', async () => {
  const deadCodex = join(stateDir, 'dead-codex.sh')
  const deadCount = join(stateDir, 'dead-codex-count')
  writeFileSync(deadCodex, `#!/bin/sh
count=0
test -f "${deadCount}" && count=$(cat "${deadCount}")
printf '%s' "$((count + 1))" > "${deadCount}"
exit 1
`, { mode: 0o700 })
  chmodSync(deadCodex, 0o700)
  const config = {
    stateDir, cwd: projectDir, defaultProvider: 'codex' as const,
    claude: { bin: join(stateDir, 'fake-claude.sh'), model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: deadCodex, model: 'codex-cfg' },
    timeoutMs: 5_000, idleMs: 5_000,
  }
  try {
    initAgentRunner(config)
    const reply = await runAgentTurn('42', 'fallback', 'hello', { onDelta: () => {} })

    expect(reply).toContain('hi')
    expect(reply).toContain('codex не запустился')
    // Codex still gets its own pre-tool retry before the handover.
    expect(readFileSync(deadCount, 'utf8')).toBe('2')
    // The turn ran elsewhere; the topic's own /codex choice is untouched.
    expect(getTopicProvider('42', 'fallback')).toBe('codex')
    // The agent that answered is the one whose session was persisted.
    const claudeSessions = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8'))
    expect(claudeSessions['42:fallback'].started).toBe(true)

    // Both down: the error names each side, and a startup failure the CLI wrote
    // to stdout instead of stderr is still in there.
    const deadClaude = join(stateDir, 'dead-claude.sh')
    writeFileSync(deadClaude, `#!/bin/sh
printf '%s\\n' 'Invalid API key · Please run /login'
exit 1
`, { mode: 0o700 })
    chmodSync(deadClaude, 0o700)
    initAgentRunner({ ...config, claude: { ...config.claude, bin: deadClaude } })

    const err = await runAgentTurn('42', 'both-dead', 'hello', { onDelta: () => {} })
      .then(() => null, (e: Error) => e)
    expect(err?.message).toContain('оба агента не запустились')
    expect(err?.message).toContain('Please run /login')
  } finally {
    initAgentRunner({
      ...config,
      claude: { ...config.claude, bin: join(stateDir, 'fake-claude.sh') },
      codex: { ...config.codex, bin: join(stateDir, 'fake-codex.sh') },
    })
  }
}, 20_000)

// The guard: a turn that already ran a tool must never be replayed on the other
// agent, or an external side effect could happen twice.
test('a failure after a tool call is not handed to the other agent', async () => {
  const toolCodex = join(stateDir, 'tool-then-fail-codex.sh')
  const claudeCount = join(stateDir, 'guard-claude-count')
  writeFileSync(toolCodex, `#!/bin/sh
printf '%s\\n' '{"type":"item.started","item":{"type":"command_execution","command":"touch example"}}'
printf '%s\\n' '{"type":"turn.failed","error":{"message":"died mid-turn"}}'
exit 1
`, { mode: 0o700 })
  chmodSync(toolCodex, 0o700)
  const countingClaude = join(stateDir, 'counting-claude.sh')
  writeFileSync(countingClaude, `#!/bin/sh
count=0
test -f "${claudeCount}" && count=$(cat "${claudeCount}")
printf '%s' "$((count + 1))" > "${claudeCount}"
exit 1
`, { mode: 0o700 })
  chmodSync(countingClaude, 0o700)
  const config = {
    stateDir, cwd: projectDir, defaultProvider: 'codex' as const,
    claude: { bin: countingClaude, model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: toolCodex, model: 'codex-cfg' },
    timeoutMs: 5_000, idleMs: 5_000,
  }
  try {
    initAgentRunner(config)
    await expect(runAgentTurn('42', 'guard', 'hello', { onDelta: () => {} })).rejects.toThrow('died mid-turn')
    await Bun.sleep(200)
    expect(existsSync(claudeCount)).toBe(false)
  } finally {
    initAgentRunner({
      ...config,
      claude: { ...config.claude, bin: join(stateDir, 'fake-claude.sh') },
      codex: { ...config.codex, bin: join(stateDir, 'fake-codex.sh') },
    })
  }
}, 12_000)

// Opus streams hidden thinking as next to nothing until the block closes; a
// long think used to trip the idle cap and kill a healthy turn.
test('silence inside a thinking block does not trip the idle cap; silence outside does', async () => {
  const ev = (event: object) => `printf '%s\\n' '${JSON.stringify({ type: 'stream_event', event })}'`
  const thinkingClaude = join(stateDir, 'thinking-claude.sh')
  writeFileSync(thinkingClaude, `#!/bin/sh
${ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}
sleep 2.5
${ev({ type: 'content_block_stop', index: 0 })}
${ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'thought' } })}
printf '%s\\n' '{"type":"result","subtype":"success","result":"thought","session_id":"T"}'
`, { mode: 0o700 })
  chmodSync(thinkingClaude, 0o700)
  const wedgedClaude = join(stateDir, 'wedged-claude.sh')
  writeFileSync(wedgedClaude, `#!/bin/sh
${ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}
${ev({ type: 'content_block_stop', index: 0 })}
${ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Bash' } })}
${ev({ type: 'content_block_stop', index: 1 })}
sleep 3
`, { mode: 0o700 })
  chmodSync(wedgedClaude, 0o700)
  const config = {
    stateDir, cwd: projectDir, defaultProvider: 'claude' as const,
    claude: { bin: thinkingClaude, model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
    timeoutMs: 6_000, idleMs: 1_000,
  }
  try {
    initAgentRunner(config)
    expect(await runAgentTurn('42', 'think', 'hello', { onDelta: () => {} })).toBe('thought')

    initAgentRunner({ ...config, claude: { ...config.claude, bin: wedgedClaude } })
    const err = await runAgentTurn('42', 'wedged', 'hello', { onDelta: () => {} })
      .then(() => null, (e: Error) => e)
    expect(err?.message).toContain('claude failed (exit -2)')
    expect(err?.message).toContain('no output')
    // It ran a tool before wedging, so it must not be replayed on codex.
    expect(err?.message).not.toContain('оба агента')
  } finally {
    initAgentRunner({
      ...config,
      defaultProvider: 'codex',
      claude: { ...config.claude, bin: join(stateDir, 'fake-claude.sh') },
      idleMs: 5_000,
    })
  }
}, 15_000)

// API failures (session limit, safeguards, unknown model) come only as a
// synthetic assistant message plus an is_error result; stderr stays empty, so
// the reply used to be a bare "claude failed (exit 1)".
test('a claude API error surfaces its reason instead of a bare exit code', async () => {
  const failingClaude = (name: string, events: object[]) => {
    const stream = join(stateDir, `${name}.jsonl`)
    writeFileSync(stream, events.map(o => JSON.stringify(o)).join('\n') + '\n')
    const bin = join(stateDir, `${name}.sh`)
    writeFileSync(bin, `#!/bin/sh\ncat "${stream}"\nexit 1\n`, { mode: 0o700 })
    chmodSync(bin, 0o700)
    return bin
  }
  const limit = "You've hit your session limit · resets 7pm (Europe/Moscow)"
  const limitClaude = failingClaude('limit-claude', [
    { type: 'system', subtype: 'init', session_id: 'L', model: 'claude-test' },
    {
      type: 'assistant',
      error: 'rate_limit',
      message: { model: '<synthetic>', content: [{ type: 'text', text: limit }], usage: { input_tokens: 0, output_tokens: 0 } },
    },
    { type: 'result', subtype: 'success', is_error: true, result: limit, session_id: 'L' },
  ])
  const abortedClaude = failingClaude('aborted-claude', [
    { type: 'system', subtype: 'init', session_id: 'A', model: 'claude-test' },
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Tool permission stream closed'], session_id: 'A' },
  ])
  const config = {
    stateDir, cwd: projectDir, defaultProvider: 'claude' as const,
    claude: { bin: limitClaude, model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
    timeoutMs: 5_000, idleMs: 5_000,
  }
  const failure = (key: string) =>
    runAgentTurn('42', key, 'hello', { onDelta: () => {} }).then(() => null, (e: Error) => e)
  try {
    initAgentRunner(config)
    const limited = await failure('api-limit')
    expect(limited?.message).toContain('claude failed (exit 1)')
    expect(limited?.message).toContain(limit)

    initAgentRunner({ ...config, claude: { ...config.claude, bin: abortedClaude } })
    expect((await failure('api-aborted'))?.message).toContain('Tool permission stream closed')
  } finally {
    initAgentRunner({
      ...config,
      defaultProvider: 'codex',
      claude: { ...config.claude, bin: join(stateDir, 'fake-claude.sh') },
    })
  }
}, 20_000)

test('a chat with its own default folder starts every new topic there; /cd still wins', () => {
  const guest = join(stateDir, 'guest-project')
  mkdirSync(guest, { recursive: true })
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    chatCwd: { '111111': guest },
    defaultProvider: 'claude',
    claude: { bin: '/bin/true', model: 'm', permissionMode: 'auto' },
    codex: { bin: '/bin/true', model: 'm' },
  })
  expect(getTopicCwd('111111', '77')).toBe(guest)
  expect(getTopicCwd('111111', undefined)).toBe(guest)
  expect(getTopicCwd('222222', '77')).toBe(projectDir)
  const other = join(stateDir, 'other-guest')
  mkdirSync(other, { recursive: true })
  setTopicCwd('111111', '78', other)
  expect(getTopicCwd('111111', '78')).toBe(other)
})

// ---- One turn at a time per topic: queue, interrupt, stop ------------------

/** Fake `claude -p --output-format json`: counts runs, keeps each run's stdin
 *  and argv; the first run is slow, the following ones answer at once. */
function countingClaude(name: string, firstRunSeconds: number) {
  const dir = join(stateDir, name)
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, 'claude.sh')
  writeFileSync(bin, `#!/bin/sh
dir="${dir}"
n=$(cat "$dir/count" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$dir/count"
cat > "$dir/stdin-$n.txt"
printf '%s\\n' "$@" > "$dir/argv-$n.txt"
if [ "$n" -eq 1 ]; then sleep ${firstRunSeconds} </dev/null >/dev/null 2>&1; fi
printf '%s\\n' "{\\"result\\":\\"answer $n\\",\\"session_id\\":\\"${name}-session\\"}"
`, { mode: 0o700 })
  chmodSync(bin, 0o700)
  return {
    bin,
    runs: () => (existsSync(join(dir, 'count')) ? Number(readFileSync(join(dir, 'count'), 'utf8')) : 0),
    stdin: (n: number) => readFileSync(join(dir, `stdin-${n}.txt`), 'utf8'),
    argv: (n: number) => readFileSync(join(dir, `argv-${n}.txt`), 'utf8'),
  }
}

function useClaude(bin: string) {
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    defaultProvider: 'claude',
    claude: { bin, permissionMode: 'auto' },
    codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
    timeoutMs: 15_000,
    idleMs: 15_000,
  })
}

function restoreDefaultAgents() {
  initAgentRunner({
    stateDir,
    cwd: projectDir,
    defaultProvider: 'codex',
    claude: { bin: join(stateDir, 'fake-claude.sh'), model: 'claude-cfg', permissionMode: 'auto' },
    codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
    timeoutMs: 5_000,
    idleMs: 5_000,
  })
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await Bun.sleep(25)
  }
}

type QueueJob = { items: AgentInboundItem[]; prompt: string }

function message(thread: string, n: number, text: string): QueueJob {
  const it: AgentInboundItem = {
    chat_id: '42', threadId: undefined, tkey: thread, messageId: n, user: '@owner', user_id: '1',
    ts: `2026-12-03T19:00:0${n}.000Z`, text, attachments: [], attachmentDownloads: [],
  }
  return { items: [it], prompt: text }
}

/** The daemon's wiring in miniature: every job is one runAgentTurn, replies
 *  are collected; Telegram status calls only record the interrupt token. */
function topicQueue(thread: string) {
  const replies: string[] = []
  const tokens: string[] = []
  const queue = new TopicTurnQueue<QueueJob>({
    run: async (job, signal) => { replies.push(await runAgentTurn('42', thread, job.prompt, { signal })) },
    enqueue: (waiting, arrived) => {
      const items = [...(waiting?.items ?? []), ...arrived.items]
      return { items, prompt: buildQueuedAgentPrompt(items) }
    },
    count: job => job.items.length,
    saveWaiting: () => {},
    dropWaiting: () => {},
    sendStatus: async (_job, _text, token) => { tokens.push(token); return 1 },
    editStatus: async () => {},
    deleteStatus: async () => {},
    log: () => {},
  }, { editEveryMs: 10 })
  return { queue, replies, tokens, key: `42:${thread}` }
}

test('N messages during a turn cost exactly one more agent run and get one reply', async () => {
  const cli = countingClaude('coalesce', 1.5)
  try {
    useClaude(cli.bin)
    const { queue, replies, key } = topicQueue('coalesce')
    queue.submit(key, message('coalesce', 1, 'first request'))
    await waitFor(() => cli.runs() === 1)
    queue.submit(key, message('coalesce', 2, 'second'))
    queue.submit(key, message('coalesce', 3, 'third'))
    queue.submit(key, message('coalesce', 4, 'fourth'))

    await waitFor(() => replies.length === 2)
    await Bun.sleep(300)
    expect(cli.runs()).toBe(2)
    expect(replies).toEqual(['answer 1', 'answer 2'])
    const batch = cli.stdin(2)
    expect(batch).toContain('3 new Telegram messages arrived')
    for (const text of ['second', 'third', 'fourth']) expect(batch).toContain(text)
    expect(batch).not.toContain('first request')
  } finally {
    restoreDefaultAgents()
  }
}, 15_000)

test('"Прервать и ответить" stops the running turn and answers the waiting batch at once', async () => {
  const cli = countingClaude('interrupt', 8)
  try {
    useClaude(cli.bin)
    const { queue, replies, tokens, key } = topicQueue('interrupt')
    queue.submit(key, message('interrupt', 1, 'long job'))
    await waitFor(() => cli.runs() === 1)
    queue.submit(key, message('interrupt', 2, 'new question'))
    await waitFor(() => tokens.length === 1)

    const started = Date.now()
    expect(queue.interrupt(tokens[0])).toBe(true)
    await waitFor(() => replies.length === 2, 5_000)

    expect(Date.now() - started).toBeLessThan(4_000) // did not wait for the 8 s turn
    expect(replies).toEqual(['⏹ Остановлено.', 'answer 2'])
    expect(cli.runs()).toBe(2)
    expect(cli.stdin(2)).toContain('new question')
  } finally {
    restoreDefaultAgents()
  }
}, 15_000)

test('⏹ Стоп stops the running turn and the waiting batch never runs', async () => {
  const cli = countingClaude('stop', 8)
  try {
    useClaude(cli.bin)
    const { queue, replies, key } = topicQueue('stop')
    queue.submit(key, message('stop', 1, 'long job'))
    await waitFor(() => cli.runs() === 1)
    queue.submit(key, message('stop', 2, 'queued'))

    // The daemon's ⏹ handler: stop the child, then the queue.
    expect(stopTopic('42', 'stop')).toBe(true)
    expect(queue.stop(key, n => `cancelled ${n}`)).toEqual({ stoppedTurn: true, cancelledMessages: 1 })
    await waitFor(() => replies.length === 1, 5_000)
    await Bun.sleep(500)

    expect(replies).toEqual(['⏹ Остановлено.'])
    expect(cli.runs()).toBe(1)
    expect(queue.isBusy(key)).toBe(false)
  } finally {
    restoreDefaultAgents()
  }
}, 15_000)

test('a turn aborted before it starts never runs the agent; other turns are unaffected', async () => {
  const cli = countingClaude('pre-abort', 0)
  try {
    useClaude(cli.bin)
    const abort = new AbortController()
    abort.abort()
    expect(await runAgentTurn('42', 'pre-abort', 'never', { signal: abort.signal })).toBe('⏹ Остановлено.')
    expect(cli.runs()).toBe(0)
    expect(await runAgentTurn('42', 'pre-abort', 'runs')).toBe('answer 1')
  } finally {
    restoreDefaultAgents()
  }
}, 10_000)

test('both agents are told not to hold a turn open waiting for CI or a deploy', async () => {
  const rule = [
    'new messages from the user wait until it ends',
    'for more than about 3 minutes',
    'end the turn, and check on it at the next message',
    'only when the user explicitly asked you to wait',
    'or in a scheduled run (<scheduled-task>), which has no next message',
  ]
  const cli = countingClaude('rule-claude', 0)
  const codexStdin = join(stateDir, 'rule-codex-stdin.txt')
  const codex = join(stateDir, 'rule-codex.sh')
  writeFileSync(codex, `#!/bin/sh
cat > "${codexStdin}"
printf '%s\\n' '{"type":"thread.started","thread_id":"rule-thread"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
`, { mode: 0o700 })
  chmodSync(codex, 0o700)
  try {
    useClaude(cli.bin)
    expect(await runAgentTurn('42', 'rule-claude', 'hello')).toBe('answer 1')
    const argv = cli.argv(1)
    expect(argv).toContain('--append-system-prompt')
    for (const part of rule) expect(argv).toContain(part)

    initAgentRunner({
      stateDir, cwd: projectDir, defaultProvider: 'codex',
      claude: { bin: cli.bin, permissionMode: 'auto' },
      codex: { bin: codex, model: 'codex-cfg' },
      timeoutMs: 5_000, idleMs: 5_000,
    })
    expect(await runAgentTurn('42', 'rule-codex', 'hello')).toBe('ok')
    for (const part of rule) expect(readFileSync(codexStdin, 'utf8')).toContain(part)
  } finally {
    restoreDefaultAgents()
  }
}, 10_000)

test('antigravity streams deltas, reports tools, records last-step context usage, and resumes by conversation_id', async () => {
  const dir = join(stateDir, 'agy-stream')
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, 'fake-agy.sh')
  writeFileSync(bin, `#!/bin/sh
dir="${dir}"
n=$(cat "$dir/count" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$dir/count"
printf '%s\\n' "$@" > "$dir/argv-$n.txt"
printf '%s\\n' '{"event":"init","conversation_id":"agy-conv-1","init":{"model":"Gemini 4 Neon (High)","cwd":"${projectDir}","permission_mode":"always-proceed"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":11437,"output_tokens":77,"thinking_tokens":34,"cache_read_tokens":0,"total_tokens":11514}}}'
printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-conv-1","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"lo!\\n","usage":{"input_tokens":2162,"output_tokens":15,"thinking_tokens":13,"cache_read_tokens":9388,"total_tokens":2177}}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"agy-conv-1","status":"SUCCESS","response":"Hello!\\n","num_turns":1,"usage":{"input_tokens":13599,"output_tokens":92,"thinking_tokens":47,"cache_read_tokens":9388,"total_tokens":13691}}}'
`, { mode: 0o700 })
  chmodSync(bin, 0o700)
  try {
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'codex',
      claude: { bin: join(stateDir, 'fake-claude.sh'), model: 'claude-cfg', permissionMode: 'auto' },
      codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
      agy: { bin, model: 'Gemini 4 Neon (High)', effort: 'high', contextWindow: 1_000_000 },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })

    const sw = setTopicProvider('42', 'agy-1', 'agy')
    expect(sw.changed).toBe(true)
    expect(sw.resumes).toBe(false)
    expect(getTopicProvider('42', 'agy-1')).toBe('agy')

    const deltas: string[] = []
    const statuses: string[] = []
    const reply1 = await runAgentTurn('42', 'agy-1', 'first message', {
      onDelta: s => deltas.push(s),
      onStatus: s => statuses.push(s),
      requestTopicTitle: true,
      developerInstruction: 'SCHEDULER_RULE',
    })
    expect(reply1).toBe('Hello!')
    expect(deltas).toEqual(['Hel', 'Hello!\n'])
    expect(statuses).toContain('💭 думаю…')
    expect(statuses).toContain('⚙️ run_command…')

    const argv1 = readFileSync(join(dir, 'argv-1.txt'), 'utf8')
    expect(argv1).toContain('--output-format\nstream-json')
    expect(argv1).toContain('--model\nGemini 4 Neon (High)')
    expect(argv1).toContain('--effort\nhigh')
    expect(argv1).toContain('--dangerously-skip-permissions')
    expect(argv1).not.toContain('--conversation')
    expect(argv1).toContain('SCHEDULER_RULE')
    expect(argv1).toContain('for more than about 3 minutes')
    expect(argv1).toContain('Telegram message:\nfirst message')

    const ctx = getTopicContext('42', 'agy-1').find(e => e.provider === 'agy')!
    expect(ctx.active).toBe(true)
    expect(ctx.hasSession).toBe(true)
    expect(ctx.model).toBe('Gemini 4 Neon (High)')
    // Uses the LAST agent_response step's input_tokens + cache_read_tokens (2162 + 9388), not cumulative result.usage.
    expect(ctx.usage?.used).toBe(11550)
    expect(ctx.usage?.window).toBe(1_000_000)

    // Re-init simulates daemon restart: provider choice and conversation_id survive on disk.
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'codex',
      claude: { bin: join(stateDir, 'fake-claude.sh'), model: 'claude-cfg', permissionMode: 'auto' },
      codex: { bin: join(stateDir, 'fake-codex.sh'), model: 'codex-cfg' },
      agy: { bin, model: 'Gemini 4 Neon (High)', effort: 'high', contextWindow: 1_000_000 },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })
    expect(getTopicProvider('42', 'agy-1')).toBe('agy')

    // Second turn resumes the persisted conversation_id.
    const reply2 = await runAgentTurn('42', 'agy-1', '-dash prompt')
    expect(reply2).toBe('Hello!')
    const argv2 = readFileSync(join(dir, 'argv-2.txt'), 'utf8')
    expect(argv2).toContain('--conversation\nagy-conv-1')
    expect(argv2).toContain('Telegram message:\n-dash prompt')

    // Switching away and back preserves the Antigravity session.
    expect(setTopicProvider('42', 'agy-1', 'claude').resumes).toBe(false)
    expect(setTopicProvider('42', 'agy-1', 'agy').resumes).toBe(true)
  } finally {
    restoreDefaultAgents()
  }
}, 10_000)

test('antigravity surfaces errors without falling back to claude or codex, and supports mode/sandbox overrides', async () => {
  const dir = join(stateDir, 'agy-err')
  mkdirSync(dir, { recursive: true })
  const badAgy = join(dir, 'bad-agy.sh')
  writeFileSync(badAgy, `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/argv.txt"
printf '%s\\n' 'error: invalid model selection'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"invalid model selection","finished_reason":"error"}}'
exit 1
`, { mode: 0o700 })
  chmodSync(badAgy, 0o700)

  const claudeMarker = join(dir, 'claude-called')
  const countingClaudeBin = join(dir, 'counting-claude.sh')
  writeFileSync(countingClaudeBin, `#!/bin/sh
printf '1' > "${claudeMarker}"
exit 1
`, { mode: 0o700 })
  chmodSync(countingClaudeBin, 0o700)

  const codexMarker = join(dir, 'codex-called')
  const countingCodexBin = join(dir, 'counting-codex.sh')
  writeFileSync(countingCodexBin, `#!/bin/sh
printf '1' > "${codexMarker}"
exit 1
`, { mode: 0o700 })
  chmodSync(countingCodexBin, 0o700)

  const agyMarker = join(dir, 'agy-called')
  const countingAgyBin = join(dir, 'counting-agy.sh')
  writeFileSync(countingAgyBin, `#!/bin/sh
printf '1' > "${agyMarker}"
exit 1
`, { mode: 0o700 })
  chmodSync(countingAgyBin, 0o700)

  const partialErrAgy = join(dir, 'partial-err-agy.sh')
  writeFileSync(partialErrAgy, `#!/bin/sh
printf '%s\\n' '{"event":"init","conversation_id":"agy-partial-1"}'
printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"agy-partial-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"half"}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"agy-partial-1","status":"ERROR","response":"half","error":"stream broken","finished_reason":"error"}}'
exit 0
`, { mode: 0o700 })
  chmodSync(partialErrAgy, 0o700)

  const noConvAgy = join(dir, 'no-conv-agy.sh')
  writeFileSync(noConvAgy, `#!/bin/sh
printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"SUCCESS","response":"orphan"}}'
exit 0
`, { mode: 0o700 })
  chmodSync(noConvAgy, 0o700)

  try {
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'agy',
      claude: { bin: countingClaudeBin, permissionMode: 'auto' },
      codex: { bin: countingCodexBin },
      agy: { bin: badAgy, mode: 'auto', dangerousBypass: false, sandbox: true },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })
    const err = await runAgentTurn('42', 'agy-fail', 'hi', { onDelta: () => {} })
      .then(() => null, (e: Error) => e)
    expect(err?.message).toContain('agy failed (exit 1)')
    expect(err?.message).toContain('invalid model selection')
    expect(err?.message).not.toContain('оба агента')
    expect(existsSync(claudeMarker)).toBe(false)
    expect(existsSync(codexMarker)).toBe(false)

    const argv = readFileSync(join(dir, 'argv.txt'), 'utf8')
    expect(argv).toContain('--mode\nauto')
    expect(argv).toContain('--sandbox')
    expect(argv).not.toContain('--dangerously-skip-permissions')

    // Reverse check: when both claude and codex fail, agy is never invoked as fallback.
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'claude',
      claude: { bin: countingClaudeBin, permissionMode: 'auto' },
      codex: { bin: countingCodexBin },
      agy: { bin: countingAgyBin },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })
    const bothDead = await runAgentTurn('42', 'agy-no-reverse-fallback', 'hi', { onDelta: () => {} })
      .then(() => null, (e: Error) => e)
    expect(bothDead?.message).toContain('оба агента не запустились')
    expect(existsSync(agyMarker)).toBe(false)

    // status: ERROR with exit 0 and partial text still surfaces as a failure.
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'agy',
      claude: { bin: countingClaudeBin, permissionMode: 'auto' },
      codex: { bin: countingCodexBin },
      agy: { bin: partialErrAgy },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })
    const partialErr = await runAgentTurn('42', 'agy-partial-err', 'hi', { onDelta: () => {} })
      .then(() => null, (e: Error) => e)
    expect(partialErr?.message).toContain('stream broken')

    // Missing conversation_id on a new session fails cleanly and drops the unstarted session.
    initAgentRunner({
      stateDir,
      cwd: projectDir,
      defaultProvider: 'agy',
      claude: { bin: countingClaudeBin, permissionMode: 'auto' },
      codex: { bin: countingCodexBin },
      agy: { bin: noConvAgy, dangerousBypass: true },
      timeoutMs: 5_000,
      idleMs: 5_000,
    })
    const missingId = await runAgentTurn('42', 'agy-no-id', 'hi')
      .then(() => null, (e: Error) => e)
    expect(missingId?.message).toContain('agy did not return a conversation_id')
  } finally {
    restoreDefaultAgents()
  }
}, 10_000)
