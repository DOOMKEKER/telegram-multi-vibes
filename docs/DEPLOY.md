# Deploy: always-on multi-session daemon

Run the Telegram daemon as a background service so it survives reboots and
crashes, with one Claude or Codex agent per topic.

## Prerequisites

- [Bun](https://bun.sh) — the daemon runs on Bun.
- A bot token from @BotFather (see [README](../README.md)).
- For voice transcription (optional): `brew install whisper-cpp ffmpeg` and a
  model — see `/telegram:configure model` or [README](../README.md).
- The `claude` or `codex` CLI logged in, depending on `TELEGRAM_AGENT_PROVIDER`.

## 1. Configure `~/.claude/channels/telegram/.env`

```sh
TELEGRAM_BOT_TOKEN=123456789:AAH...           # from BotFather (required)

# Multi-session agents (one CLI agent per topic):
TELEGRAM_MULTI_SESSION=1

# Claude mode (default):
# TELEGRAM_AGENT_PROVIDER=claude
TELEGRAM_CLAUDE_BIN=/Users/you/.local/bin/claude   # absolute path to claude
TELEGRAM_AGENT_PERMISSION_MODE=auto           # auto classifier (needs Opus/Sonnet 4.6+)
TELEGRAM_AGENT_MODEL=opus                      # auto mode requires a capable model

# Codex mode:
# TELEGRAM_AGENT_PROVIDER=codex
# TELEGRAM_CODEX_BIN=/Users/you/.local/bin/codex
# TELEGRAM_AGENT_MODEL=gpt-5.5                  # optional
# TELEGRAM_CODEX_PROFILE=<profile>              # optional, first turn only
# TELEGRAM_CODEX_DANGEROUS_BYPASS=1             # default in Codex mode

TELEGRAM_AGENT_CWD=/Users/you/agent-workspace # default working dir (NOT under ~/.claude)
TELEGRAM_STREAM_EDIT_MS=600                    # live-edit throttle (~1s floor vs 429)
# TELEGRAM_BOT_INIT_TIMEOUT_MS=15000           # retry getMe if startup networking hangs
# TELEGRAM_AGENT_BATCH_MS=1500                 # debounce quick text bursts into one agent turn
# TELEGRAM_AGENT_FILE_BATCH_MS=6000            # wait for file batches/albums before replying
# TELEGRAM_AGENT_INBOX_DIR=/Users/you/inbox    # optional; default is <topic cwd>/.telegram-inbox

# TELEGRAM_AGENT_SANDBOX=1   # optional: macOS sandbox-exec, confine writes to the
                            # topic's cwd (+ ~/.claude, ~/.codex, temp).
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
Claude mode. In Codex mode, dangerous approval+sandbox bypass is enabled by
default; set `TELEGRAM_CODEX_DANGEROUS_BYPASS=0` to use Codex's normal sandbox
on newly-created topic sessions.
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

- Open a **new topic** → a fresh Claude/Codex agent with its own context. Same topic →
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
  inspect current state before repeating any external side effect.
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
  Codex mode defaults to `--dangerously-bypass-approvals-and-sandbox`, so only
  enable it for chats/users you trust and preferably point topics at disposable
  worktrees.

## Coexistence with a live session

If you attach a human session bound to a topic
(`TELEGRAM_CHAT_ID=… TELEGRAM_TOPIC=… claude --channels plugin:telegram@…`), the
daemon routes that topic to your live session instead of the auto-agent.
