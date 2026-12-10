#!/usr/bin/env bun
/**
 * Multi-session AgentRunner (Phase 1).
 *
 * One CLI agent per Telegram topic. On each inbound message the daemon hands the
 * (chat_id, thread_id) + text to runAgentTurn(); we look up (or create) the
 * topic's session and run the locally-authenticated CLI, feeding the message as
 * the prompt and returning the final text. Turns within one topic are serialized
 * (a per-topic promise chain); topics run in parallel.
 *
 * Each topic picks its provider (Claude Code, Codex, or Antigravity) via
 * /claude, /codex, and /agy; the choice is persisted to providers.json and each
 * provider keeps its own topic -> session-id map (sessions.json /
 * sessions-codex.json / sessions-agy.json), so switching back and forth resumes
 * the respective agent's context. Topics reattach to their agent after a daemon
 * restart.
 *
 * After every turn the runner records how full the agent's context window is
 * (see ContextUsage) so the daemon can answer /context without a model call.
 *
 * Phase 1 is intentionally "cold" (a fresh `claude -p` per message). See
 * docs/DESIGN-multisession.md for the warm-session upgrade path.
 */

import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { TOPIC_TITLE_DEVELOPER_INSTRUCTION } from './topic-title'

export type AgentProvider = 'claude' | 'codex' | 'agy'
export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude', 'codex', 'agy']

export type ClaudeConfig = {
  bin: string
  model?: string
  permissionMode: string
  /** Fallback context window when the CLI did not report one. */
  contextWindow?: number
}

export type CodexConfig = {
  bin: string
  model?: string
  fallbackModel?: string
  reasoningEffort?: string
  profile?: string
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  dangerousBypass?: boolean
  /** Fallback context window when the rollout did not report one. */
  contextWindow?: number
}

export type AgyConfig = {
  bin: string
  model?: string
  effort?: string
  mode?: 'accept-edits' | 'auto' | 'plan'
  dangerousBypass?: boolean
  sandbox?: boolean
  /** Fallback context window when the CLI did not report one. */
  contextWindow?: number
}

export type AgentConfig = {
  stateDir: string
  cwd: string
  /** Default folder per chat (DM chat id = user id), e.g. a guest whose topics all
   *  belong to one project. A topic's own /cd still wins. */
  chatCwd?: Record<string, string>
  /** Provider for topics that never ran /claude, /codex, or /agy. */
  defaultProvider: AgentProvider
  claude: ClaudeConfig
  codex: CodexConfig
  agy?: AgyConfig
  /** Hard backstop on a single agent turn before the child is killed. */
  timeoutMs?: number
  /** Idle cap: kill only after this long with NO output. Resets on every chunk,
   *  so a turn that keeps streaming (thinking/text/tools) is never killed for
   *  "thinking too long" — only a genuinely wedged process trips it. Claude's
   *  hidden thinking is silent, so the cap is suspended inside a thinking block
   *  (timeoutMs still applies). */
  idleMs?: number
  /** Wrap the agent in macOS sandbox-exec, confining writes to its cwd. */
  sandbox?: boolean
}

/** How full a session's context window is after its last model call. */
export type ContextUsage = {
  /** Tokens occupying the context window (prompt + cache + last output). */
  used: number
  /** Model context window size; 0 when unknown. */
  window: number
  /** Model id as reported by the CLI, when known. */
  model?: string
  at: number
}

type SessionRec = {
  sessionId: string
  cwd: string
  createdAt: number
  lastActivity: number
  /** false until the first successful run (decides new session vs resume). */
  started: boolean
  /** consecutive failed turns; resets the session after a couple in a row. */
  fails?: number
  usage?: ContextUsage
}

const APPEND_SYSTEM_PROMPT =
  'You are replying to a user inside a Telegram chat (not a terminal). Keep replies ' +
  'short and conversational. Telegram renders only light Markdown — bold, italic, ' +
  'inline code, fenced ``` code blocks, links, and simple bullet lists. Do NOT use ' +
  'Markdown tables, ASCII tables, or long ATX headings (#) — they do not render well. ' +
  'The user sees only your final message; your tool calls and intermediate steps are ' +
  'not shown to them. While your turn runs, new messages from the user wait until it ' +
  'ends, so do not hold the turn open waiting for an external process (CI, a deploy, ' +
  'a build, a long command) for more than about 3 minutes: say briefly what you started ' +
  'and how to check it, end the turn, and check on it at the next message. Wait longer ' +
  'only when the user explicitly asked you to wait for it, or in a scheduled run ' +
  '(<scheduled-task>), which has no next message: finish the task there.'

type AgentTurnOpts = {
  onDelta?: (accumulated: string) => void
  onStatus?: (status: string) => void
  /** Ask the first turn to prepend a hidden semantic Telegram-topic title. */
  requestTopicTitle?: boolean
  /** Per-turn daemon instruction, e.g. the scheduler control protocol/context. */
  developerInstruction?: string
  /** Stops THIS turn only, like ⏹ Stop: a turn that has not started yet never
   *  starts, a running CLI is killed, the fallback to the other agent is
   *  skipped. Other turns queued in the topic are not affected. */
  signal?: AbortSignal
}

type ResolvedAgentConfig = Omit<AgentConfig, 'agy'> & { agy: AgyConfig }

let cfg: ResolvedAgentConfig
const sessionFiles: Record<AgentProvider, string> = { claude: '', codex: '', agy: '' }
const sessions: Record<AgentProvider, Map<string, SessionRec>> = {
  claude: new Map(),
  codex: new Map(),
  agy: new Map(),
}
let PROVIDERS_FILE = ''
const topicProviders = new Map<string, AgentProvider>()
const queues = new Map<string, Promise<unknown>>()
const generations = new Map<string, number>()
const activeChildren = new Set<ChildProcess>()
const running = new Map<string, ChildProcess>() // topic key -> current in-flight child
const stopped = new Set<string>() // topics the user asked to stop mid-turn

/** Kill all in-flight agent subprocesses. Called on daemon shutdown so a restart
 *  never orphans CLI children that would keep resuming a session and
 *  collide with the next daemon's turns on the same topic. */
export function killAllAgents(): void {
  for (const c of activeChildren) {
    try { c.kill('SIGKILL') } catch {}
  }
  activeChildren.clear()
}

/** Stop the in-flight agent turn for a topic (user pressed ⏹ Stop). Marks it as
 *  a deliberate stop so the turn ends with a "stopped" notice, not an error. */
export function stopTopic(chatId: string, threadId: string | undefined): boolean {
  return stopKey(topicKey(chatId, threadId))
}

function stopKey(key: string): boolean {
  const c = running.get(key)
  if (!c) return false
  stopped.add(key)
  try { c.kill('SIGKILL') } catch {}
  return true
}

/** Forget a topic's persisted sessions (all providers) and its provider
 *  choice after stopping any in-flight turn. */
