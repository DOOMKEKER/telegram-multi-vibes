import { basename } from 'path'

export const TOPIC_TITLE_ENVELOPE_PREFIX = '[[TG_TITLE:'

/** Curated subset verified against Telegram's default forum-topic icon pack. */
export const TOPIC_ICON_EMOJIS = [
  '💬', '💡', '⚡️', '🎙', '🗣', '📝', '📆', '📁', '🔎', '📣',
  '🔥', '❤️', '❓', '📈', '📉', '💰', '🎮', '💻', '📱', '🚗',
  '🏠', '🎉', '🏆', '🎬', '🎵', '📚', '👀', '✈️', '🧳', '🛒',
  '🤖', '🎓', '🔬', '💼', '🧪', '🩺', '🎨', '✅', '🧠',
] as const

export const TOPIC_TITLE_DEVELOPER_INSTRUCTION = [
  'This is the first turn in a new Telegram topic.',
  'Start your final answer with exactly one metadata line in this format:',
  '[[TG_TITLE: <one fitting emoji> <concise semantic title>]]',
  `Choose the emoji only from this list: ${TOPIC_ICON_EMOJIS.join(' ')}`,
  'Use the user\'s language and 1-3 meaningful words after the emoji (40 characters maximum).',
  'Summarize the actual task; do not copy the opening sentence or include personal data.',
  'For example, a request about comparing ways to move boxes should use [[TG_TITLE: 🚗 Переезд]].',
  'Continue with the normal answer on the next line and never mention this metadata.',
].join(' ')

export type ParsedTopicReply = {
  text: string
  title?: string
  /** While streaming, true means the accumulated text is only a partial envelope. */
  pending: boolean
}

type DomainRule = {
  pattern: RegExp
  emoji: string
  ru: string
  en: string
}

const DOMAIN_RULES: DomainRule[] = [
  { pattern: /(?:переезд|переезж|переех|перевез|перевоз|грузчик|moving|relocat)/iu, emoji: '🚗', ru: 'Переезд', en: 'Moving' },
  { pattern: /(?:путешеств|поездк|отпуск|авиабилет|отел|travel|trip|flight|hotel)/iu, emoji: '✈️', ru: 'Путешествие', en: 'Travel' },
  { pattern: /(?:впн|vpn|сервер|ssh|инфраструкт|deploy|deployment)/iu, emoji: '💻', ru: 'Инфраструктура', en: 'Infrastructure' },
  { pattern: /(?:ошибк|баг|код|репозитор|api|typescript|javascript|python|debug|bug|code)/iu, emoji: '💻', ru: 'Разработка', en: 'Development' },
  { pattern: /(?:таблиц|excel|xlsx|csv|аналитик|метрик|дашборд|analytics|metric|dashboard)/iu, emoji: '📈', ru: 'Аналитика', en: 'Analytics' },
  { pattern: /(?:документ|отч[её]т|word|docx|pdf|document|report)/iu, emoji: '📝', ru: 'Документы', en: 'Documents' },
  { pattern: /(?:бюджет|финанс|деньг|стоимост|эконом|budget|finance|cost|price)/iu, emoji: '💰', ru: 'Бюджет', en: 'Budget' },
  { pattern: /(?:ремонт|квартир|интерьер|дом\b|renovat|apartment|interior|home\b)/iu, emoji: '🏠', ru: 'Дом', en: 'Home' },
  { pattern: /(?:здоров|врач|медиц|симптом|health|doctor|medical|symptom)/iu, emoji: '🩺', ru: 'Здоровье', en: 'Health' },
  { pattern: /(?:купить|выбрать|сравнить|рынок|авито|market|buy|choose|compare)/iu, emoji: '🔎', ru: 'Выбор', en: 'Research' },
  { pattern: /(?:план|задач|расписан|schedule|plan|task)/iu, emoji: '📆', ru: 'План', en: 'Plan' },
]

