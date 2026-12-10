export type TelegramEntityLike = {
  type: string
  offset: number
  length: number
  url?: string
  user?: { id: number | string }
}

type LinkReplacement = {
  start: number
  end: number
  target: string
}

function markdownLabel(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]')
}

function markdownTarget(url: string): string {
  return url
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\)/g, '\\)')
}

/**
 * Telegram's Bot API does not expose a second "raw text" string. Rich text is
 * delivered as plain UTF-16 text plus MessageEntity ranges. Rebuild hidden
 * links as Markdown so downstream agents receive both the visible label and
 * the URL instead of silently losing the URL.
 */
export function restoreTelegramLinks(
  text: string,
  entities: readonly TelegramEntityLike[] | undefined,
): string {
  if (!entities?.length || !text) return text

  const replacements: LinkReplacement[] = []
  for (const entity of entities) {
    const start = entity.offset
    const end = start + entity.length
    if (!Number.isInteger(start) || !Number.isInteger(entity.length) || start < 0 || end > text.length || end <= start) {
      continue
    }

    if (entity.type === 'text_link' && entity.url) {
      replacements.push({ start, end, target: entity.url })
    } else if (entity.type === 'text_mention' && entity.user?.id != null) {
      replacements.push({ start, end, target: `tg://user?id=${entity.user.id}` })
    }
  }

  // Work backwards so Telegram's UTF-16 offsets remain valid after inserts.
  // Link entities should not overlap, but skip malformed overlaps defensively.
  replacements.sort((a, b) => b.start - a.start || b.end - a.end)
  let result = text
  let nextStart = text.length
  for (const replacement of replacements) {
    if (replacement.end > nextStart) continue
    const label = text.slice(replacement.start, replacement.end)
    // Forwarded channel posts sometimes contain attribution links attached
    // only to spaces/newlines or zero-width characters. They carry no visible
    // label and would otherwise leak into the prompt as noisy `[ ](url)` links.
    if (label.replace(/[\s\u200B-\u200D\u2060\uFEFF]/gu, '') === '') continue
    const linked = `[${markdownLabel(label)}](${markdownTarget(replacement.target)})`
    result = result.slice(0, replacement.start) + linked + result.slice(replacement.end)
    nextStart = replacement.start
  }
  return result
}

type ForwardOriginLike = {
  type?: string
  chat?: { title?: string; username?: string }
  sender_chat?: { title?: string; username?: string }
  sender_user?: { first_name?: string; username?: string }
  sender_user_name?: string
  message_id?: number
}

/** One-line note about where a forwarded message came from (with a t.me link
 *  for public channels), so the agent can tell a forwarded post from the
 *  user's own words. Empty for non-forwarded messages. */
export function forwardNote(origin: ForwardOriginLike | undefined): string {
  if (!origin) return ''
  switch (origin.type) {
    case 'channel': {
      const u = origin.chat?.username
      const title = origin.chat?.title ?? (u ? `@${u}` : 'канал')
      return u && origin.message_id != null
        ? `[Переслано из канала «${title}»: https://t.me/${u}/${origin.message_id}]`
        : `[Переслано из канала «${title}»]`
    }
    case 'chat':
      return `[Переслано из чата «${origin.sender_chat?.title ?? 'чат'}»]`
    case 'user': {
      const u = origin.sender_user
      return `[Переслано от ${u?.username ? `@${u.username}` : (u?.first_name ?? 'пользователя')}]`
    }
    case 'hidden_user':
      return `[Переслано от ${origin.sender_user_name ?? 'пользователя'}]`
    default:
      return '[Пересланное сообщение]'
  }
}

/** Content kinds the daemon has no dedicated handler for. Service messages
 *  (topic created/edited, pins, members…) are deliberately not listed. */
const UNSUPPORTED_CONTENT_KINDS = [
  'rich_message', 'widget', 'story', 'poll', 'paid_media', 'checklist', 'location', 'venue', 'contact',
  'dice', 'game', 'giveaway', 'giveaway_winners', 'invoice',
]

/** Kind of a message that slipped past the typed handlers, or undefined for
 *  service messages that should stay ignored. A forwarded message always
 *  counts: dropping it silently looks like the bot lost the user's post. */
export function unsupportedMessageKind(message: Record<string, unknown>): string | undefined {
  const kind = UNSUPPORTED_CONTENT_KINDS.find(k => message[k] != null)
  if (kind) return kind
  if (message.forward_origin != null) return 'unknown'
  if (serviceMessageKind(message)) return undefined
  // Neither a known kind nor a service message: content newer than this code.
  // Ignoring it is how a rich message once vanished without a log line.
  return messageContentKeys(message).length ? 'unknown' : undefined
}

/** Fields any message may carry besides its content: sender, chat, reply,
 *  formatting, flags (Bot API Message; grammy types 3.25). */