export function removeTopicSession(chatId: string, threadId: string | undefined): void {
  const key = topicKey(chatId, threadId)
  bumpTopicGeneration(key)
  stopTopic(chatId, threadId)
  for (const p of AGENT_PROVIDERS) sessions[p].delete(key)
  topicProviders.delete(key)
  queues.delete(key)
  saveSessions()
  saveProviders()
}

export type ResetTopicSessionResult = {
  provider: AgentProvider
  cwd: string
  hadContext: boolean
  stoppedActiveTurn: boolean
}

/** Start a fresh CLI context for the topic's ACTIVE provider while retaining
 *  its working folder. The other provider's session is left untouched. */
export function resetTopicSession(
  chatId: string,
  threadId: string | undefined,
): ResetTopicSessionResult {
  const key = topicKey(chatId, threadId)
  const provider = providerOf(key)
  const previous = sessions[provider].get(key)
  const cwd = getTopicCwd(chatId, threadId)
  bumpTopicGeneration(key)
  const stoppedActiveTurn = stopTopic(chatId, threadId)
  sessions[provider].set(key, freshSession(cwd))
  queues.delete(key)
  saveSessions(provider)
  return { provider, cwd, hadContext: !!previous?.started, stoppedActiveTurn }
}

// ---- Per-topic provider (/claude, /codex) ----------------------------------

function providerOf(key: string): AgentProvider {
  return topicProviders.get(key) ?? cfg.defaultProvider
}

/** The provider that will handle this topic's next turn. */
export function getTopicProvider(chatId: string, threadId: string | undefined): AgentProvider {
  return providerOf(topicKey(chatId, threadId))
}

export type SetTopicProviderResult = {
  provider: AgentProvider
  previous: AgentProvider
  changed: boolean
  /** The new provider already has a started session here (it will resume). */
  resumes: boolean
  cwd: string
  /** A turn of the previous provider is still in flight; it finishes as is. */
  busy: boolean
}

/** Route the topic's NEXT turns to `provider`. The in-flight turn (if any) is
 *  left alone — only the queue after it picks up the new provider. The other
 *  provider's session stays persisted so switching back resumes it. */
export function setTopicProvider(
  chatId: string,
  threadId: string | undefined,
  provider: AgentProvider,
): SetTopicProviderResult {
  const key = topicKey(chatId, threadId)
  const previous = providerOf(key)
  const changed = previous !== provider
  // Pin explicitly even when it equals the default, so a later change of the
  // daemon-wide default doesn't silently flip an already-used topic.
  if (topicProviders.get(key) !== provider) {
    topicProviders.set(key, provider)
    saveProviders()
  }
  return {
    provider,
    previous,
    changed,
    resumes: !!sessions[provider].get(key)?.started,
    cwd: getTopicCwd(chatId, threadId),
    busy: running.has(key),
  }
}

/** Optional OS-level confinement (macOS): allow writes only to the agent's cwd,
 *  the CLI's own state (~/.claude/~/.codex/~/.gemini, needed for resume), and
 *  temp. Defense in depth on top of the CLI's own sandbox. Opt-in via cfg.sandbox. */
