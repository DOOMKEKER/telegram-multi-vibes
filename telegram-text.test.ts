import { expect, test } from 'bun:test'
import { restoreTelegramLinks } from './telegram-text'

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
