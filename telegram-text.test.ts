import { expect, test } from 'bun:test'
import {
  forwardNote,
  keepLineBreaks,
  messageContentKeys,
  readableContent,
  restoreTelegramLinks,
  serviceMessageKind,
  unsupportedMessageKind,
} from './telegram-text'

test('keeps Telegram text unchanged when it has no hidden links', () => {
  expect(restoreTelegramLinks('обычный текст', [])).toBe('обычный текст')
})

test('restores text_link entities as inline Markdown links', () => {
  const text = 'Откройте Skill Creator и Grill Me'
  expect(restoreTelegramLinks(text, [
    { type: 'text_link', offset: 9, length: 13, url: 'https://example.com/skill-creator' },
    { type: 'text_link', offset: 25, length: 8, url: 'https://example.com/grill-me' },
  ])).toBe(
    'Откройте [Skill Creator](https://example.com/skill-creator) и [Grill Me](https://example.com/grill-me)',
  )
})

test('uses Telegram UTF-16 offsets correctly when emoji precede a link', () => {
  const text = '💸 Где копать? Best Skills'
  const label = 'Best Skills'
  expect(restoreTelegramLinks(text, [
    {
      type: 'text_link',
      offset: text.indexOf(label),
      length: label.length,
      url: 'https://example.com/best-skills',
    },
  ])).toBe('💸 Где копать? [Best Skills](https://example.com/best-skills)')
})

test('restores hidden text mentions and escapes Markdown delimiters', () => {
  expect(restoreTelegramLinks('[автор]', [
    { type: 'text_mention', offset: 0, length: 7, user: { id: 42 } },
  ])).toBe('[\\[автор\\]](tg://user?id=42)')
})

test('ignores invalid and overlapping link ranges', () => {
  expect(restoreTelegramLinks('abcdef', [
    { type: 'text_link', offset: 1, length: 3, url: 'https://first.example' },
    { type: 'text_link', offset: 2, length: 3, url: 'https://overlap.example' },
    { type: 'text_link', offset: 20, length: 2, url: 'https://invalid.example' },
  ])).toBe('ab[cde](https://overlap.example)f')
})

test('drops attribution links attached only to whitespace or invisible text', () => {
  expect(restoreTelegramLinks('Заголовок \n\u200bТекст', [
    { type: 'text_link', offset: 10, length: 1, url: 'https://t.me/source' },
    { type: 'text_link', offset: 11, length: 1, url: 'https://t.me/source' },
  ])).toBe('Заголовок \n\u200bТекст')
})

test('describes forwarded channel posts with a public link', () => {
  expect(forwardNote({ type: 'channel', chat: { title: 'Ряды Фурье', username: 'Fourier_series' }, message_id: 978 }))
    .toBe('[Переслано из канала «Ряды Фурье»: https://t.me/Fourier_series/978]')
  expect(forwardNote({ type: 'channel', chat: { title: 'Закрытый' }, message_id: 5 })).toBe('[Переслано из канала «Закрытый»]')
  expect(forwardNote({ type: 'user', sender_user: { first_name: 'Аня' } })).toBe('[Переслано от Аня]')
  expect(forwardNote({ type: 'hidden_user', sender_user_name: 'Боб' })).toBe('[Переслано от Боб]')
  expect(forwardNote(undefined)).toBe('')
})

test('flags unhandled content and forwards but ignores service messages', () => {
  expect(unsupportedMessageKind({ message_id: 1, poll: {} })).toBe('poll')
  expect(unsupportedMessageKind({ message_id: 1, story: {}, forward_origin: {} })).toBe('story')
  expect(unsupportedMessageKind({ message_id: 1, forward_origin: { type: 'channel' } })).toBe('unknown')
  expect(unsupportedMessageKind({ message_id: 1, forum_topic_edited: { name: 'x' } })).toBeUndefined()
  expect(unsupportedMessageKind({ message_id: 1, pinned_message: {} })).toBeUndefined()
})