function wrapSandbox(bin: string, cwd: string, args: string[]): [string, string[]] {
  if (!cfg.sandbox) return [bin, args]
  let real = cwd
  try { real = realpathSync(cwd) } catch {}
  const home = homedir()
  const profile = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "${real}")`,
    `  (subpath "${home}/.claude")`,
    `  (subpath "${home}/.codex")`,
    `  (subpath "${home}/.gemini")`,
    '  (subpath "/private/var/folders")',
    '  (subpath "/private/tmp")',
    '  (subpath "/tmp")',
    '  (subpath "/dev"))',
  ].join('\n')
  return ['sandbox-exec', ['-p', profile, bin, ...args]]
}

export function topicKey(chatId: string, threadId: string | undefined): string {
  return `${chatId}:${threadId ?? ''}`
}

/** Point a topic at a working directory, starting FRESH sessions there for
 *  all providers (a running CLI session can't change its cwd, so we reset
 *  the mappings). */
export function setTopicCwd(chatId: string, threadId: string | undefined, cwd: string): void {
  const key = topicKey(chatId, threadId)
  bumpTopicGeneration(key)
  stopTopic(chatId, threadId)
  for (const p of AGENT_PROVIDERS) sessions[p].set(key, freshSession(cwd))
  queues.delete(key)
  saveSessions()
}

function freshSession(cwd: string): SessionRec {
  return {
    sessionId: randomUUID(),
    cwd,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    started: false,
    fails: 0,
  }
}

function topicGeneration(key: string): number {
  return generations.get(key) ?? 0
}

function bumpTopicGeneration(key: string): void {
  generations.set(key, topicGeneration(key) + 1)
}

/** The topic's current working directory: the active provider's, else the
 *  other provider's, else the configured default. */
export function getTopicCwd(chatId: string, threadId: string | undefined): string {
  const key = topicKey(chatId, threadId)
  const active = sessions[providerOf(key)].get(key)?.cwd
  if (active) return active
  for (const p of AGENT_PROVIDERS) {
    const cwd = sessions[p].get(key)?.cwd
    if (cwd) return cwd
  }
  return defaultCwd(chatId)
}

/** Default folder for a chat that has no topic session yet. */
function defaultCwd(chatId: string): string {
  return cfg.chatCwd?.[chatId] ?? cfg.cwd
}

/** Whether this Telegram topic already has a persisted CLI session (with
 *  any provider). */
export function hasTopicSession(chatId: string, threadId: string | undefined): boolean {
  const key = topicKey(chatId, threadId)
  return AGENT_PROVIDERS.some(p => sessions[p].has(key))
}

// ---- Context usage (/context) ----------------------------------------------

export type TopicContextEntry = {
  provider: AgentProvider
  active: boolean
  /** Model id: what the CLI reported for this session, else the configured one. */
  model?: string
  hasSession: boolean
  usage?: ContextUsage
}

/** Context fill for all providers in a topic. Usage recorded at the end of
 *  each turn is served from memory; sessions from before this feature are read
 *  cold from the CLI's own transcript (Claude) or rollout (Codex) once. */
export function getTopicContext(chatId: string, threadId: string | undefined): TopicContextEntry[] {
  const key = topicKey(chatId, threadId)
  const active = providerOf(key)
  return AGENT_PROVIDERS.map(p => {
    const rec = sessions[p].get(key)
    let usage = rec?.usage
    if (!usage && rec?.started) {
      usage = p === 'codex'
        ? readCodexUsage(rec.sessionId)
        : p === 'claude'
          ? readClaudeUsage(rec.sessionId, rec.cwd)
          : undefined
      if (usage) {
        rec.usage = usage
        saveSessions(p)
      }
    }
    return {
      provider: p,
      active: p === active,
      model: usage?.model ?? cfg[p].model,
      hasSession: !!rec?.started,
      usage,
    }
  })
}

function claudeContextUsed(u: any): number {
  return (
    (Number(u?.input_tokens) || 0) +
    (Number(u?.cache_creation_input_tokens) || 0) +
    (Number(u?.cache_read_input_tokens) || 0)
  )
}

/** Human-readable reason from a claude `result` event with `is_error` (session
 *  limit, safeguards, bad model, aborted run). The CLI exits 1 with nothing on
 *  stderr in these cases, so this is the only place the reason exists. */
function claudeResultError(o: any): string {
  if (!o?.is_error) return ''
  if (typeof o.result === 'string' && o.result.trim()) return o.result.trim()
  if (Array.isArray(o.errors) && o.errors.length) return o.errors.map(String).join('; ')
  return typeof o.subtype === 'string' ? o.subtype : ''
}

/** Context window from `modelUsage` (claude -p result). Hooks/subagents add
 *  extra models to the map, so match the main model when known and otherwise
 *  take the entry that carried the most context traffic. */
function claudeContextWindow(modelUsage: any, model?: string): number {
  if (modelUsage && typeof modelUsage === 'object') {
    if (model && Number(modelUsage[model]?.contextWindow)) return Number(modelUsage[model].contextWindow)
    let bestTraffic = -1
    let bestWindow = 0
    for (const v of Object.values<any>(modelUsage)) {
      const traffic =
        (Number(v?.inputTokens) || 0) +
        (Number(v?.cacheReadInputTokens) || 0) +
        (Number(v?.cacheCreationInputTokens) || 0)
      if (traffic > bestTraffic && Number(v?.contextWindow)) {
        bestTraffic = traffic
        bestWindow = Number(v.contextWindow)
      }
    }
    if (bestWindow) return bestWindow
  }
  return cfg.claude.contextWindow ?? 0
}

function codexContextUsed(last: any): number {
  const total = Number(last?.total_tokens) ||
    (Number(last?.input_tokens) || 0) + (Number(last?.output_tokens) || 0)
  // Reasoning tokens are billed but don't stay in the window (same formula as
  // the Codex TUI's context-left indicator).
  return Math.max(0, total - (Number(last?.reasoning_output_tokens) || 0))
}

function agyContextUsed(u: any): number {
  // Antigravity reports uncached input_tokens separately from cache_read_tokens;
  // together they represent the full prompt occupying the context window.
  return (Number(u?.input_tokens) || 0) + (Number(u?.cache_read_tokens) || 0)
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir) } catch { return [] }
}

/** Last `maxBytes` of a file as lines (the first, possibly cut, line dropped). */
function readTailLines(file: string, maxBytes: number): { lines: string[]; complete: boolean } {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').split('\n')
    const complete = len >= size
    if (!complete) lines.shift()
    return { lines, complete }
  } finally {
    closeSync(fd)
  }
}

/** Scan a JSONL file from the end, growing the window until `pick` matches.
 *  Transcripts/rollouts reach tens of MB; the record we want is near the end. */
function scanBack<T>(file: string, pick: (o: any) => T | undefined): T | undefined {
  for (const bytes of [256 * 1024, 4 * 1024 * 1024, Number.MAX_SAFE_INTEGER]) {
    let tail: { lines: string[]; complete: boolean }
    try { tail = readTailLines(file, bytes) } catch { return undefined }
    for (let i = tail.lines.length - 1; i >= 0; i--) {
      const line = tail.lines[i].trim()
      if (!line) continue
      let o: any
      try { o = JSON.parse(line) } catch { continue }
      const v = pick(o)
      if (v !== undefined) return v
    }
    if (tail.complete) return undefined
  }
  return undefined
}

const codexRolloutCache = new Map<string, string>()

/** ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<thread_id>.jsonl (resume appends
 *  to the same file). Newest day first; the path is cached per thread. */
function findCodexRollout(threadId: string): string | undefined {
  const cached = codexRolloutCache.get(threadId)
  if (cached && existsSync(cached)) return cached
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions')
  const suffix = `-${threadId}.jsonl`
  const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0)
  for (const y of safeList(root).sort(desc)) {
    for (const m of safeList(join(root, y)).sort(desc)) {
      for (const d of safeList(join(root, y, m)).sort(desc)) {
        for (const f of safeList(join(root, y, m, d))) {
          if (!f.endsWith(suffix)) continue
          const p = join(root, y, m, d, f)
          codexRolloutCache.set(threadId, p)
          return p
        }
      }
    }
  }
  return undefined
}

/** Context fill of a Codex thread from its rollout's last `token_count` event
 *  (`last_token_usage` = the final model call; `model_context_window` = size). */
function readCodexUsage(threadId: string): ContextUsage | undefined {
  const file = findCodexRollout(threadId)
  if (!file) return undefined
  return scanBack(file, o => {
    if (o?.type !== 'event_msg' || o.payload?.type !== 'token_count') return undefined
    const info = o.payload.info
    if (!info?.last_token_usage) return undefined
    return {
      used: codexContextUsed(info.last_token_usage),
      window: Number(info.model_context_window) || cfg.codex.contextWindow || 0,
      model: cfg.codex.model,
      at: Date.now(),
    }
  })
}

/** ~/.claude/projects/<cwd with non-alphanumerics as '-'>/<session_id>.jsonl;
 *  falls back to looking in every project dir (session ids are unique). */
function findClaudeTranscript(sessionId: string, cwd: string): string | undefined {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')
  const name = `${sessionId}.jsonl`
  const guess = join(projects, cwd.replace(/[^A-Za-z0-9-]/g, '-'), name)
  if (existsSync(guess)) return guess
  for (const d of safeList(projects)) {
    const p = join(projects, d, name)
    if (existsSync(p)) return p
  }
  return undefined
}

/** Context fill of a Claude session from the transcript's last assistant
 *  message (its API usage = the whole prompt that was in the window). The
 *  transcript doesn't record the window size, so that comes from config. */
function readClaudeUsage(sessionId: string, cwd: string): ContextUsage | undefined {
  const file = findClaudeTranscript(sessionId, cwd)
  if (!file) return undefined
  return scanBack(file, o => {
    if (o?.type !== 'assistant' || o.isSidechain === true || !o.message?.usage) return undefined
    return {
      used: claudeContextUsed(o.message.usage),
      window: cfg.claude.contextWindow ?? 0,
      model: typeof o.message.model === 'string' ? o.message.model : undefined,
      at: Date.now(),
    }
  })
}

// ---- Persistence -----------------------------------------------------------

function log(msg: string): void {
  process.stderr.write(`telegram agent: ${msg}\n`)
}

function loadJsonMap<T>(file: string, into: Map<string, T>, what: string): void {
  try {
    const raw = readFileSync(file, 'utf8')
    const obj = JSON.parse(raw) as Record<string, T>
    for (const [k, v] of Object.entries(obj)) into.set(k, v)
    log(`loaded ${into.size} ${what}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    try { renameSync(file, `${file}.corrupt-${Date.now()}`) } catch {}
    log(`${file} was corrupt, moved aside. Starting fresh.`)
  }
}

