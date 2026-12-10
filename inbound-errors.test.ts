import { expect, test } from 'bun:test'
import { failureNotice, redactSecret, senderAllowed, type SenderPolicy } from './inbound-errors'

const access: SenderPolicy = {
  allowFrom: ['10'],
  groups: {
    '-100': { allowFrom: ['20'], topics: { '5': { enabled: false }, '6': { allowFrom: ['30'] } } },
    '-200': { allowFrom: [] },
  },
}

test('error notices go only to senders the bot serves; strangers get none', () => {
  expect(senderAllowed(access, { senderId: '10', chatType: 'private', chatId: '10' })).toBe(true)
  expect(senderAllowed(access, { senderId: '99', chatType: 'private', chatId: '99' })).toBe(false)
  expect(senderAllowed(access, { senderId: '20', chatType: 'supergroup', chatId: '-100' })).toBe(true)
  expect(senderAllowed(access, { senderId: '10', chatType: 'supergroup', chatId: '-100' })).toBe(false)
  expect(senderAllowed(access, { senderId: '20', chatType: 'supergroup', chatId: '-100', threadId: 5 })).toBe(false)
  expect(senderAllowed(access, { senderId: '30', chatType: 'supergroup', chatId: '-100', threadId: 6 })).toBe(true)
  expect(senderAllowed(access, { senderId: '20', chatType: 'supergroup', chatId: '-100', threadId: 6 })).toBe(false)
  expect(senderAllowed(access, { senderId: '77', chatType: 'group', chatId: '-200' })).toBe(true)
  expect(senderAllowed(access, { senderId: '77', chatType: 'group', chatId: '-300' })).toBe(false)
  expect(senderAllowed(access, { senderId: '10', chatType: 'channel', chatId: '-400' })).toBe(false)
  expect(senderAllowed(access, { senderId: '', chatType: 'private', chatId: '10' })).toBe(false)
})

test('the bot token never reaches a notice or a log line', () => {
  const token = '123456:SECRET'
  expect(redactSecret(`GET https://api.telegram.org/file/bot${token}/x failed`, token))
    .toBe('GET https://api.telegram.org/file/bot<token>/x failed')
  const notice = failureNotice('Не удалось обработать сообщение', new Error(`fetch bot${token}/a`), token)
  expect(notice).toBe('⚠️ Не удалось обработать сообщение: fetch bot<token>/a')
  expect(notice).not.toContain('SECRET')
  expect(failureNotice('Сбой', 'x'.repeat(700), token).length).toBeLessThan(620)
  expect(failureNotice('Сбой', new Error(''), token)).toBe('⚠️ Сбой.')
})