const STOP_WORDS = new Set([
  'я', 'мы', 'мне', 'нам', 'мой', 'моя', 'мои', 'наш', 'наша', 'наши',
  'ты', 'вы', 'тебе', 'вам', 'это', 'этот', 'эта', 'эти', 'чтобы', 'как',
  'нужно', 'надо', 'хочу', 'хотим', 'пожалуйста', 'можешь', 'можете',
  'сделай', 'сделайте', 'изучи', 'изучите', 'исследуй', 'посмотри', 'проверь',
  'найди', 'подскажи', 'сравни', 'расскажи', 'помоги', 'лучше', 'дешевле',
  'i', 'we', 'me', 'us', 'my', 'our', 'you', 'this', 'that', 'please', 'need',
  'want', 'could', 'would', 'can', 'do', 'make', 'study', 'research', 'look',
  'check', 'find', 'tell', 'help', 'compare', 'how', 'what', 'the', 'a', 'an',
])

const EMOJI_RE = /\p{Extended_Pictographic}/u
const REGIONAL_INDICATOR_RE = /\p{Regional_Indicator}/u
const KEYCAP_RE = /\u20E3/u
const ALLOWED_ICON_KEYS = new Set(TOPIC_ICON_EMOJIS.map(topicIconKey))

export function topicIconKey(emoji: string): string {
  return emoji.normalize('NFC').replace(/[\uFE0E\uFE0F]/g, '')
}

function isRussian(text: string): boolean {
  return /[а-яё]/iu.test(text)
}

function matchingDomain(text: string): DomainRule | undefined {
  return DOMAIN_RULES.find(rule => rule.pattern.test(text))
}

function titleEmoji(text: string): string {
  return matchingDomain(text)?.emoji ?? '💬'
}

function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), part => part.segment)
  }
  return Array.from(text)
}

function isEmojiGrapheme(text: string): boolean {
  return EMOJI_RE.test(text) || REGIONAL_INDICATOR_RE.test(text) || KEYCAP_RE.test(text)
}

/** Truncate without splitting surrogate pairs, variation selectors, or ZWJ emoji. */
export function truncateTopicTitle(text: string, max: number): string {
  const limit = Math.max(1, max)
  const parts = graphemes(text)
  if (parts.length <= limit) return text
  if (limit === 1) return '…'
  return parts.slice(0, limit - 1).join('').trimEnd() + '…'
}

function decorateTopicTitle(icon: string, name: string, max: number): string {
  return `${icon} ${truncateTopicTitle(name.trim(), max)}`
}

function hasSensitiveIdentifier(text: string): boolean {
  return /https?:\/\/|www\.|\S+@\S+|@[a-z0-9_]{3,}|\+?\d[\d ()-]{6,}\d/iu.test(text)
}

/** Validate a model-produced title and ensure it has a visible emoji. */
export function normalizeTopicTitle(raw: string | undefined, sourceText = '', max = 64): string | undefined {
  if (!raw) return undefined
  const title = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`«»]+|["'`«».,;:!?]+$/g, '')
  if (!title || hasSensitiveIdentifier(title)) return undefined

  const titleParts = graphemes(title)
  const proposedIcon = titleParts.find(isEmojiGrapheme)
  const cleanTitle = titleParts.filter(part => !isEmojiGrapheme(part)).join('')
    .replace(/[\uFE0F\u200D]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const semantic = cleanTitle.match(/[\p{L}\p{N}][\p{L}\p{N}._+-]*/gu) ?? []
  if (semantic.length < 1 || semantic.length > 5) return undefined
  const icon = proposedIcon && ALLOWED_ICON_KEYS.has(topicIconKey(proposedIcon))
    ? proposedIcon
    : titleEmoji(`${sourceText} ${cleanTitle}`)
  return decorateTopicTitle(icon, cleanTitle, max)
}

export type TopicTitleParts = {
  /** Plain topic name. Never contains the leading decorative emoji. */
  name: string
  /** Unicode lookup key for Telegram's separate custom-emoji icon field. */
  iconEmoji?: string
}

