/**
 * Who hears about a failure: an inbound message from an allowed sender that
 * the daemon could not process gets an error notice in the same chat/topic;
 * anyone else only gets a log line.
 */

export type SenderPolicy = {
  allowFrom: string[]
  groups: Record<string, {
    allowFrom?: string[]
    topics?: Record<string, { enabled?: boolean; allowFrom?: string[] }>
  }>
}

export type Sender = {
  senderId: string
  chatType: string | undefined
  chatId: string
  threadId?: number
}

/** The gate's allowlists (DM allowFrom; a group's or topic's allowFrom), without
 *  its dmPolicy, pairing and mention checks: an error in a reply or button
 *  handler concerns a sender the bot already serves. Also gates buttons. */
export function senderAllowed(access: SenderPolicy, s: Sender): boolean {
  if (!s.senderId) return false
  if (s.chatType === 'private') return access.allowFrom.includes(s.senderId)
  if (s.chatType !== 'group' && s.chatType !== 'supergroup') return false
  const policy = access.groups[s.chatId]
  if (!policy) return false
  const topic = s.threadId != null ? policy.topics?.[String(s.threadId)] : undefined
  if (topic?.enabled === false) return false
  const allowed = topic?.allowFrom ?? policy.allowFrom ?? []
  return allowed.length === 0 || allowed.includes(s.senderId)
}

/** Error text safe for logs and chats: the bot token (it appears in file
 *  download URLs) never leaves the process. */
export function redactSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('<token>') : text
}

const NOTICE_MAX = 600

export function failureNotice(lead: string, err: unknown, secret: string | undefined): string {
  const raw = err instanceof Error ? err.message : String(err)
  const detail = redactSecret(raw, secret).trim()
  const short = detail.length > NOTICE_MAX ? `${detail.slice(0, NOTICE_MAX)}…` : detail
  return short ? `⚠️ ${lead}: ${short}` : `⚠️ ${lead}.`
}