const MESSAGE_META_KEYS = new Set([
  'message_id', 'message_thread_id', 'direct_messages_topic', 'from', 'sender_chat', 'sender_tag',
  'sender_boost_count', 'sender_business_bot', 'date', 'business_connection_id', 'chat',
  'is_topic_message', 'forward_origin', 'is_automatic_forward', 'reply_to_message',
  'reply_to_checklist_task_id', 'is_paid_post', 'external_reply', 'quote', 'reply_to_story', 'via_bot',
  'edit_date', 'has_protected_content', 'show_caption_above_media', 'is_from_offline',
  'author_signature', 'link_preview_options', 'effect_id', 'paid_star_count', 'reply_markup',
  'caption', 'caption_entities', 'media_group_id', 'has_media_spoiler', 'text', 'entities',
  'suggested_post_info',
])

/** Service messages: members, pins, topic created/edited (also by our own
 *  renames), payments, gifts, video chats… The daemon logs and ignores them. */
const SERVICE_MESSAGE_KEYS = new Set([
  'new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo', 'delete_chat_photo',
  'group_chat_created', 'supergroup_chat_created', 'channel_chat_created',
  'message_auto_delete_timer_changed', 'migrate_to_chat_id', 'migrate_from_chat_id', 'pinned_message',
  'successful_payment', 'refunded_payment', 'users_shared', 'chat_shared', 'connected_website',
  'write_access_allowed', 'passport_data', 'proximity_alert_triggered', 'boost_added',
  'chat_background_set', 'checklist_tasks_done', 'checklist_tasks_added', 'forum_topic_created',
  'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened', 'general_forum_topic_hidden',
  'general_forum_topic_unhidden', 'giveaway_created', 'giveaway_completed', 'gift', 'gift_upgrade_sent',
  'unique_gift', 'paid_message_price_changed', 'direct_message_price_changed',
  'suggested_post_approved', 'suggested_post_approval_failed', 'suggested_post_declined',
  'suggested_post_paid', 'suggested_post_refunded', 'chat_owner_left', 'chat_owner_changed',
  'video_chat_scheduled', 'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited',
  'web_app_data',
])

/** The service field of a service message (for the log), if it is one. */
export function serviceMessageKind(message: Record<string, unknown>): string | undefined {
  return Object.keys(message).find(k => SERVICE_MESSAGE_KEYS.has(k))
}

/** Names (never values) of a message's non-metadata fields, for the log. */
export function messageContentKeys(message: Record<string, unknown>): string[] {
  return Object.keys(message).filter(k => !MESSAGE_META_KEYS.has(k))
}

type Obj = Record<string, unknown>
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x)
const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '')

/** Plain text of a RichText (Bot API rich messages): a string, an array of RichText (concatenation), or an object
 *  `{ type, text, … }` whose `text` is again a RichText. Links and user mentions keep their target as markdown, like
 *  restoreTelegramLinks does for ordinary messages. */
function richText(x: unknown): string {
  if (typeof x === 'string') return x
  if (Array.isArray(x)) return x.map(richText).join('')
  if (!isObj(x)) return ''
  switch (x.type) {
    case 'custom_emoji': return typeof x.alternative_text === 'string' ? x.alternative_text : ''
    case 'mathematical_expression': return typeof x.expression === 'string' ? x.expression : ''
    case 'anchor': return ''
    case 'button': return richButton(x.button)
  }
  const text = richText(x.text)
  const target = x.type === 'url' ? str(x.url)
    : x.type === 'text_mention' && isObj(x.user) && x.user.id != null ? `tg://user?id=${x.user.id}`
    : ''
  return target ? markdownLink(text, target) : text
}

/** `text` pointing at `target`, as restoreTelegramLinks writes links. */
function markdownLink(text: string, target: string): string {
  if (!text.trim()) return target
  if (text.trim() === target) return text
  return `[${markdownLabel(text)}](${markdownTarget(target)})`
}

/** A RichMessageButton: its label, where it leads (url, web app, login page) and what it copies. Callback and
 *  other buttons are just their label. */
function richButton(btn: unknown): string {
  if (!isObj(btn)) return ''
  const label = richText(btn.text).trim()
  const target = str(btn.url)
    || (isObj(btn.web_app) ? str(btn.web_app.url) : '')
    || (isObj(btn.login_url) ? str(btn.login_url.url) : '')
  const shown = target ? markdownLink(label, target) : label
  const copy = isObj(btn.copy_text) ? str(btn.copy_text.text) : ''
  return copy ? [shown, `(копировать: ${copy})`].filter(Boolean).join(' ') : shown
}

const withCredit = (text: string, credit: string): string => (text && credit ? `${text} — ${credit}` : text || credit)