function saveJsonMap(file: string, from: Map<string, unknown>): void {
  const obj: Record<string, unknown> = {}
  for (const [k, v] of from) obj[k] = v
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}

function saveSessions(only?: AgentProvider): void {
  for (const p of AGENT_PROVIDERS) {
    if (only && p !== only) continue
    saveJsonMap(sessionFiles[p], sessions[p])
  }
}

function saveProviders(): void {
  saveJsonMap(PROVIDERS_FILE, topicProviders)
}

function loadProviders(): void {
  const raw = new Map<string, unknown>()
  loadJsonMap(PROVIDERS_FILE, raw, 'topic provider choice(s)')
  for (const [k, v] of raw) {
    if (v === 'claude' || v === 'codex' || v === 'agy') topicProviders.set(k, v)
  }
}

export function initAgentRunner(c: AgentConfig): void {
  cfg = {
    ...c,
    agy: {
      bin: 'agy',
      ...c.agy,
      dangerousBypass: c.agy?.dangerousBypass ?? true,
    },
    timeoutMs: c.timeoutMs ?? 1_800_000,
    idleMs: c.idleMs ?? 240_000,
  }
  sessionFiles.claude = join(c.stateDir, 'sessions.json')
  sessionFiles.codex = join(c.stateDir, 'sessions-codex.json')
  sessionFiles.agy = join(c.stateDir, 'sessions-agy.json')
  PROVIDERS_FILE = join(c.stateDir, 'providers.json')
  mkdirSync(c.stateDir, { recursive: true })
  mkdirSync(c.cwd, { recursive: true })
  for (const p of AGENT_PROVIDERS) {
    sessions[p].clear()
    loadJsonMap(sessionFiles[p], sessions[p], `${p} topic session(s)`)
  }
  topicProviders.clear()
  loadProviders()
}

/** Run one agent turn for a topic. Serialized per topic. Resolves to reply text. */
export function runAgentTurn(
  chatId: string,
  threadId: string | undefined,
  prompt: string,
  opts?: AgentTurnOpts,
): Promise<string> {
  const key = topicKey(chatId, threadId)
  const generation = topicGeneration(key)
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(() => {
    if (topicGeneration(key) !== generation || opts?.signal?.aborted) return '⏹ Остановлено.'
    return doTurn(key, prompt, generation, opts)
  })
  // Keep the chain alive even if this turn rejects, so the next message still runs.
  queues.set(key, next.catch(() => {}))
  return next
}

/**
 * One provider's attempt at a turn. A failure comes back as a value instead of
 * an exception so the caller can decide whether the other agent gets a try.
 */
type TurnAttempt =
  | { kind: 'done'; text: string }
  | { kind: 'stopped'; text: string }
  | { kind: 'failed'; error: Error; producedOutput: boolean; didToolCall: boolean }

function otherProvider(p: AgentProvider): AgentProvider | undefined {
  // Auto-fallback stays strictly between Claude and Codex; Antigravity is opt-in
  // per topic and neither backs up other agents nor falls back silently.
  if (p === 'claude') return 'codex'
  if (p === 'codex') return 'claude'
  return undefined
}

async function doTurn(
  key: string,
  prompt: string,
  generation: number,
  opts?: AgentTurnOpts,
): Promise<string> {
  // The child running under this key when the signal fires belongs to this
  // turn: the queue above runs a topic's turns one by one, and the daemon's
  // topicQueue holds the next interactive turn until this one has returned,
  // even after /clear or /cd drop the chain here.
  const onAbort = () => { stopKey(key) }
  opts?.signal?.addEventListener('abort', onAbort)
  try {
    return await runTurnAttempts(key, prompt, generation, opts)
  } finally {
    opts?.signal?.removeEventListener('abort', onAbort)
  }
}

async function runTurnAttempts(
  key: string,
  prompt: string,
  generation: number,
  opts?: AgentTurnOpts,
): Promise<string> {
  // Resolved at turn start, so a /claude or /codex sent while earlier turns are
  // queued applies from the next turn on.
  const primary = providerOf(key)
  const first = await attemptTurn(primary, key, prompt, generation, opts)
  if (first.kind !== 'failed') return first.text
  if (opts?.signal?.aborted) return '⏹ Остановлено.'

  // A provider that is simply down — expired login, model at capacity, a CLI
  // that dies on startup — shouldn't leave the topic mute. A scheduled alert in
  // particular has nobody to retry it by hand, so give the other agent this one
  // turn. The topic's own /claude or /codex choice is left untouched.
  //
  // Guarded like the codex self-retry: only when the turn produced no text and
  // ran no tool, so a half-finished turn can never repeat an external side
  // effect on the other agent.
  if (first.producedOutput || first.didToolCall) throw first.error
  if (stopped.has(key) || topicGeneration(key) !== generation) throw first.error

  const backup = otherProvider(primary)
  if (!backup) throw first.error
  log(`topic ${key}: ${primary} produced nothing — falling back to ${backup} for this turn`)
  try { opts?.onStatus?.(`🔁 ${primary} не отвечает, пробую ${backup}…`) } catch {}

  const second = await attemptTurn(backup, key, prompt, generation, opts)
  if (second.kind === 'stopped') return second.text
  if (second.kind === 'failed') {
    throw new Error(
      `оба агента не запустились — ${primary}: ${first.error.message}; ${backup}: ${second.error.message}`,
    )
  }
  return `⚠️ ${primary} не запустился, ответил ${backup}.\n\n${second.text}`
}