/** Split our internal decorated representation before calling editForumTopic. */
export function splitTopicTitle(title: string, max = 64): TopicTitleParts | undefined {
  const parts = graphemes(title.trim())
  if (!parts.length) return undefined
  const first = parts[0]
  const iconEmoji = isEmojiGrapheme(first) ? first : undefined
  const name = truncateTopicTitle(
    (iconEmoji ? parts.slice(1) : parts).filter(part => !isEmojiGrapheme(part)).join('').trim(),
    max,
  )
  if (!name) return undefined
  return { name, iconEmoji }
}

function pathTitle(text: string, max: number): string | undefined {
  const match = text.match(/^\s*\/cd\s+(["'`]?)(.+?)\1\s*$/im)
  if (!match) return undefined
  const clean = match[2].replace(/[\\/]+$/, '')
  const leaf = basename(clean)
  return leaf ? decorateTopicTitle('📁', leaf, max) : undefined
}

function genericFallback(text: string, max: number): string | undefined {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+|\S+@\S+/giu, ' ')
    .replace(/[^\p{L}\p{N}_.+-]+/gu, ' ')
    .trim()
  if (!cleaned) return undefined
  const words = cleaned
    .split(/\s+/)
    .filter(word => !STOP_WORDS.has(word.toLocaleLowerCase()) && word.length > 1)
    .slice(0, 3)
  if (!words.length) return undefined
  const phrase = words.join(' ')
  const label = phrase.charAt(0).toLocaleUpperCase() + phrase.slice(1)
  return decorateTopicTitle(titleEmoji(text), label, max)
}

/** Deterministic no-network fallback when the agent omits/mangles its envelope. */
export function inferFallbackTopicTitle(
  texts: string[],
  attachmentName?: string,
  max = 64,
): string | undefined {
  for (const text of texts) {
    const fromPath = pathTitle(text, max)
    if (fromPath) return fromPath
  }
  const source = texts.join('\n').trim()
  if (source) {
    const domain = matchingDomain(source)
    if (domain) {
      const label = isRussian(source) ? domain.ru : domain.en
      return decorateTopicTitle(domain.emoji, label, max)
    }
    const fallback = genericFallback(source, max)
    if (fallback) return fallback
  }
  return attachmentName ? decorateTopicTitle('📁', attachmentName, max) : undefined
}

const LEADING_ENVELOPE_RE = /^\s*\[\[TG_TITLE:\s*([^\]\r\n]+?)\s*\]\][ \t]*(?:\r?\n)?/i
const ANY_ENVELOPE_RE = /(?:^|\r?\n)[ \t]*\[\[TG_TITLE:\s*([^\]\r\n]+?)\s*\]\][ \t]*(?=\r?\n|$)/i

/**
 * Remove the hidden first-line title envelope. During streaming, partial
 * envelope bytes stay hidden so Telegram never flashes internal metadata.
 */
export function parseTopicTitleReply(
  raw: string,
  sourceText = '',
  max = 64,
  final = false,
): ParsedTopicReply {
  const leading = raw.match(LEADING_ENVELOPE_RE)
  if (leading) {
    return {
      text: raw.slice(leading[0].length),
      title: normalizeTopicTitle(leading[1], sourceText, max),
      pending: false,
    }
  }

  const candidate = raw.trimStart().toLocaleUpperCase()
  const prefix = TOPIC_TITLE_ENVELOPE_PREFIX.toLocaleUpperCase()
  if (!final && candidate && (prefix.startsWith(candidate) || (candidate.startsWith(prefix) && !candidate.includes(']]')))) {
    return { text: '', pending: true }
  }

  // Be forgiving at completion if a model put the metadata line later.
  if (final) {
    const anywhere = raw.match(ANY_ENVELOPE_RE)
    if (anywhere && anywhere.index != null) {
      const before = raw.slice(0, anywhere.index)
      const after = raw.slice(anywhere.index + anywhere[0].length)
      return {
        text: `${before}${after}`.replace(/^\r?\n/, '').trimEnd(),
        title: normalizeTopicTitle(anywhere[1], sourceText, max),
        pending: false,
      }
    }
  }
  return { text: raw, pending: false }
}