test('reads rich messages, polls, places, contacts, dice and widgets', () => {
  expect(unsupportedMessageKind({ message_id: 1, rich_message: {} })).toBe('rich_message')
  const rich = readableContent({ rich_message: { blocks: [
    { type: 'paragraph', text: 'Стерлинг — новозеландец' },
    { type: 'list', items: [{ label: '1.', text: 'вырубил Блаховича' }, { text: 'серия 11-0' }] },
    { type: 'photo', photo: [{ file_id: 'small', width: 90, height: 90 }, { file_id: 'big', width: 800, height: 600 }], caption: { text: 'Стерлинг' } },
    { type: 'link', url: 'https://ufc.com/x' },
  ] } })
  expect(rich.text).toBe('Стерлинг — новозеландец\n1. вырубил Блаховича\nсерия 11-0\nСтерлинг\nhttps://ufc.com/x')
  expect(rich.photoFileId).toBe('big')
  expect(readableContent({ poll: { question: 'Кто победит?', options: [{ text: 'Иржи', voter_count: 2 }, { text: 'Наваджо', voter_count: 5 }] } }).text)
    .toBe('(опрос) Кто победит?\n• Иржи — 2\n• Наваджо — 5')
  expect(readableContent({ venue: { title: 'Бар', address: 'Тверская 1', location: { latitude: 55.75, longitude: 37.61 } } }).text)
    .toBe('(место) Бар, Тверская 1\n(геопозиция) 55.75, 37.61 — https://maps.google.com/?q=55.75,37.61')
  expect(readableContent({ contact: { first_name: 'Аня', phone_number: '+7999' } }).text).toBe('(контакт) Аня +7999')
  expect(readableContent({ dice: { emoji: '🎲', value: 5 } }).text).toBe('(кубик 🎲) выпало 5')
  expect(readableContent({ widget: { html: '<style>b{}</style><b>Казино</b> &amp; ставки<script>x()</script>' } }).text).toBe('(виджет) Казино & ставки')
  expect(readableContent({ story: { id: 3 } }).text).toBe('')
})

test('reads RichText that is an array or nested object, not only a string', () => {
  // Real shape from 2026-12-04: a pasted list whose items are paragraphs with mentions — the old walker kept only "•".
  const list = readableContent({ rich_message: { blocks: [
    { type: 'list', items: [
      { label: '•', blocks: [{ type: 'paragraph', text: ['Alice (', { type: 'mention', text: '@alice', username: 'alice' }, '): ? - иван'] }] },
      { label: '•', blocks: [{ type: 'paragraph', text: { type: 'bold', text: ['Bob', ' — ', { type: 'italic', text: 'петя' }] } }] },
      { label: '•', blocks: [] },
    ] },
  ] } })
  expect(list.text).toBe('• Alice (@alice): ? - иван\n• Bob — петя\n•')

  const rich = readableContent({ rich_message: { blocks: [
    { type: 'heading', size: 2, text: [{ type: 'bold', text: 'План' }] },
    { type: 'paragraph', text: ['см. ', { type: 'url', text: 'доку', url: 'https://example.com/a' }, ' и ',
      { type: 'text_mention', text: 'Петю', user: { id: 123456 } }, ' ', { type: 'custom_emoji', custom_emoji_id: '1', alternative_text: '🔥' }] },
    { type: 'list', items: [
      { label: '1.', has_checkbox: true, is_checked: true, blocks: [{ type: 'paragraph', text: 'настолки' },
        { type: 'list', items: [{ label: '•', blocks: [{ type: 'paragraph', text: 'Brass' }] }] }] },
      { label: '2.', has_checkbox: true, blocks: [{ type: 'paragraph', text: 'квест' }] },
    ] },
    { type: 'blockquote', blocks: [{ type: 'paragraph', text: ['цитата ', { type: 'code', text: 'x' }] }], credit: 'Марат' },
    { type: 'expandable_blockquote', text: 'старый формат' },
    { type: 'table', cells: [[{ text: 'день', is_header: true }, { text: 'что' }], [{ text: ['пн'] }, { text: { type: 'bold', text: 'буузы' } }]] },
    { type: 'details', summary: 'Подробнее', blocks: [{ type: 'paragraph', text: 'скрытое' }] },
    { type: 'divider' },
    { type: 'buttons', buttons: [{ text: 'Открыть', url: 'https://t.me/x' }] },
    { type: 'photo', photo: [{ file_id: 'p1', width: 10, height: 10 }, { file_id: 'p2', width: 100, height: 50 }], caption: { text: ['фото ', { type: 'italic', text: 'зала' }], credit: 'Георгий' } },
  ] } })
  expect(rich.text).toBe([
    'План',
    'см. [доку](https://example.com/a) и [Петю](tg://user?id=123456) 🔥',
    '☑ 1. настолки',
    '  • Brass',
    '☐ 2. квест',
    '> цитата x',
    '> — Марат',
    '> старый формат',
    'день | что',
    'пн | буузы',
    'Подробнее',
    'скрытое',
    '[Открыть](https://t.me/x)',
    'фото зала — Георгий',
  ].join('\n'))
  expect(rich.photoFileId).toBe('p2')
})

