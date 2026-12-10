/**
 * Prompts for Telegram messages handed to a topic's agent as one turn: a quick
 * burst (debounced by the daemon) or the batch that waited while the topic's
 * previous turn was running.
 */

export type AttachmentMeta = {
  kind: string
  file_id: string
  size?: number
  mime?: string
  name?: string
}

export type AgentAttachment = AttachmentMeta & {
  path?: string
  error?: string
}

export type AgentInboundItem = {
  chat_id: string
  threadId: number | undefined
  tkey: string | undefined
  messageId: number | undefined
  user: string
  user_id: string
  ts: string
  /** Message text: voice already transcribed, forward note and hidden links restored. */
  text: string
  mediaGroupId?: string
  attachments: AgentAttachment[]
  attachmentDownloads: Promise<AgentAttachment>[]
}

function formatAttachment(a: AgentAttachment): string {
  const bits = [
    `${a.kind}${a.name ? ` "${a.name}"` : ''}`,
    a.path ? `local_path=${a.path}` : undefined,
    a.mime ? `mime=${a.mime}` : undefined,
    a.size != null ? `size_bytes=${a.size}` : undefined,
    a.error ? `download_error=${a.error}` : undefined,
  ].filter(Boolean)
  return `- ${bits.join(' | ')}`
}

function formatBatchItem(item: AgentInboundItem, idx: number, total: number): string {
  const title = total > 1
    ? `${idx + 1}. Message from ${item.user} at ${item.ts}${item.mediaGroupId ? ` media_group=${item.mediaGroupId}` : ''}`
    : `Message from ${item.user} at ${item.ts}${item.mediaGroupId ? ` media_group=${item.mediaGroupId}` : ''}`
  const lines = [title, item.text.trim() || '(no text)']
  if (item.attachments.length) {
    lines.push('', 'Attachments downloaded locally. Use local_path values to inspect files:')
    for (const a of item.attachments) lines.push(formatAttachment(a))
  }
  return lines.join('\n')
}

export function buildAgentBatchPrompt(items: AgentInboundItem[]): string {
  if (items.length === 1 && items[0].attachments.length === 0) return items[0].text
  const total = items.length
  const intro = total > 1
    ? `Telegram batch: ${total} messages arrived close together. Treat them as one user request and answer once.`
    : 'Telegram message with local attachments.'
  return [
    intro,
    '',
    ...items.map((item, idx) => formatBatchItem(item, idx, total)),
  ].join('\n\n')
}

/** Messages that arrived while the topic's previous turn was running. */
export function buildQueuedAgentPrompt(items: AgentInboundItem[]): string {
  const total = items.length
  const intro = total > 1
    ? `While you were working on your previous turn, ${total} new Telegram messages arrived in this topic. Read them together and answer all of them in one reply.`
    : 'While you were working on your previous turn, a new Telegram message arrived in this topic. Answer it now.'
  return [
    intro,
    '',
    ...items.map((item, idx) => formatBatchItem(item, idx, total)),
  ].join('\n\n')
}