async function attemptTurn(
  provider: AgentProvider,
  key: string,
  prompt: string,
  generation: number,
  opts?: AgentTurnOpts,
): Promise<TurnAttempt> {
  const store = sessions[provider]
  let rec = store.get(key)
  if (!rec) {
    rec = freshSession(getTopicCwdByKey(key))
    store.set(key, rec)
    saveSessions(provider)
  }

  const stream = !!opts?.onDelta
  log(`turn provider=${provider} key=${key} session=${rec.sessionId} ${rec.started ? 'resume' : 'new'} ${stream ? 'stream' : 'json'} cwd=${rec.cwd}`)

  let code = 0
  let stderr = ''
  let result = ''
  let newSessionId = ''
  let usage: ContextUsage | undefined
  let didToolCall = false
  let myChild: ChildProcess | undefined
  const onChild = (c: ChildProcess) => {
    myChild = c
    running.set(key, c)
    // Aborted between attempts (codex retry, fallback): nothing was running
    // when the signal fired, so stop this child as soon as it exists.
    if (opts?.signal?.aborted) stopKey(key)
  }
  if (provider === 'codex') {
    let r = await spawnCodex(
      rec.started,
      rec.sessionId,
      rec.cwd,
      prompt,
      opts?.requestTopicTitle ?? false,
      opts?.developerInstruction,
      opts?.onDelta,
      opts?.onStatus,
      onChild,
    )
    // Codex can exhaust its own reconnects and exit 1 with the useful error
    // only in JSON stdout. Retry once if no tool ran and no answer was emitted;
    // repeating a turn after tools ran could repeat external side effects.
    if (r.code === 1 && !r.result.trim() && !r.didToolCall && !stopped.has(key)) {
      const capacity = /selected model is at capacity/i.test(`${r.failure} ${r.stderr}`)
      const fallbackModel = capacity && cfg.codex.fallbackModel !== cfg.codex.model
        ? cfg.codex.fallbackModel
        : undefined
      log(`codex exited before tools/answer; retrying once${fallbackModel ? ` with ${fallbackModel}` : ''}: ${(r.failure || r.stderr).slice(0, 300)}`)
      try { opts?.onStatus?.('🔁 переподключаюсь…') } catch {}
      await new Promise(resolve => setTimeout(resolve, 2_000))
      if (!stopped.has(key) && topicGeneration(key) === generation) {
        r = await spawnCodex(
          rec.started,
          rec.sessionId,
          rec.cwd,
          prompt,
          opts?.requestTopicTitle ?? false,
          opts?.developerInstruction,
          opts?.onDelta,
          opts?.onStatus,
          onChild,
          fallbackModel,
        )
      }
    }
    code = r.code
    stderr = r.failure || r.stderr
    result = r.result
    newSessionId = r.sessionId
    usage = r.usage
    didToolCall = r.didToolCall
  } else if (provider === 'agy') {
    const r = await spawnAgy(
      rec.started,
      rec.sessionId,
      rec.cwd,
      prompt,
      opts?.requestTopicTitle ?? false,
      opts?.developerInstruction,
      opts?.onDelta,
      opts?.onStatus,
      onChild,
    )
    code = r.code === 0 && r.failure ? 1 : r.code
    stderr = r.failure
      ? [r.failure, r.stderr.trim() && !r.failure.includes(r.stderr.trim()) ? r.stderr.trim() : ''].filter(Boolean).join('\n')
      : [r.stderr.trim(), r.noise].filter(Boolean).join('\n')
    result = r.result
    newSessionId = r.sessionId
    usage = r.usage
    didToolCall = r.didToolCall
  } else {
    const systemPrompt = [
      APPEND_SYSTEM_PROMPT,
      opts?.developerInstruction,
      opts?.requestTopicTitle ? TOPIC_TITLE_DEVELOPER_INSTRUCTION : undefined,
    ].filter(Boolean).join('\n\n')
    const args = ['-p', '--permission-mode', cfg.claude.permissionMode, '--append-system-prompt', systemPrompt]
    if (cfg.claude.model) args.push('--model', cfg.claude.model)
    if (rec.started) args.push('--resume', rec.sessionId)
    else args.push('--session-id', rec.sessionId)

    if (stream) {
      const r = await spawnClaudeStream(
        [...args, '--output-format', 'stream-json', '--verbose', '--include-partial-messages'],
        rec.cwd,
        prompt,
        opts!.onDelta!,
        opts?.onStatus,
        onChild,
      )
      code = r.code
      // Startup errors arrive as plain text on stdout and API errors inside the
      // stream-json, not stderr — keep them or a dead turn logs and reports as
      // a bare "claude exited 1:".
      stderr = [r.failure, r.stderr.trim(), r.noise].filter(Boolean).join('\n')
      result = r.result
      newSessionId = r.sessionId
      usage = r.usage
      didToolCall = r.didToolCall
    } else {
      const r = await spawnClaude([...args, '--output-format', 'json'], rec.cwd, prompt, onChild)
      code = r.code
      // Same reason as the stream path. This branch cannot see individual tool
      // calls (only the final JSON), so didToolCall stays false here and the
      // fallback leans on `producedOutput` alone.
      stderr = r.stderr.trim() || (r.code !== 0 ? r.stdout.trim().slice(-2_000) : '')
      try {
        const parsed = JSON.parse(r.stdout) as {
          result?: unknown
          session_id?: unknown
          usage?: any
          modelUsage?: any
        }
        result = typeof parsed.result === 'string' ? parsed.result : r.stdout
        const failure = claudeResultError(parsed)
        if (failure && r.code !== 0) stderr = [failure, r.stderr.trim()].filter(Boolean).join('\n')
        if (typeof parsed.session_id === 'string') newSessionId = parsed.session_id
        const iterations = Array.isArray(parsed.usage?.iterations) ? parsed.usage.iterations : []
        const last = iterations.length ? iterations[iterations.length - 1] : parsed.usage
        if (last) {
          usage = {
            used: claudeContextUsed(last),
            window: claudeContextWindow(parsed.modelUsage),
            at: Date.now(),
          }
        }
      } catch {
        result = r.stdout.trim()
      }
    }
  }

  if (running.get(key) === myChild) running.delete(key)

  // /clear or /cd replaced this topic while the child was in flight. Never let
  // the old turn update or leak into the newly-created context.
  if (topicGeneration(key) !== generation) {
    stopped.delete(key)
    log(`topic ${key}: turn dropped — context was reset while it ran`)
    return { kind: 'stopped', text: '⏹ Остановлено.' }
  }

  // User pressed ⏹ Stop — end cleanly, not as a failure.
  if (stopped.has(key)) {
    stopped.delete(key)
    log(`topic ${key}: turn stopped by user`)
    if (!rec.started && store.get(key) === rec) store.delete(key)
    saveSessions(provider)
    return { kind: 'stopped', text: '⏹ Остановлено.' }
  }

  const recordSuccess = () => {
    if (newSessionId) rec!.sessionId = newSessionId
    rec!.started = true
    rec!.fails = 0
    rec!.lastActivity = Date.now()
    // Codex: the rollout's last token_count is authoritative (stdout's
    // turn.completed carries a per-turn sum, not the window fill).
    if (provider === 'codex') usage = readCodexUsage(rec!.sessionId) ?? usage
    if (usage) rec!.usage = usage
    saveSessions(provider)
  }

  // Watchdog timeout (-2) that still produced text: deliver the partial answer
  // with a note instead of throwing it away. A long-but-working turn that hit a
  // cap shouldn’t surface as a bare failure.
  if (code === -2 && result.trim()) {
    log(`${provider} timed out (-2) but produced ${result.length} chars — delivering partial`)
    recordSuccess()
    return {
      kind: 'done',
      text: `${result}\n\n⏳ (прервал по тайм-ауту — это всё, что успел сгенерировать)`,
    }
  }

  if (code !== 0) {
    log(`${provider} exited ${code}: ${stderr.slice(0, 800) || '(no output on stderr or stdout)'}`)
    if (!rec.started) {
      // A failed FIRST run leaves a dangling --session-id; drop it so the next
      // message starts a clean session instead of colliding on the same uuid.
      store.delete(key)
    } else {
      // Self-heal: a resumed session that keeps failing is likely broken. After
      // a couple of consecutive failures, drop the mapping so the next message
      // starts a clean session instead of resuming the broken one.
      rec.fails = (rec.fails ?? 0) + 1
      if (rec.fails >= 2) {
        log(`topic ${key}: ${provider} session failed ${rec.fails}x — resetting to a fresh session`)
        store.delete(key)
      }
    }
    saveSessions(provider)
    return {
      kind: 'failed',
      error: new Error(`${provider} failed (exit ${code})${stderr ? `: ${stderr.slice(0, 500)}` : ''}`),
      producedOutput: !!result.trim(),
      didToolCall,
    }
  }

  if ((provider === 'codex' || provider === 'agy') && !rec.started && !newSessionId) {
    store.delete(key)
    saveSessions(provider)
    return {
      kind: 'failed',
      error: new Error(
        provider === 'codex'
          ? 'codex did not return a thread_id for the new topic session'
          : 'agy did not return a conversation_id for the new topic session',
      ),
      producedOutput: !!result.trim(),
      didToolCall,
    }
  }

  recordSuccess()
  return { kind: 'done', text: result || '(agent returned empty output)' }
}