test('rich buttons keep what they lead to or copy; captions, multi-line blocks and links stay intact', () => {
  const rich = readableContent({ rich_message: { blocks: [
    { type: 'buttons', buttons: [
      { text: 'Скопировать', copy_text: { text: 'PROMO-123' } },
      { text: 'Апп', web_app: { url: 'https://app.example/x' } },
      { text: 'Войти', login_url: { url: 'https://login.example/x' } },
      { text: 'Колбэк', callback_data: 'cb' },
    ] },
    { type: 'paragraph', text: ['жми ', { type: 'button', button: { text: 'тут', url: 'https://t.me/y' } }] },
    { type: 'table', cells: [[{ text: 'a' }]], caption: { type: 'url', text: 'источник', url: 'https://src.example' } },
    { type: 'blockquote', blocks: [{ type: 'pre', text: 'line1\nline2' }] },
    { type: 'list', items: [
      { label: '1.', blocks: [{ type: 'paragraph', text: 'a\nb' }] },
      { has_checkbox: true, label: '', blocks: [{ type: 'paragraph', text: 'дело' }] },
    ] },
    { type: 'pullquote', text: '', credit: 'Автор' },
    { type: 'collage', blocks: [{ type: 'paragraph', text: 'кадр' }], caption: { text: 'коллаж', credit: 'Вова' } },
    { type: 'map', location: { latitude: 55.75, longitude: 37.62 }, caption: { text: 'тут' } },
    { type: 'paragraph', text: { type: 'url', text: 'клик [x]', url: 'https://e.com/a)b' } },
  ] } })
  expect(rich.text).toBe([
    'Скопировать (копировать: PROMO-123)',
    '[Апп](https://app.example/x)',
    '[Войти](https://login.example/x)',
    'Колбэк',
    'жми [тут](https://t.me/y)',
    'a',
    '[источник](https://src.example)',
    '> line1',
    '> line2',
    '1. a',
    '  b',
    '☐ дело',
    'Автор',
    'кадр',
    'коллаж — Вова',
    '(геопозиция) 55.75, 37.62',
    'тут',
    '[клик \\[x\\]](https://e.com/a\\)b)',
  ].join('\n'))
  expect(rich.photoFileId).toBeUndefined()

  // A video's cover is the picture when there is no photo; a photo wins over it.
  const cover = [{ file_id: 'c1', width: 10, height: 10 }, { file_id: 'c2', width: 640, height: 360 }]
  expect(readableContent({ rich_message: { blocks: [{ type: 'video', video: { file_id: 'v', cover } }] } }).photoFileId).toBe('c2')
  expect(readableContent({ rich_message: { blocks: [
    { type: 'video', video: { file_id: 'v', cover } },
    { type: 'photo', photo: [{ file_id: 'p', width: 1, height: 1 }] },
  ] } }).photoFileId).toBe('p')
})

test('keeps single line breaks in rich markdown', () => {
  expect(keepLineBreaks('Записал:\n• alice\n• bob\n\nДальше')).toBe('Записал:  \n• alice  \n• bob\n\nДальше')
  expect(keepLineBreaks('```\na\nb\n```\nтекст')).toBe('```\na\nb\n```\nтекст')
  expect(keepLineBreaks('строка   \nещё')).toBe('строка  \nещё')
})

test('content newer than the code is flagged, never dropped silently; service messages stay ignored', () => {
  const meta = { message_id: 1, date: 1, chat: { id: 1 }, from: { id: 2 }, message_thread_id: 7 }
  expect(unsupportedMessageKind({ ...meta, brand_new_block: { x: 1 } })).toBe('unknown')
  expect(messageContentKeys({ ...meta, brand_new_block: { x: 1 }, caption: 'c' })).toEqual(['brand_new_block'])
  expect(unsupportedMessageKind({ ...meta, forum_topic_edited: { name: 'x' } })).toBeUndefined()
  expect(serviceMessageKind({ ...meta, forum_topic_edited: { name: 'x' } })).toBe('forum_topic_edited')
  expect(unsupportedMessageKind({ ...meta, new_chat_members: [] })).toBeUndefined()
  expect(unsupportedMessageKind(meta)).toBeUndefined()
})
