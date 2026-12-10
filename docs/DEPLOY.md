# Deploy: always-on multi-session daemon

Run the Telegram daemon as a background service so it survives reboots and
crashes, with one Claude, Codex, or Antigravity agent per topic.

## Prerequisites

- [Bun](https://bun.sh) — the daemon runs on Bun.
- A bot token from @BotFather (see [README](../README.md)).
- For voice transcription (optional): `brew install whisper-cpp ffmpeg` and a
  model — see `/telegram:configure model` or [README](../README.md).
- The `claude`, `codex`, and/or `agy` (Antigravity) CLI logged in. Topics switch
  between them with `/claude`, `/codex`, and `/agy` (alias `/antigravity`);
  `TELEGRAM_AGENT_PROVIDER` only picks the default.

## 1. Configure `~/.claude/channels/telegram/.env`

```sh
TELEGRAM_BOT_TOKEN=123456789:AAH...           # from BotFather (required)

# Multi-session agents (one CLI agent per topic):
TELEGRAM_MULTI_SESSION=1

# Default agent for topics that never ran /claude, /codex, or /agy:
# TELEGRAM_AGENT_PROVIDER=claude                # claude, codex, or agy

# Claude:
TELEGRAM_CLAUDE_BIN=/Users/you/.local/bin/claude   # absolute path to claude
TELEGRAM_CLAUDE_MODEL=opus                     # auto mode requires a capable model
TELEGRAM_AGENT_PERMISSION_MODE=auto           # auto classifier (needs Opus/Sonnet 4.6+)
# TELEGRAM_CLAUDE_CONTEXT_WINDOW=200000        # /context fallback for sessions older than usage tracking

# Codex:
# TELEGRAM_CODEX_BIN=/Users/you/.local/bin/codex
# TELEGRAM_CODEX_MODEL=gpt-5.5                  # optional
# TELEGRAM_CODEX_REASONING_EFFORT=medium         # optional; low/medium/high/xhigh
# TELEGRAM_CODEX_PROFILE=<profile>              # optional, first turn only
# TELEGRAM_CODEX_DANGEROUS_BYPASS=1             # default; 0 = Codex's own sandbox
# TELEGRAM_CODEX_CONTEXT_WINDOW=258400         # /context fallback when the rollout has no token_count

# Antigravity (agy):
# TELEGRAM_AGY_BIN=/opt/homebrew/bin/agy
# TELEGRAM_AGY_MODEL="Gemini 4 Neon (High)"     # optional (from `agy models`)
# TELEGRAM_AGY_EFFORT=high                      # optional; none/low/medium/high/xhigh/max
# TELEGRAM_AGY_DANGEROUS_BYPASS=1               # default (--dangerously-skip-permissions); 0 = use TELEGRAM_AGY_MODE
# TELEGRAM_AGY_MODE=auto                        # optional when bypass=0; accept-edits/auto/plan
# TELEGRAM_AGY_SANDBOX=0                        # optional; 1 = pass --sandbox to agy
# TELEGRAM_AGY_CONTEXT_WINDOW=1000000           # optional /context window size (agy does not report it)

# Legacy: TELEGRAM_AGENT_BIN / TELEGRAM_AGENT_MODEL still apply, to the default
# provider only; the per-provider knobs above win.

TELEGRAM_AGENT_CWD=/Users/you/agent-workspace # default working dir (NOT under ~/.claude)
TELEGRAM_AGENT_CHAT_CWD=123456=/Users/you/project # optional: default dir per chat (DM chat id = user id), ";"-separated; /cd still wins
TELEGRAM_STREAM_EDIT_MS=600                    # live-edit throttle (~1s floor vs 429)
# TELEGRAM_BOT_INIT_TIMEOUT_MS=15000           # retry getMe if startup networking hangs
# TELEGRAM_AGENT_BATCH_MS=1500                 # debounce quick text bursts into one agent turn
# TELEGRAM_AGENT_FILE_BATCH_MS=6000            # wait for file batches/albums before replying
# TELEGRAM_AGENT_INBOX_DIR=/Users/you/inbox    # optional; default is <topic cwd>/.telegram-inbox

# TELEGRAM_AGENT_SANDBOX=1   # optional: macOS sandbox-exec, confine writes to the
                            # topic's cwd (+ ~/.claude, ~/.codex, ~/.gemini, temp).
                            # Defense-in-depth on top of CLI policy. Experimental.
# TELEGRAM_AGENT_AUTO_TITLE=0 # optional: disable auto-renaming newly-seen topics
# TELEGRAM_AGENT_AUTO_TITLE_MAX=64

# Persistent scheduled tasks (enabled by default in multi-session mode):
# TELEGRAM_SCHEDULER=0                         # disable
# TELEGRAM_SCHEDULER_TIMEZONE=Europe/Moscow   # default timezone
# TELEGRAM_SCHEDULER_MORNING=09:00            # meaning of "утром"
# TELEGRAM_SCHEDULER_DB=/absolute/path.sqlite # default: <state-dir>/schedules.sqlite

# Voice (optional):
WHISPER_MODEL=/Users/you/.claude/channels/telegram/models/ggml-large-v3-turbo-q5_0.bin
# WHISPER_LANG=ru          # default: auto
# TELEGRAM_VOICE_KEEP=1    # keep the OGG recordings (default: delete after transcribe)
```

All `TELEGRAM_AGENT_*` knobs are optional except the token; defaults are sane for
Claude. Codex and Antigravity turns run with dangerous approval bypass by default;
set `TELEGRAM_CODEX_DANGEROUS_BYPASS=0` or `TELEGRAM_AGY_DANGEROUS_BYPASS=0`
(with `TELEGRAM_AGY_MODE=auto`) to enforce their normal approval policies.

Keep **both** Claude and Codex CLIs logged in if you can: when a Claude or Codex
topic's agent cannot start a turn at all — expired login, model at capacity, a
CLI that dies on launch — the daemon runs that one turn on the other agent and
prefixes the reply with which agent answered. The topic's own `/claude` or
`/codex` choice is not changed. Antigravity is opt-in per topic via `/agy` and
does not participate in automatic fallback. The handover only happens when the
failed turn produced no text and ran no tool, so a half-finished turn can never
repeat an external side effect; if both agents fail, the error names each one.
This matters most for scheduled tasks and monitoring alerts, which have nobody to
retry them by hand.

State files in `~/.claude/channels/telegram/`: `sessions.json` (Claude topic
sessions), `sessions-codex.json` (Codex topic sessions), `sessions-agy.json`
(Antigravity topic sessions), and `providers.json` (which agent each topic uses).
All session maps survive a switch, so `/claude` → `/agy` → `/claude` resumes the
original Claude context.
**`TELEGRAM_AGENT_CWD` must be outside `~/.claude`** (Claude Code blocks writes
to its own config dir).

## 2. Install the launchd service (macOS)

Copy [`deploy/telegram-daemon.plist.template`](../deploy/telegram-daemon.plist.template)
to `~/Library/LaunchAgents/com.<you>.telegram-daemon.plist`, replacing the
`__PLACEHOLDERS__` (your home, the repo path, the absolute `bun` path, and a
PATH that includes Homebrew + bun + the selected agent CLI dir). Then:

```sh
launchctl load -w ~/Library/LaunchAgents/com.<you>.telegram-daemon.plist
```

`RunAtLoad` starts it now and at login; `KeepAlive` restarts it on crash.

## 3. Manage it

```sh
# status (PID + last exit code)
launchctl list | grep telegram-daemon
# follow logs
tail -f ~/.claude/channels/telegram/daemon.log
# restart to pick up new code (NOT pkill — launchd would just respawn it)
launchctl kickstart -k gui/$(id -u)/com.<you>.telegram-daemon
# stop and disable autostart
launchctl unload ~/Library/LaunchAgents/com.<you>.telegram-daemon.plist
```

## Using it from Telegram

- Open a **new topic** → a fresh Claude/Codex/Antigravity agent with its own context. Same topic →
  resumed memory. On the first successful turn, the same agent also proposes a
  short semantic name and a fitting native Telegram topic icon. The daemon
  strips that hidden metadata from the reply, resolves the icon through
  `getForumTopicIconStickers`, and never puts Unicode emoji in the text name.
  A local classifier is the fallback, so this adds no second model call. Disable with
  `TELEGRAM_AGENT_AUTO_TITLE=0`.
- **`/cd <path>`** in a topic binds that topic to a working directory (starts a
  fresh session there) — point it at a repo to code on it. **`/pwd`** shows it.
- **`/restart`** performs a full graceful daemon restart through launchd. Active
  interactive topics receive a warning first. Their requests are journaled in
  `<state-dir>/active-turns.json`; after startup the bot posts a continuation
  notice and resumes them in the same agent sessions. Recovery is capped at
  three consecutive restarts, and the continuation prompt tells the agent to
  inspect current state before repeating any external side effect. Messages
  that were waiting behind a running turn are journaled too (`"queued": true`)
  and resume together with that turn as one turn per topic. Rolling back to a
  daemon older than the topic queue: stop the daemon and empty
  `active-turns.json` (or check it has no `"queued": true` entries) first;
  otherwise the old daemon runs each queued batch as its own turn, and the
  "⏳ В очереди" statuses keep a dead button.
- **Messages during a running turn** wait as one batch with one
  "⏳ В очереди…" status instead of a "💭 Думаю…" each, and are answered by one
  extra turn when the current one ends. **⏭ Прервать и ответить** on the status
  stops only the running turn and answers the batch at once. **⏹ Стоп** stops the
  turn and cancels the batch, and so do `/clear` and `/cd`.
- **`/clear`** asks for confirmation, then replaces only that topic's agent
  session. It stops active and queued turns so old prompts cannot leak into the
  fresh context. The `/cd` working directory, other topics, and scheduled tasks
  are preserved.
- Ask naturally: **"проверяй сервер каждый день утром"** or **"выполни это
  24 июля в 21:00"**. The agent turns the request into a persistent schedule and
  the daemon shows the exact resolved time with Confirm/Cancel buttons.
- **`/schedules`** lists this topic's tasks with pause, resume, run-now, and
  delete controls. The same operations work in natural language.
- Every scheduled task gets its own resumable agent session and snapshots the
  topic's working directory at creation. Results and failures are posted back
  to the originating topic.
- After sleep/offline time, a one-shot task runs once on wake; missed recurring
  occurrences are coalesced into one run. A run interrupted by daemon restart
  is not retried automatically, avoiding duplicate side effects.
- Send a **voice message** → it's transcribed locally and handled as text.
- Claude mode can run in **auto mode** via `TELEGRAM_AGENT_PERMISSION_MODE`.
  Codex (`--dangerously-bypass-approvals-and-sandbox`) and Antigravity
  (`--dangerously-skip-permissions`) default to skipping permission prompts, so
  only enable them for chats/users you trust and preferably point topics at
  disposable worktrees (or disable bypass via `TELEGRAM_CODEX_DANGEROUS_BYPASS=0`
  / `TELEGRAM_AGY_DANGEROUS_BYPASS=0`).

## Coexistence with a live session

If you attach a human session bound to a topic
(`TELEGRAM_CHAT_ID=… TELEGRAM_TOPIC=… claude --channels plugin:telegram@…`), the
daemon routes that topic to your live session instead of the auto-agent.
