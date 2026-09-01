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
