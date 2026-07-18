import { describe, expect, test } from 'bun:test'
import {
  inferFallbackTopicTitle,
  normalizeTopicTitle,
  parseTopicTitleReply,
  splitTopicTitle,
  topicIconKey,
  truncateTopicTitle,
} from './topic-title'

describe('topic title inference', () => {
  test('summarizes the reported moving request', () => {
    const prompt = [
      'Мне нужно, чтобы ты изучил рынок переезда',
      'Нам нужно переехать без мебели, будет только стол 180 см в длину. Все остальное коробки.',
      'Изучи, как лучше и дешевле перевезти вещи, какой компанией, либо найти перевозчика на Авито.',
    ].join('\n')
    expect(inferFallbackTopicTitle([prompt])).toBe('🚗 Переезд')
  })

  test('recognizes moving from inflected verbs', () => {
    expect(inferFallbackTopicTitle(['Как дешевле перевезти коробки и стол 180 см в новую квартиру?']))
      .toBe('🚗 Переезд')
  })

  test('uses a project folder for /cd', () => {
    expect(inferFallbackTopicTitle(['/cd /Users/mecha/dev/telegram-multi-vibes/']))
      .toBe('📁 telegram-multi-vibes')
  })

  test('uses an attachment when there is no text', () => {
    expect(inferFallbackTopicTitle([], 'смета.xlsx')).toBe('📁 смета.xlsx')
  })
})

describe('topic title envelope', () => {
  test('extracts the title and hides metadata from the reply', () => {
    const parsed = parseTopicTitleReply(
      '[[TG_TITLE: 🚗 Переезд]]\nСравню варианты перевозки.',
      'Нужно переехать',
      64,
      true,
    )
    expect(parsed).toEqual({
      text: 'Сравню варианты перевозки.',
      title: '🚗 Переезд',
      pending: false,
    })
  })

  test('never exposes a partial envelope while streaming', () => {
    const full = '[[TG_TITLE: 🚗 Переезд]]'
    for (let i = 1; i < full.length; i++) {
      expect(parseTopicTitleReply(full.slice(0, i)).text).toBe('')
    }
  })

  test('leaves ordinary replies untouched', () => {
    expect(parseTopicTitleReply('Обычный ответ', '', 64, true)).toEqual({
      text: 'Обычный ответ',
      pending: false,
    })
  })

  test('maps an unsupported emoji to an allowed semantic icon', () => {
    expect(normalizeTopicTitle('🚚 Переезд', 'переезд')).toBe('🚗 Переезд')
  })

  test('separates the icon from the plain Telegram topic name', () => {
    expect(splitTopicTitle('🚗 Переезд')).toEqual({
      name: 'Переезд',
      iconEmoji: '🚗',
    })
  })

  test('matches Telegram emoji regardless of variation selector', () => {
    expect(topicIconKey('✈️')).toBe(topicIconKey('✈'))
  })

  test('removes trailing and duplicate emoji from the plain name', () => {
    const normalized = normalizeTopicTitle('Переезд 🚗 📦', 'переезд')
    expect(normalized).toBe('🚗 Переезд')
    expect(splitTopicTitle(normalized!)).toEqual({
      name: 'Переезд',
      iconEmoji: '🚗',
    })
  })

  test('removes flags and keycaps instead of leaking them into name', () => {
    const normalized = normalizeTopicTitle('🇷🇺 Поездка 1️⃣', 'поездка')
    expect(normalized).toBe('✈️ Поездка')
    expect(splitTopicTitle(normalized!)).toEqual({
      name: 'Поездка',
      iconEmoji: '✈️',
    })
  })

  test('rejects an emoji-only title', () => {
    expect(normalizeTopicTitle('🚗', 'переезд')).toBeUndefined()
  })

  test('applies the limit to the name, not to the separate icon', () => {
    const normalized = normalizeTopicTitle(`🚗 ${'а'.repeat(17)}`, '', 16)
    expect(normalized).toBe(`🚗 ${'а'.repeat(15)}…`)
    expect(splitTopicTitle(normalized!, 16)?.name).toBe(`${'а'.repeat(15)}…`)
  })
})

describe('unicode-safe limits', () => {
  test('does not split an emoji at the boundary', () => {
    expect(truncateTopicTitle(`${'а'.repeat(14)}🚚xxx`, 16)).toBe(`${'а'.repeat(14)}🚚…`)
  })
})
