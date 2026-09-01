# telegram-multi-vibes

Connect a Telegram bot to your Claude Code with an MCP server. Forked from [`claude-plugins-official/telegram`](https://github.com/anthropics/claude-plugins-official/tree/main/external_plugins/telegram) (Apache-2.0); see [LICENSE](./LICENSE).

The MCP server logs into Telegram as a bot and provides tools to Claude to reply, react, or edit messages. When you message the bot, the server forwards the message to your Claude Code session.

Inbound Telegram rich text is entity-aware: hidden `text_link` and `text_mention`
entities are reconstructed as inline Markdown links before the message reaches the
agent, so forwarded posts keep their original URLs.

This fork adds **topic awareness** end-to-end. Two flavours of topics work the same way in code:

1. **Threaded Mode in DMs (Bot API 9.4+, recommended for personal use).** Toggle it on in @BotFather's mini-app: open BotFather's profile, tap **Open App**, pick your bot, **Bot Settings → Threaded Mode**. Once on, your DM with the bot becomes a forum — you can create topics inside the chat, and each topic carries its own `message_thread_id`. Messages arrive with `thread_id` in the `<channel>` meta and replies thread back automatically. No supergroup needed.
2. **Forum supergroups** also work. The same `thread_id` plumbing applies, plus per-topic access policy via `/telegram:access topic …` — see [ACCESS.md](./ACCESS.md#topics).

The always-on daemon can drive several concurrent Claude/Codex sessions, one
per topic; see [docs/DEPLOY.md](./docs/DEPLOY.md).

## Prerequisites

- [Bun](https://bun.sh) — the MCP server runs on Bun. Install with `curl -fsSL https://bun.sh/install | bash`.

## Quick Setup
> Default pairing flow for a single-user DM bot. See [ACCESS.md](./ACCESS.md) for groups and multi-user setups.

**1. Create a bot with BotFather.**

Open a chat with [@BotFather](https://t.me/BotFather) on Telegram and send `/newbot`. BotFather asks for two things:

- **Name** — the display name shown in chat headers (anything, can contain spaces)
- **Username** — a unique handle ending in `bot` (e.g. `my_assistant_bot`). This becomes your bot's link: `t.me/my_assistant_bot`.

BotFather replies with a token that looks like `123456789:AAHfiqksKZ8...` — that's the whole token, copy it including the leading number and colon.

**2. Install the plugin.**

These are Claude Code commands — run `claude` to start a session first.

Install the plugin:
```
/plugin install telegram@claude-plugins-official
/reload-plugins
```

**3. Give the server the token.**

```
/telegram:configure 123456789:AAHfiqksKZ8...
```

Writes `TELEGRAM_BOT_TOKEN=...` to `~/.claude/channels/telegram/.env`. You can also write that file by hand, or set the variable in your shell environment — shell takes precedence.

> To run multiple bots on one machine (different tokens, separate allowlists), point `TELEGRAM_STATE_DIR` at a different directory per instance.

**4. Relaunch with the channel flag.**

The server won't connect without this — exit your session and start a new one:

```sh
claude --channels plugin:telegram@claude-plugins-official
```

**5. Pair.**

With Claude Code running from the previous step, DM your bot on Telegram — it replies with a 6-character pairing code. If the bot doesn't respond, make sure your session is running with `--channels`. In your Claude Code session:

```
/telegram:access pair <code>
```

Your next DM reaches the assistant.

> Unlike Discord, there's no server invite step — Telegram bots accept DMs immediately. Pairing handles the user-ID lookup so you never touch numeric IDs.

**6. Lock it down.**

Pairing is for capturing IDs. Once you're in, switch to `allowlist` so strangers don't get pairing-code replies. Ask Claude to do it, or `/telegram:access policy allowlist` directly.

## Access control

See **[ACCESS.md](./ACCESS.md)** for DM policies, groups, mention detection, delivery config, skill commands, and the `access.json` schema.

Quick reference: IDs are **numeric user IDs** (get yours from [@userinfobot](https://t.me/userinfobot)). Default policy is `pairing`. `ackReaction` only accepts Telegram's fixed emoji whitelist.

## Tools exposed to the assistant

| Tool | Purpose |
| --- | --- |
| `reply` | Send to a chat. Takes `chat_id` + `text`, optionally `reply_to` (message ID) for native threading, `thread_id` (forum topic) so the reply lands in the same topic, and `files` (absolute paths) for attachments. Images (`.jpg`/`.png`/`.gif`/`.webp`) send as photos with inline preview; other types send as documents. Max 50MB each. Auto-chunks text; files send as separate messages after the text. Returns the sent message ID(s). |
| `react` | Add an emoji reaction to a message by ID. **Only Telegram's fixed whitelist** is accepted (👍 👎 ❤ 🔥 👀 etc). Reactions are thread-agnostic. |
| `edit_message` | Edit a message the bot previously sent. Useful for "working…" → result progress updates. Only works on the bot's own messages. |

Inbound messages trigger a typing indicator automatically — Telegram shows
"botname is typing…" while the assistant works on a response.

## Scheduled tasks

In always-on multi-session mode, ask the agent to execute a concrete task later
or repeatedly, for example: "run this on 24 July at 21:00" or "check the server
every morning". The daemon stores schedules in SQLite, asks for confirmation,
starts a dedicated CLI-agent session when due, and posts the result to the
originating topic. Use `/schedules` to pause, resume, run, or delete tasks.

The daemon must be running when a task is due. If the computer sleeps, overdue
tasks are handled on wake; use an always-on host when exact wall-clock execution
is required. See [docs/DEPLOY.md](./docs/DEPLOY.md) for configuration.

Interactive agent turns are restart-aware: active topics are warned before a
graceful daemon restart, unfinished requests are journaled locally, and the new
process resumes them in the same topic sessions. Scheduled runs retain their
stricter no-automatic-retry behavior to avoid duplicate side effects.

Use `/clear` to replace only the current topic's CLI session after confirmation.
Clearing cancels its active and queued turns and keeps the topic's working
directory and scheduled tasks. The next message starts with an empty agent
context.

## Photos

Inbound photos are downloaded to `~/.claude/channels/telegram/inbox/` and the
local path is included in the `<channel>` notification so the assistant can
`Read` it. Telegram compresses photos — if you need the original file, send it
as a document instead (long-press → Send as File).

## No history or search

Telegram's Bot API exposes **neither** message history nor search. The bot
only sees messages as they arrive — no `fetch_messages` tool exists. If the
assistant needs earlier context, it will ask you to paste or summarize.

This also means there's no `download_attachment` tool for historical messages
— photos are downloaded eagerly on arrival since there's no way to fetch them
later.