/** getTopicCwd by raw topic key (doTurn only has the key). */
function getTopicCwdByKey(key: string): string {
  for (const p of [providerOf(key), ...AGENT_PROVIDERS]) {
    const cwd = sessions[p].get(key)?.cwd
    if (cwd) return cwd
  }
  return defaultCwd(key.slice(0, key.indexOf(':')))
}

function spawnClaude(
  args: string[],
  cwd: string,
  prompt: string,
  onChild?: (c: ChildProcess) => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let done = false
    const finish = (r: { code: number; stdout: string; stderr: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      activeChildren.delete(child)
      resolve(r)
    }
    const [bin, spawnArgs] = wrapSandbox(cfg.claude.bin, cwd, args)
    const child = spawn(bin, spawnArgs, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    activeChildren.add(child)
    onChild?.(child)
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ code: -2, stdout, stderr: stderr + `\n[timed out after ${cfg.timeoutMs}ms]` })
    }, cfg.timeoutMs)
    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => finish({ code: -1, stdout, stderr: `${stderr}\n${err}` }))
    child.on('close', code => finish({ code: code ?? -1, stdout, stderr }))
    try {
      child.stdin.write(prompt)
      child.stdin.end()
    } catch (err) {
      finish({ code: -1, stdout, stderr: `stdin write failed: ${err}` })
    }
  })
}

function buildCodexPrompt(prompt: string): string {
  return [
    APPEND_SYSTEM_PROMPT,
    '',
    'Telegram message:',
    prompt,
  ].join('\n')
}