/** Text and blocks of a rich message (RichMessage.blocks). Known block types are rendered by their schema (nested
 *  lists, quotes, tables, details, captions); an unknown type falls back to collecting every text/label/url in it,
 *  so a future block type is still readable. A photo block contributes its caption and the largest size to download. */
function richMessageText(rich: unknown): { text: string, photoFileId?: string } {
  let photoFileId: string | undefined
  let coverFileId: string | undefined
  const largest = (sizes: unknown): string | undefined => {
    if (!Array.isArray(sizes)) return undefined
    const ok = sizes.filter(isObj).filter(o => typeof o.file_id === 'string' && typeof o.width === 'number')
    if (ok.length === 0) return undefined
    const area = (o: Obj) => (o.width as number) * (typeof o.height === 'number' ? o.height : 1)
    return ok.reduce((a, b) => (area(b) > area(a) ? b : a)).file_id as string
  }
  const notePhoto = (sizes: unknown): void => {
    if (photoFileId === undefined) photoFileId = largest(sizes)
  }
  const line = (x: unknown): string => richText(x).trim()
  // Every output line on its own, so list indents and "> " reach every line of a multi-line block (pre, breaks).
  const lines = (x: unknown): string[] => {
    const t = line(x)
    return t ? t.split('\n') : []
  }
  // RichBlockCaption {text, credit} of media, collages and maps.
  const caption = (c: unknown): string[] => (isObj(c) && !('type' in c)
    ? [withCredit(line(c.text), line(c.credit))].filter(Boolean)
    : lines(c))
  const prefixed = (out: string[], first: string, rest: string): string[] =>
    out.map((l, i) => (i === 0 ? first : rest) + l)

  const blocks = (list: unknown): string[] => (Array.isArray(list) ? list.flatMap(block) : block(list))
  const block = (b: unknown): string[] => {
    if (typeof b === 'string' || (Array.isArray(b))) return lines(b)
    if (!isObj(b)) return []
    switch (b.type) {
      case 'paragraph':
      case 'heading':
      case 'pre':
      case 'footer':
        return lines(b.text)
      case 'pullquote':
        return [withCredit(line(b.text), line(b.credit))].filter(Boolean).flatMap(l => l.split('\n'))
      case 'mathematical_expression':
        return [str(b.expression)].filter(Boolean)
      case 'divider':
      case 'anchor':
        return []
      case 'list': {
        const items = Array.isArray(b.items) ? b.items : []
        return items.flatMap(item => {
          if (!isObj(item)) return []
          const box = item.has_checkbox ? (item.is_checked ? '☑' : '☐') : ''
          // Older payloads (and our own tests) put the item's text straight on the item.
          const body = item.blocks != null ? blocks(item.blocks) : lines(item.text)
          const head = [box, str(item.label)].filter(Boolean).join(' ')
          if (body.length === 0) return head ? [head] : []
          return head ? prefixed(body, `${head} `, '  ') : body
        })
      }
      case 'blockquote':
      case 'expandable_blockquote': {
        // 10.5 replaced expandable_blockquote.text with blocks; read both.
        const body = b.blocks != null ? blocks(b.blocks) : lines(b.text)
        const credit = line(b.credit)
        return [...body, ...(credit ? [`— ${credit}`] : [])].map(l => `> ${l}`)
      }
      case 'collage':
      case 'slideshow':
        return [...blocks(b.blocks), ...caption(b.caption)]
      case 'details':
        return [...lines(b.summary), ...blocks(b.blocks)]
      case 'table': {
        const rows = Array.isArray(b.cells) ? b.cells : []
        const out = rows.map(row => (Array.isArray(row) ? row.map(c => (isObj(c) ? line(c.text) : '')).join(' | ') : ''))
          .filter(r => r.replace(/[\s|]/g, ''))
        // A table's caption is plain RichText, not a RichBlockCaption.
        return [...out, ...lines(b.caption)]
      }
      case 'map': {
        const loc = isObj(b.location) ? b.location : undefined
        const at = loc && typeof loc.latitude === 'number' && typeof loc.longitude === 'number'
          ? [`(геопозиция) ${loc.latitude}, ${loc.longitude}`] : []
        return [...at, ...caption(b.caption)]
      }
      case 'buttons': {
        const buttons = Array.isArray(b.buttons) ? b.buttons : []
        return buttons.map(richButton).filter(Boolean)
      }
      case 'photo':
        notePhoto(b.photo)
        return caption(b.caption)
      case 'video':
        // Its cover is the picture to show when the message has no photo.
        if (coverFileId === undefined && isObj(b.video)) coverFileId = largest(b.video.cover)
        return caption(b.caption)
      case 'animation':
      case 'audio':
      case 'document':
      case 'voice_note':
        return caption(b.caption)
    }
    // Unknown block type: take what reads as text anywhere inside it.
    const out: string[] = []
    const walk = (x: unknown): void => {
      if (Array.isArray(x)) {
        notePhoto(x)
        x.forEach(walk)
        return
      }
      if (!isObj(x)) return
      const label = str(x.label)
      const text = line(x.text)
      if (text) out.push(label ? `${label} ${text}` : text)
      else if (label) out.push(label)
      const url = str(x.url)
      if (url && !text) out.push(url)
      for (const [k, v] of Object.entries(x)) {
        if (k !== 'text' && k !== 'label' && (Array.isArray(v) || isObj(v))) walk(v)
      }
    }
    walk(b)
    return out
  }

  const root = isObj(rich) && rich.blocks != null ? rich.blocks : rich
  const text = blocks(root).join('\n')
  const picture = photoFileId ?? coverFileId
  return picture ? { text, photoFileId: picture } : { text }
}

