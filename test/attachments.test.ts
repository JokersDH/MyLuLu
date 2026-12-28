import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
  AttachmentError,
  AttachmentStore,
  downloadAttachment,
  sanitizeAttachmentFileName,
  type FeishuMessageResourceApi,
} from '../src/attachments/store.js'
import {
  MessageOrderQueue,
  RecentMessageIds,
  dispatchMessageEvent,
  type Incoming,
} from '../src/channels/feishu.js'

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mylulu-attachments-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function resourceApi(options: {
  chunks?: Buffer[]
  headers?: unknown
  error?: Error
  onGet?: (payload: unknown) => void
}): FeishuMessageResourceApi {
  return {
    im: {
      v1: {
        messageResource: {
          async get(payload) {
            options.onGet?.(payload)
            if (options.error) throw options.error
            return {
              headers: options.headers ?? {},
              getReadableStream: () => Readable.from(options.chunks ?? []),
            }
          },
        },
      },
    },
  }
}

test('downloads an image into the message inbox with a type-derived filename', async () => {
  await withTemp(async (directory) => {
    const payloads: unknown[] = []
    const bytes = Buffer.from('fake-png-content')
    const api = resourceApi({
      chunks: [bytes.subarray(0, 4), bytes.subarray(4)],
      headers: { 'content-type': 'image/png; charset=binary' },
      onGet: (payload) => payloads.push(payload),
    })
    const inbox = path.join(directory, 'inbox')
    const stored = await downloadAttachment(
      api,
      inbox,
      'om_image',
      { kind: 'image', fileKey: 'img_key' },
      1024,
    )

    assert.equal(stored.kind, 'image')
    assert.equal(stored.fileName, 'image.png')
    assert.equal(stored.size, bytes.length)
    assert.equal(stored.path, path.join(inbox, 'om_image', 'image.png'))
    assert.deepEqual(await readFile(stored.path), bytes)
    assert.equal((await stat(stored.path)).mode & 0o777, 0o600)
    assert.equal((await stat(path.dirname(stored.path))).mode & 0o777, 0o700)
    assert.deepEqual(payloads, [
      {
        path: { message_id: 'om_image', file_key: 'img_key' },
        params: { type: 'image' },
      },
    ])
  })
})

test('sanitizes file names, avoids traversal and collisions, and rejects unsupported types before download', async () => {
  await withTemp(async (directory) => {
    let gets = 0
    const api = resourceApi({
      chunks: [Buffer.from('file body')],
      onGet: () => {
        gets += 1
      },
    })
    const inbox = path.join(directory, 'inbox')
    const first = await downloadAttachment(
      api,
      inbox,
      'om_file',
      { kind: 'file', fileKey: 'file_key', fileName: '../../notes.txt' },
    )
    const second = await downloadAttachment(
      api,
      inbox,
      'om_file',
      { kind: 'file', fileKey: 'file_key_2', fileName: 'notes.txt' },
    )
    assert.equal(first.path, path.join(inbox, 'om_file', 'notes.txt'))
    assert.equal(second.path, path.join(inbox, 'om_file', 'notes-1.txt'))
    assert.equal(await readFile(first.path, 'utf8'), 'file body')
    assert.equal(gets, 2)
    assert.equal(sanitizeAttachmentFileName('C:\\temp\\report.md'), 'report.md')

    const before = gets
    await assert.rejects(
      () =>
        downloadAttachment(
          api,
          inbox,
          'om_bad',
          { kind: 'file', fileKey: 'key', fileName: 'tool.exe' },
        ),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'unsupported-type')
        return true
      },
    )
    assert.equal(gets, before)
    await assert.rejects(
      () =>
        downloadAttachment(
          api,
          inbox,
          'om_no_name',
          { kind: 'file', fileKey: 'key' },
        ),
      AttachmentError,
    )
  })
})

