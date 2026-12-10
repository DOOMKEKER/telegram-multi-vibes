import { expect, test } from 'bun:test'
import { buildAgentBatchPrompt, buildQueuedAgentPrompt, type AgentInboundItem } from './agent-batch'

function item(messageId: number, text: string, extra: Partial<AgentInboundItem> = {}): AgentInboundItem {
  return {
    chat_id: '1',
    threadId: 7,
    tkey: '7',
    messageId,
    user: '@owner',
    user_id: '1',
    ts: `2026-12-03T19:3${messageId}:00.000Z`,
    text,
    attachments: [],
    attachmentDownloads: [],
    ...extra,
  }
}

test('the batch that waited behind a turn keeps every message, file, voice transcript and album', () => {
  const prompt = buildQueuedAgentPrompt([
    item(1, 'проверь деплой'),
    item(2, 'расшифровка голосового'),
    item(3, '[Переслано из канала «Новости»: https://t.me/news/5]\nтекст поста'),
    item(4, '(photo)', {
      mediaGroupId: 'album-1',
      attachments: [{ kind: 'photo', file_id: 'f', path: '/inbox/a.jpg', mime: 'image/jpeg', size: 10 }],
    }),
  ])
  expect(prompt).toStartWith('While you were working on your previous turn, 4 new Telegram messages arrived')
  expect(prompt).toContain('answer all of them in one reply')
  for (const text of ['проверь деплой', 'расшифровка голосового', 'https://t.me/news/5', 'текст поста']) {
    expect(prompt).toContain(text)
  }
  expect(prompt).toContain('4. Message from @owner')
  expect(prompt).toContain('media_group=album-1')
  expect(prompt).toContain('local_path=/inbox/a.jpg')

  expect(buildQueuedAgentPrompt([item(1, 'одно')])).toContain('a new Telegram message arrived')
})

test('a quick burst on an idle topic is prompted as before', () => {
  expect(buildAgentBatchPrompt([item(1, 'просто текст')])).toBe('просто текст')
  expect(buildAgentBatchPrompt([item(1, 'a'), item(2, 'b')])).toStartWith('Telegram batch: 2 messages arrived close together.')
})