const htmlText = (html: string): string =>
  html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim()

/** What the agent can read in a message the typed handlers skipped: rich messages, polls, places, contacts, dice,
 *  checklists, games, invoices, widgets. Empty text means there is nothing to read (a story: the Bot API gives only
 *  its id). photoFileId — a picture worth downloading (first photo block of a rich message). */
export function readableContent(message: Obj): { text: string, photoFileId?: string } {
  const out: string[] = []
  let photoFileId: string | undefined
  if (message.rich_message != null) {
    const r = richMessageText(message.rich_message)
    if (r.text) out.push(r.text)
    photoFileId = r.photoFileId
  }
  const poll = message.poll
  if (isObj(poll)) {
    const opts = Array.isArray(poll.options) ? poll.options.filter(isObj).map(o => {
      const votes = typeof o.voter_count === 'number' ? ` — ${o.voter_count}` : ''
      return `• ${str(o.text)}${votes}`
    }) : []
    out.push(`(${poll.type === 'quiz' ? 'викторина' : 'опрос'}) ${str(poll.question)}`, ...opts)
  }
  const checklist = message.checklist
  if (isObj(checklist)) {
    const tasks = Array.isArray(checklist.tasks) ? checklist.tasks.filter(isObj).map(t => `${t.completion_date || t.completed_by_user ? '☑' : '☐'} ${str(t.text)}`) : []
    out.push(`(чек-лист) ${str(checklist.title)}`, ...tasks)
  }
  const venue = message.venue
  const location = isObj(venue) ? venue.location : message.location
  if (isObj(venue)) out.push(`(место) ${str(venue.title)}${str(venue.address) ? `, ${str(venue.address)}` : ''}`)
  if (isObj(location) && typeof location.latitude === 'number' && typeof location.longitude === 'number') {
    out.push(`(геопозиция) ${location.latitude}, ${location.longitude} — https://maps.google.com/?q=${location.latitude},${location.longitude}`)
  }
  const contact = message.contact
  if (isObj(contact)) out.push(`(контакт) ${[str(contact.first_name), str(contact.last_name)].filter(Boolean).join(' ')} ${str(contact.phone_number)}`.trim())
  const dice = message.dice
  if (isObj(dice)) out.push(`(кубик ${str(dice.emoji)}) выпало ${dice.value}`)
  const game = message.game
  if (isObj(game)) out.push(`(игра) ${str(game.title)}${str(game.description) ? ` — ${str(game.description)}` : ''}`)
  const invoice = message.invoice
  if (isObj(invoice)) out.push(`(счёт) ${str(invoice.title)} — ${str(invoice.description)}, ${typeof invoice.total_amount === 'number' ? invoice.total_amount : ''} ${str(invoice.currency)}`.trim())
  const widget = message.widget
  if (isObj(widget) && typeof widget.html === 'string') {
    const t = htmlText(widget.html)
    if (t) out.push(`(виджет) ${t.slice(0, 2000)}`)
  }
  const paid = message.paid_media
  if (isObj(paid)) out.push(`(платный контент${Array.isArray(paid.paid_media) ? `, ${paid.paid_media.length} шт.` : ''}: сам контент боту не виден)`)
  return { text: out.filter(Boolean).join('\n'), photoFileId }
}

/** A single newline in Telegram rich markdown is a soft break: «line\n• item» renders as «line • item», and
 *  answers turn into one long sheet (owner's screenshot 2026-12-03; the same fix lives in ticket-bot keepLineBreaks).
 *  Give every line that is followed by a non-empty line a hard break (two trailing spaces). Code fences stay. */
export function keepLineBreaks(md: string): string {
  const lines = md.split('\n')
  let inCode = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('```')) { inCode = !inCode; continue }
    if (inCode || i + 1 >= lines.length) continue
    const cur = lines[i].replace(/[ \t]+$/, '')
    const next = lines[i + 1].trim()
    if (cur !== '' && next !== '' && !next.startsWith('```')) lines[i] = cur + '  '
  }
  return lines.join('\n')
}