test('rejects oversized, unknown image types, and download errors without leaving a file', async () => {
  await withTemp(async (directory) => {
    const inbox = path.join(directory, 'inbox')
    const oversized = resourceApi({ chunks: [Buffer.from('12345')] })
    await assert.rejects(
      () =>
        downloadAttachment(
          oversized,
          inbox,
          'om_big',
          { kind: 'file', fileKey: 'key', fileName: 'big.txt' },
          4,
        ),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'too-large')
        assert.match(error.message, /大小上限/)
        return true
      },
    )

    await assert.rejects(
      () =>
        downloadAttachment(
          resourceApi({ chunks: [Buffer.from('x')], headers: { 'content-type': 'application/octet-stream' } }),
          inbox,
          'om_unknown_image',
          { kind: 'image', fileKey: 'img' },
        ),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'unsupported-type')
        return true
      },
    )

    await assert.rejects(
      () =>
        downloadAttachment(
          resourceApi({ error: new Error('network-private-detail') }),
          inbox,
          'om_failed',
          { kind: 'file', fileKey: 'key', fileName: 'notes.txt' },
        ),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'download')
        assert.doesNotMatch(error.message, /network-private-detail/)
        return true
      },
    )
    assert.deepEqual(await readdir(inbox).catch(() => []), [])
  })
})

test('reads image media types from SDK getter headers and falls back to plain header maps', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'inbox')
    const getterApi = resourceApi({
      chunks: [Buffer.from('png')],
      headers: {
        get(name: string) {
          return name.toLowerCase() === 'content-type'
            ? 'image/png; charset=binary'
            : undefined
        },
      },
    })
    const png = await downloadAttachment(getterApi, root, 'om_getter_png', {
      kind: 'image',
      fileKey: 'img_getter_png',
    })
    assert.equal(path.basename(png.path), 'image.png')

    const fallbackApi = resourceApi({
      chunks: [Buffer.from('jpg')],
      headers: {
        get() {
          throw new Error('header getter failed')
        },
        'Content-Type': 'image/jpeg',
      },
    })
    const jpg = await downloadAttachment(fallbackApi, root, 'om_fallback_jpg', {
      kind: 'image',
      fileKey: 'img_fallback_jpg',
    })
    assert.equal(path.basename(jpg.path), 'image.jpg')
  })
})

test('cleans inbox entries older than the retention window and keeps newer ones', async () => {
  await withTemp(async (directory) => {
    const root = path.join(directory, 'inbox')
    const store = new AttachmentStore(root, 60_000)
    await store.initialize(new Date('2026-12-30T00:00:00.000Z'))
    const oldDir = path.join(root, 'om_old')
    const newDir = path.join(root, 'om_new')
    await mkdir(oldDir)
    await mkdir(newDir)
    await writeFile(path.join(oldDir, 'old.txt'), 'old', 'utf8')
    await writeFile(path.join(newDir, 'new.txt'), 'new', 'utf8')
    await utimes(oldDir, new Date('2026-12-29T00:00:00.000Z'), new Date('2026-12-29T00:00:00.000Z'))
    await utimes(newDir, new Date('2026-12-30T00:00:00.000Z'), new Date('2026-12-30T00:00:00.000Z'))

    const removed = await store.cleanup(new Date('2026-12-30T00:00:31.000Z'))
    assert.equal(removed, 1)
    assert.deepEqual(await readdir(root), ['om_new'])
  })
})

