import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type AttachmentKind = 'image' | 'file'

export interface IncomingAttachment {
  kind: AttachmentKind
  fileKey: string
  fileName?: string
}

export interface StoredAttachment {
  kind: AttachmentKind
  path: string
  fileName: string
  size: number
}

export type AttachmentErrorCode =
  | 'too-large'
  | 'unsupported-type'
  | 'download'
  | 'storage'
  | 'invalid'

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode

  constructor(code: AttachmentErrorCode, message: string) {
    super(message)
    this.name = 'AttachmentError'
    this.code = code
  }
}

export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const DEFAULT_ATTACHMENT_RETENTION_MS = 24 * 60 * 60 * 1000

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'])
const FILE_EXTENSIONS = new Set([
  'txt',
  'md',
  'json',
  'yaml',
  'yml',
  'csv',
  'tsv',
  'log',
  'xml',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'css',
  'html',
  'sql',
  'sh',
  'toml',
  'ini',
  'pdf',
])

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
}

export interface FeishuMessageResourceApi {
  im: {
    v1: {
      messageResource: {
        get(payload: {
          path: { message_id: string; file_key: string }
          params: { type: AttachmentKind }
        }): Promise<{
          getReadableStream(): NodeJS.ReadableStream
          headers?: unknown
        }>
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) return undefined
  const getter = (headers as { get?: unknown }).get
  if (typeof getter === 'function') {
    try {
      const value = (getter as (key: string) => unknown).call(headers, name)
      if (typeof value === 'string') return value
    } catch {
      // Fall through to plain object lookup.
    }
  }
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name)
  const value = key === undefined ? undefined : headers[key]
  return Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : undefined
}

function safeMessageSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return (sanitized || 'message').slice(0, 128)
}

export function sanitizeAttachmentFileName(value: string): string {
  const base = value.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new AttachmentError('unsupported-type', '附件文件名无效。')
  }
  const chars = Array.from(cleaned)
  if (chars.length <= 120) return cleaned
  const dot = cleaned.lastIndexOf('.')
  const extension = dot > 0 ? cleaned.slice(dot) : ''
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned
  const maxStem = Math.max(1, 120 - Array.from(extension).length)
  return `${Array.from(stem).slice(0, maxStem).join('')}${extension}`
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return ''
  return fileName.slice(dot + 1).toLowerCase()
}

export function attachmentFileName(
  attachment: IncomingAttachment,
  contentType?: string,
): string {
  if (attachment.kind === 'file') {
    if (!attachment.fileName) {
      throw new AttachmentError('unsupported-type', '文件缺少名称，无法确认类型。')
    }
    const safeName = sanitizeAttachmentFileName(attachment.fileName)
    if (!FILE_EXTENSIONS.has(extensionOf(safeName))) {
      throw new AttachmentError('unsupported-type', '不支持该文件类型。')
    }
    return safeName
  }
  const contentTypeValue = contentType?.split(';')[0]?.trim().toLowerCase()
  const extension =
    contentTypeValue === undefined ? undefined : IMAGE_CONTENT_TYPES[contentTypeValue]
  if (!extension) {
    throw new AttachmentError('unsupported-type', '不支持的图片类型。')
  }
  return `image.${extension}`
}

async function readLimited(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk)
          : Buffer.from(chunk as unknown as Uint8Array)
      total += buffer.length
      if (total > maxBytes) {
        const destroy = (stream as { destroy?: () => void }).destroy
        if (typeof destroy === 'function') destroy.call(stream)
        throw new AttachmentError(
          'too-large',
          `附件超过大小上限（${Math.floor(maxBytes / (1024 * 1024))} MB）。`,
        )
      }
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof AttachmentError) throw error
    throw new AttachmentError('download', '附件下载失败，请稍后重试。')
  }
  return Buffer.concat(chunks)
}

async function storeBuffer(
  root: string,
  messageId: string,
  fileName: string,
  buffer: Buffer,
): Promise<string> {
  const directory = path.join(path.resolve(root), safeMessageSegment(messageId))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dot = fileName.lastIndexOf('.')
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName
  const extension = dot > 0 ? fileName.slice(dot) : ''
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? fileName : `${stem}-${attempt}${extension}`
    const destination = path.join(directory, candidate)
    try {
      await writeFile(destination, buffer, { mode: 0o600, flag: 'wx' })
      return destination
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw new AttachmentError('storage', '附件保存失败，请稍后重试。')
    }
  }
  throw new AttachmentError('storage', '附件重名过多，无法保存。')
}

export async function downloadAttachment(
  api: FeishuMessageResourceApi,
  inboxRoot: string,
  messageId: string,
  attachment: IncomingAttachment,
  maxBytes: number = DEFAULT_MAX_ATTACHMENT_BYTES,
): Promise<StoredAttachment> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive finite number')
  }
  // Validate file names before fetching; image extensions depend on the response type.
  if (attachment.kind === 'file') attachmentFileName(attachment)

  let response
  try {
    response = await api.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: attachment.fileKey },
      params: { type: attachment.kind },
    })
  } catch {
    throw new AttachmentError('download', '附件下载失败，请稍后重试。')
  }
  const contentType =
    attachment.kind === 'image'
      ? headerValue(response.headers, 'content-type')
      : undefined
  const fileName = attachmentFileName(attachment, contentType)
  const buffer = await readLimited(response.getReadableStream(), maxBytes)
  const storedPath = await storeBuffer(inboxRoot, messageId, fileName, buffer)
  return { kind: attachment.kind, path: storedPath, fileName, size: buffer.length }
}

export class AttachmentStore {
  private timer: NodeJS.Timeout | undefined

  constructor(
    readonly root: string,
    readonly retentionMs: number = DEFAULT_ATTACHMENT_RETENTION_MS,
  ) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new RangeError('retentionMs must be a positive finite number')
    }
  }

  async initialize(now: Date = new Date()): Promise<number> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    return this.cleanup(now)
  }

  startCleanup(intervalMs: number = 60 * 60 * 1000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.cleanup().catch(() => undefined)
    }, intervalMs)
    this.timer.unref?.()
  }

  stopCleanup(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async cleanup(now: Date = new Date()): Promise<number> {
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch {
      return 0
    }
    let removed = 0
    for (const entry of entries) {
      const target = path.join(this.root, entry.name)
      try {
        const info = await stat(target)
        if (now.getTime() - info.mtimeMs > this.retentionMs) {
          await rm(target, { recursive: true, force: true })
          removed += 1
        }
      } catch {
        // A concurrently removed or unreadable entry is skipped.
      }
    }
    return removed
  }
}