function codexArgs(
  resume: boolean,
  sessionId: string,
  cwd: string,
  requestTopicTitle: boolean,
  developerInstruction?: string,
  modelOverride?: string,
): string[] {
  const args = resume
    ? ['exec', 'resume', '--json']
    : ['exec', '--json', '--skip-git-repo-check', '-C', cwd]

  if (modelOverride ?? cfg.codex.model) args.push('-m', (modelOverride ?? cfg.codex.model)!)
  if (cfg.codex.reasoningEffort) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(cfg.codex.reasoningEffort)}`)
  }
  const turnDeveloperInstruction = [
    developerInstruction,
    requestTopicTitle ? TOPIC_TITLE_DEVELOPER_INSTRUCTION : undefined,
  ].filter(Boolean).join('\n\n')
  if (turnDeveloperInstruction) {
    // argv is passed directly to spawn (no shell). JSON string syntax is also a
    // valid TOML basic string for Codex's `-c key=value` parser.
    args.push('-c', `developer_instructions=${JSON.stringify(turnDeveloperInstruction)}`)
  }
  if (cfg.codex.dangerousBypass) {
    args.push('--dangerously-bypass-approvals-and-sandbox')
  } else if (!resume) {
    args.push('-s', cfg.codex.sandbox ?? 'workspace-write')
  }
  if (!resume && cfg.codex.profile) args.push('-p', cfg.codex.profile)
  if (resume) args.push('--skip-git-repo-check', sessionId)
  args.push('-')
  return args
}

function spawnCodex(
  resume: boolean,
  sessionId: string,
  cwd: string,
  prompt: string,
  requestTopicTitle: boolean,
  developerInstruction?: string,
  onDelta?: (accumulated: string) => void,
  onStatus?: (status: string) => void,
  onChild?: (c: ChildProcess) => void,
  modelOverride?: string,
): Promise<{ code: number; result: string; sessionId: string; stderr: string; failure?: string; didToolCall: boolean; usage?: ContextUsage }> {
  return new Promise(resolve => {
    let done = false
    let buf = ''
    let stderr = ''
    let result = ''
    let newSessionId = ''
    let failure = ''
    let didToolCall = false
    let usage: ContextUsage | undefined
    const messages: string[] = []
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const args = codexArgs(resume, sessionId, cwd, requestTopicTitle, developerInstruction, modelOverride)
    const [bin, spawnArgs] = wrapSandbox(cfg.codex.bin, cwd, args)
    const child = spawn(bin, spawnArgs, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })

    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(idleTimer)
      clearTimeout(hardTimer)
      activeChildren.delete(child)
      resolve({ code, result, sessionId: newSessionId, stderr, failure, didToolCall, usage })
    }
    const killWith = (note: string) => {
      stderr += `\n[${note}]`
      try { child.kill('SIGKILL') } catch {}
      finish(-2)
    }
    const bump = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(
        () => killWith(`no output for ${Math.round((cfg.idleMs ?? 240_000) / 1000)}s`),
        cfg.idleMs ?? 240_000,
      )
    }
    const handleLine = (line: string) => {
      let o: any
      try { o = JSON.parse(line) } catch { return }
      if (o.type === 'turn.failed' && typeof o.error?.message === 'string') {
        failure = o.error.message
        return
      }
      if (o.type === 'error' && typeof o.message === 'string') {
        if (!o.message.startsWith('Reconnecting...')) failure = o.message
        return
      }
      if (o.type === 'thread.started' && typeof o.thread_id === 'string') {
        newSessionId = o.thread_id
        return
      }
      if (o.type === 'turn.started') {
        try { onStatus?.('💭 думаю…') } catch {}
        return
      }
      if (o.type === 'turn.completed' && o.usage) {
        // Fallback only: a per-turn sum, refined from the rollout in doTurn.
        usage = {
          used: (Number(o.usage.input_tokens) || 0) + (Number(o.usage.output_tokens) || 0),
          window: cfg.codex.contextWindow ?? 0,
          model: cfg.codex.model,
          at: Date.now(),
        }
        return
      }
      if (o.type === 'item.started' && o.item?.type) {
        if (!['reasoning', 'agent_message'].includes(o.item.type)) didToolCall = true
        const name = typeof o.item.name === 'string' ? o.item.name : o.item.type
        try { onStatus?.(`⚙️ ${name}…`) } catch {}
        return
      }
      if (
        o.type === 'item.completed' &&
        o.item?.type === 'agent_message' &&
        typeof o.item.text === 'string'
      ) {
        messages.push(o.item.text)
        result = messages.join('\n\n')
        try { onDelta?.(result) } catch {}
      }
    }

    activeChildren.add(child)
    onChild?.(child)
    const hardTimer = setTimeout(
      () => killWith(`hit hard cap ${Math.round((cfg.timeoutMs ?? 1_800_000) / 1000)}s`),
      cfg.timeoutMs ?? 1_800_000,
    )
    bump()
    child.stdout.on('data', d => {
      bump()
      buf += d.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (line) handleLine(line)
      }
    })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => { stderr += `\n${err}`; finish(-1) })
    child.on('close', code => {
      const tail = buf.trim()
      if (tail) handleLine(tail)
      finish(code ?? -1)
    })
    try {
      child.stdin.write(buildCodexPrompt(prompt))
      child.stdin.end()
    } catch (err) {
      stderr += `stdin write failed: ${err}`
      finish(-1)
    }
  })
}

// Streaming variant: parse NDJSON stream-json events, surface text deltas via
// onDelta(accumulatedText), and resolve with the final result text + session id
// + context usage (last assistant message's usage; window from the result).
function spawnClaudeStream(
  args: string[],
  cwd: string,
  prompt: string,
  onDelta: (accumulated: string) => void,
  onStatus?: (status: string) => void,
  onChild?: (c: ChildProcess) => void,
): Promise<{
  code: number
  result: string
  sessionId: string
  stderr: string
  noise: string
  failure: string
  didToolCall: boolean
  usage?: ContextUsage
}> {
  return new Promise(resolve => {
    let done = false
    let buf = ''
    let stderr = ''
    let acc = ''
    let result = ''
    let sessionId = ''
    // Plain-text stdout that isn't stream-json. The CLI reports startup failures
    // (expired login, bad --model) there and exits non-zero, so dropping these
    // lines is what makes a dead turn log as a bare "claude exited 1:".
    let noise = ''
    // Reason of an API failure (session limit, safeguards, bad model). It only
    // exists inside the stream-json; stderr stays empty for these.
    let failure = ''
    let didToolCall = false
    let lastUsed: number | undefined
    let lastModel: string | undefined
    let modelUsage: any
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    // Index of the thinking block the model is inside right now, if any.
    let thinkingIdx: number | undefined
    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(idleTimer)
      clearTimeout(hardTimer)
      activeChildren.delete(child)
      const usage: ContextUsage | undefined = lastUsed != null
        ? { used: lastUsed, window: claudeContextWindow(modelUsage, lastModel), model: lastModel, at: Date.now() }
        : undefined
      resolve({ code, result: result || acc, sessionId, stderr, noise: noise.trim(), failure, didToolCall, usage })
    }
    const killWith = (note: string) => {
      stderr += `\n[${note}]`
      try { child.kill('SIGKILL') } catch {}
      finish(-2)
    }
    // Idle watchdog: reset on every byte the agent emits, so a long-but-working
    // turn never dies. Only true silence (a wedged process) trips it.
    // Hidden thinking (display "omitted") streams next to nothing until the
    // block ends, so silence inside an open thinking block is the model working,
    // not a wedge: re-arm instead of killing. A dead connection still surfaces —
    // the CLI's own stream watchdog emits api_retry — and the hard cap bounds it.
    const bump = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(
        () => thinkingIdx !== undefined
          ? bump()
          : killWith(`no output for ${Math.round((cfg.idleMs ?? 240_000) / 1000)}s`),
        cfg.idleMs ?? 240_000,
      )
    }
    const [bin, spawnArgs] = wrapSandbox(cfg.claude.bin, cwd, args)
    const child = spawn(bin, spawnArgs, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    activeChildren.add(child)
    onChild?.(child)
    // Absolute backstop for a turn that keeps emitting forever (runaway loop).
    const hardTimer = setTimeout(
      () => killWith(`hit hard cap ${Math.round((cfg.timeoutMs ?? 1_800_000) / 1000)}s`),
      cfg.timeoutMs ?? 1_800_000,
    )
    bump()
    child.stdout.on('data', d => {
      bump()
      buf += d.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line) continue
        let o: any
        try { o = JSON.parse(line) } catch {
          if (noise.length < 2_000) noise += line + '\n'
          continue
        }
        if (
          o.type === 'stream_event' &&
          o.event?.type === 'content_block_delta' &&
          o.event?.delta?.type === 'text_delta' &&
          typeof o.event.delta.text === 'string'
        ) {
          acc += o.event.delta.text
          try { onDelta(acc) } catch {}
        } else if (o.type === 'stream_event' && o.event?.type === 'content_block_start' && o.event.content_block) {
          // Surface progress during gaps where no text streams (thinking / tools).
          const cb = o.event.content_block
          if (cb.type === 'tool_use') didToolCall = true
          if (cb.type === 'thinking' || cb.type === 'redacted_thinking') thinkingIdx = o.event.index ?? -1
          if (cb.type === 'tool_use' && onStatus) { try { onStatus(`⚙️ ${cb.name ?? 'tool'}…`) } catch {} }
          else if (cb.type === 'thinking' && onStatus) { try { onStatus('💭 думаю…') } catch {} }
        } else if (
          o.type === 'stream_event' &&
          (o.event?.type === 'message_stop' ||
            (o.event?.type === 'content_block_stop' && (o.event.index ?? -1) === thinkingIdx))
        ) {
          thinkingIdx = undefined
        } else if (o.type === 'assistant' && o.error) {
          // Synthetic message the CLI writes in place of a reply when the API
          // call failed; the result event repeats it, this is the backup.
          const text = Array.isArray(o.message?.content)
            ? o.message.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('').trim()
            : ''
          failure ||= text || `API error: ${o.error}`
        } else if (o.type === 'assistant' && o.message?.usage) {
          // Each API call reports the full prompt it saw = current window fill.
          lastUsed = claudeContextUsed(o.message.usage)
          if (typeof o.message.model === 'string') lastModel = o.message.model
        } else if (o.type === 'result') {
          if (typeof o.result === 'string') result = o.result
          if (typeof o.session_id === 'string') sessionId = o.session_id
          if (o.modelUsage) modelUsage = o.modelUsage
          failure = claudeResultError(o) || failure
        } else if (typeof o.session_id === 'string' && !sessionId) {
          sessionId = o.session_id
        }
      }
    })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => { stderr += `\n${err}`; finish(-1) })
    child.on('close', code => finish(code ?? -1))
    try {
      child.stdin.write(prompt)
      child.stdin.end()
    } catch (err) {
      stderr += `stdin write failed: ${err}`
      finish(-1)
    }
  })
}

function buildAgyPrompt(
  prompt: string,
  requestTopicTitle: boolean,
  developerInstruction?: string,
): string {
  const instructions = [
    APPEND_SYSTEM_PROMPT,
    developerInstruction,
    requestTopicTitle ? TOPIC_TITLE_DEVELOPER_INSTRUCTION : undefined,
  ].filter(Boolean).join('\n\n')
  return [
    instructions,
    '',
    'Telegram message:',
    prompt,
  ].join('\n')
}

function agyArgs(resume: boolean, sessionId: string, fullPrompt: string): string[] {
  const args = ['--output-format', 'stream-json']
  if (cfg.agy.model) args.push('--model', cfg.agy.model)
  if (cfg.agy.effort) args.push('--effort', cfg.agy.effort)
  if (cfg.agy.dangerousBypass) {
    args.push('--dangerously-skip-permissions')
  } else if (cfg.agy.mode) {
    args.push('--mode', cfg.agy.mode)
  }
  if (cfg.agy.sandbox) args.push('--sandbox')
  if (resume) args.push('--conversation', sessionId)
  // Attach the prompt with `=` so Go's flag parser never misreads a prompt
  // that starts with `-` as another flag.
  args.push(`--print=${fullPrompt}`)
  return args
}

function spawnAgy(
  resume: boolean,
  sessionId: string,
  cwd: string,
  prompt: string,
  requestTopicTitle: boolean,
  developerInstruction?: string,
  onDelta?: (accumulated: string) => void,
  onStatus?: (status: string) => void,
  onChild?: (c: ChildProcess) => void,
): Promise<{
  code: number
  result: string
  sessionId: string
  stderr: string
  noise: string
  failure: string
  didToolCall: boolean
  usage?: ContextUsage
}> {
  return new Promise(resolve => {
    let done = false
    let buf = ''
    let stderr = ''
    let noise = ''
    let acc = ''
    let result = ''
    let newSessionId = ''
    let failure = ''
    let didToolCall = false
    let reportedModel: string | undefined
    let lastUsed: number | undefined
    let lastTextStep: number | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined

    const fullPrompt = buildAgyPrompt(prompt, requestTopicTitle, developerInstruction)
    const args = agyArgs(resume, sessionId, fullPrompt)
    const [bin, spawnArgs] = wrapSandbox(cfg.agy.bin, cwd, args)
    const child = spawn(bin, spawnArgs, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })

    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(idleTimer)
      clearTimeout(hardTimer)
      activeChildren.delete(child)
      const usage: ContextUsage | undefined = lastUsed != null
        ? {
          used: lastUsed,
          window: cfg.agy.contextWindow ?? 0,
          model: reportedModel ?? cfg.agy.model,
          at: Date.now(),
        }
        : undefined
      resolve({
        code,
        result: result || acc.replace(/\n+$/, ''),
        sessionId: newSessionId,
        stderr,
        noise: noise.trim(),
        failure,
        didToolCall,
        usage,
      })
    }
    const killWith = (note: string) => {
      stderr += `\n[${note}]`
      try { child.kill('SIGKILL') } catch {}
      finish(-2)
    }
    const bump = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(
        () => killWith(`no output for ${Math.round((cfg.idleMs ?? 240_000) / 1000)}s`),
        cfg.idleMs ?? 240_000,
      )
    }
    const handleLine = (line: string) => {
      let o: any
      try { o = JSON.parse(line) } catch {
        if (noise.length < 2_000) noise += line + '\n'
        return
      }
      if (o.event === 'init') {
        if (typeof o.conversation_id === 'string' && o.conversation_id) newSessionId = o.conversation_id
        if (typeof o.init?.model === 'string' && o.init.model) reportedModel = o.init.model
        try { onStatus?.('💭 думаю…') } catch {}
        return
      }
      if (o.event === 'step_update' && o.step_update) {
        const su = o.step_update
        if (typeof su.conversation_id === 'string' && su.conversation_id && !newSessionId) {
          newSessionId = su.conversation_id
        }
        if (su.step_type === 'tool') {
          didToolCall = true
          if (su.state === 'ACTIVE') {
            const name =
              typeof su.tool_name === 'string' && su.tool_name
                ? su.tool_name
                : typeof su.tool_info?.name === 'string' && su.tool_info.name
                  ? su.tool_info.name
                  : 'tool'
            try { onStatus?.(`⚙️ ${name}…`) } catch {}
          }
          return
        }
        if (su.step_type === 'agent_response') {
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            if (
              lastTextStep !== undefined &&
              typeof su.step_index === 'number' &&
              su.step_index !== lastTextStep &&
              acc &&
              !acc.endsWith('\n\n')
            ) {
              acc += acc.endsWith('\n') ? '\n' : '\n\n'
            }
            if (typeof su.step_index === 'number') lastTextStep = su.step_index
            acc += su.text_delta
            try { onDelta?.(acc) } catch {}
          } else if (su.state === 'ACTIVE') {
            try { onStatus?.('💭 думаю…') } catch {}
          }
          if (su.usage) {
            const used = agyContextUsed(su.usage)
            if (used > 0) lastUsed = used
          }
        }
        return
      }
      if (o.event === 'result' && o.result) {
        const res = o.result
        if (typeof res.conversation_id === 'string' && res.conversation_id) newSessionId = res.conversation_id
        if (res.status === 'ERROR' || res.finished_reason === 'error') {
          const msg = typeof res.error === 'string' ? res.error.trim() : ''
          failure = msg || failure || 'Antigravity returned status ERROR'
        }
        if (typeof res.response === 'string' && res.response.length > 0) {
          result = res.response.replace(/\n+$/, '')
        }
        if (lastUsed == null && res.usage) {
          const used = agyContextUsed(res.usage)
          if (used > 0) lastUsed = used
        }
      }
    }

    activeChildren.add(child)
    onChild?.(child)
    const hardTimer = setTimeout(
      () => killWith(`hit hard cap ${Math.round((cfg.timeoutMs ?? 1_800_000) / 1000)}s`),
      cfg.timeoutMs ?? 1_800_000,
    )
    bump()
    child.stdout.on('data', d => {
      bump()
      buf += d.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (line) handleLine(line)
      }
    })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => { stderr += `\n${err}`; finish(-1) })
    child.on('close', code => {
      const tail = buf.trim()
      if (tail) handleLine(tail)
      finish(code ?? -1)
    })
  })
}