test('dispatch downloads attachments before invoking the handler and never invokes it on failure', async () => {
  const event = {
    sender: { sender_type: 'user' },
    message: {
      message_id: 'om_attach',
      chat_id: 'oc_one',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_key' }),
    },
  }
  const downloaded: string[] = []
  const received: Incoming[] = []
  const sent: string[] = []
  const stored = {
    kind: 'image' as const,
    path: '/bot-home/inbox/om_attach/image.png',
    fileName: 'image.png',
    size: 10,
  }
  dispatchMessageEvent(event, {
    seen: new RecentMessageIds(),
    sendText: async (_chat, text) => {
      sent.push(text)
    },
    downloadAttachment: async (messageId, attachment) => {
      downloaded.push(`${messageId}:${attachment.kind}:${attachment.fileKey}`)
      return stored
    },
    onMessage: async (message) => {
      received.push(message)
    },
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(downloaded, ['om_attach:image:img_key'])
  assert.equal(received.length, 1)
  assert.equal(received[0]?.text, '请查看我发送的附件。')
  assert.deepEqual(received[0]?.attachments, [stored])

  let invoked = 0
  dispatchMessageEvent(
    { ...event, message: { ...event.message, message_id: 'om_failed' } },
    {
      seen: new RecentMessageIds(),
      sendText: async (_chat, text) => {
        sent.push(text)
      },
      downloadAttachment: async () => {
        throw new AttachmentError('download', '附件下载失败，请稍后重试。')
      },
      onMessage: async () => {
        invoked += 1
      },
    },
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(invoked, 0)
  assert.equal(sent.at(-1), '附件处理失败：附件下载失败，请稍后重试。')
})

test('message ordering keeps a later text message behind an earlier attachment download', async () => {
  let releaseDownload!: () => void
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve
  })
  const orderQueue = new MessageOrderQueue()
  const seen = new RecentMessageIds()
  const calls: string[] = []
  const stored = {
    kind: 'file' as const,
    path: '/bot-home/inbox/om_first_file/notes.txt',
    fileName: 'notes.txt',
    size: 5,
  }
  const options = {
    seen,
    orderQueue,
    sendText: async () => {},
    downloadAttachment: async (messageId: string) => {
      calls.push(`download:${messageId}`)
      await downloadGate
      return stored
    },
    onMessage: async (message: Incoming) => {
      calls.push(`message:${message.messageId}`)
    },
  }
  const first = dispatchMessageEvent(
    {
      sender: { sender_type: 'user' },
      message: {
        message_id: 'om_first_file',
        chat_id: 'oc_one',
        chat_type: 'p2p',
        message_type: 'file',
        content: JSON.stringify({
          file_key: 'file_key_first',
          file_name: 'notes.txt',
        }),
      },
    },
    options,
  )
  const second = dispatchMessageEvent(
    {
      sender: { sender_type: 'user' },
      message: {
        message_id: 'om_second_text',
        chat_id: 'oc_one',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '后发的文字消息' }),
      },
    },
    options,
  )

  await new Promise<void>((resolve) => setImmediate(resolve))
  const beforeDownloadFinishes = [...calls]
  releaseDownload()
  await Promise.all([first.task, second.task])

  assert.deepEqual(beforeDownloadFinishes, ['download:om_first_file'])
  assert.deepEqual(calls, [
    'download:om_first_file',
    'message:om_first_file',
    'message:om_second_text',
  ])
})

test('channel message ordering does not block another group thread while one attachment downloads', async () => {
  let releaseDownload!: () => void
  const downloadGate = new Promise<void>((resolve) => {
    releaseDownload = resolve
  })
  const orderQueue = new MessageOrderQueue()
  const calls: string[] = []
  const options = {
    seen: new RecentMessageIds(),
    orderQueue,
    botOpenId: 'ou_bot',
    sendText: async () => {},
    downloadAttachment: async (messageId: string) => {
      calls.push(`download:${messageId}`)
      await downloadGate
      return {
        kind: 'file' as const,
        path: `/bot-home/inbox/${messageId}/notes.txt`,
        fileName: 'notes.txt',
        size: 5,
      }
    },
    onMessage: async (message: Incoming) => {
      calls.push(`message:${message.messageId}:${message.threadId ?? ''}`)
    },
  }
  const groupEvent = (
    messageId: string,
    threadId: string,
    messageType: 'file' | 'text',
    content: Record<string, string>,
  ) => ({
    sender: { sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: 'oc_group',
      chat_type: 'group',
      thread_id: threadId,
      message_type: messageType,
      content: JSON.stringify(content),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'MyLuLu' }],
    },
  })
  const first = dispatchMessageEvent(
    groupEvent('om_a_thread_a', 'omt_a', 'file', {
      file_key: 'file_key_a',
      file_name: 'notes.txt',
    }),
    options,
  )
  const second = dispatchMessageEvent(
    groupEvent('om_b_thread_b', 'omt_b', 'text', { text: '@_user_1 后发消息' }),
    options,
  )

  await new Promise<void>((resolve) => setImmediate(resolve))
  const beforeDownloadFinishes = [...calls]
  releaseDownload()
  await Promise.all([first.task, second.task])

  assert.deepEqual(beforeDownloadFinishes, [
    'download:om_a_thread_a',
    'message:om_b_thread_b:omt_b',
  ])
  assert.deepEqual(calls, [
    'download:om_a_thread_a',
    'message:om_b_thread_b:omt_b',
    'message:om_a_thread_a:omt_a',
  ])
})
