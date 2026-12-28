import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import type { ChannelLogger } from '../channels/feishu.js'
import type { ConversationScope } from '../runtime/scope.js'
import type { ToolActionResult } from './action-ledger.js'

const MAX_REQUEST_BYTES = 64 * 1024

export interface ToolTurnPolicy {
  allowWorkerStart?: boolean
  allowWorkerStop?: boolean
  allowScheduleCreate?: boolean
  allowMemoryWrite?: boolean
}

export interface ToolTurnBinding {
  token: string
  scope: ConversationScope
  sourceMessageId?: string
  userText: string
  policy?: ToolTurnPolicy
  explicitSkill?: string
  explicitSkillType?: string
  explicitSkillChecked?: boolean
  calls: number
  maxCalls: number
  closed: boolean
}

export type ToolInvokeHandler = (
  name: string,
  args: Record<string, unknown>,
  binding: ToolTurnBinding,
  callId: string | undefined,
) => Promise<ToolActionResult>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  return await new Promise<string | undefined>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_REQUEST_BYTES) {
        reject(new Error('request too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * Loopback-only bridge between the DSH coordinator process and the MyLuLu
 * runtime. Each coordinator turn receives a random one-turn token bound to the
 * originating chat/thread/message; the model can never choose those values.
 */
export class ToolBridge {
  private server: Server | undefined
  private port = 0
  private readonly turns = new Map<string, ToolTurnBinding>()

  constructor(
    private readonly handler: ToolInvokeHandler,
    private readonly logger?: ChannelLogger,
  ) {}

  get running(): boolean {
    return this.server !== undefined
  }

  get endpoint(): string {
    if (!this.port) throw new Error('tool bridge is not running')
    return `http://127.0.0.1:${this.port}/invoke`
  }

  async start(): Promise<void> {
    if (this.server) return
    const server = createServer((request, response) => {
      void this.handleRequest(request, response)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      server.close()
      throw new Error('tool bridge failed to bind a loopback port')
    }
    this.server = server
    this.port = address.port
  }

  registerTurn(
    input: Omit<ToolTurnBinding, 'token' | 'calls' | 'closed'>,
  ): ToolTurnBinding {
    if (!this.server) throw new Error('tool bridge is not running')
    const token = randomBytes(24).toString('hex')
    const binding: ToolTurnBinding = {
      ...input,
      token,
      calls: 0,
      closed: false,
    }
    this.turns.set(token, binding)
    return binding
  }

  unregisterTurn(token: string): void {
    const binding = this.turns.get(token)
    if (binding) binding.closed = true
    this.turns.delete(token)
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.port = 0
    for (const binding of this.turns.values()) binding.closed = true
    this.turns.clear()
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      const closeAll = (server as unknown as { closeAllConnections?: () => void })
        .closeAllConnections
      if (typeof closeAll === 'function') closeAll.call(server)
    })
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (request.method !== 'POST' || request.url !== '/invoke') {
        sendJson(response, 404, { ok: false, error: '未找到工具接口。' })
        return
      }
      const authorization = request.headers.authorization ?? ''
      const token = authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length).trim()
        : ''
      const binding = token ? this.turns.get(token) : undefined
      if (!binding || binding.closed) {
        sendJson(response, 403, { ok: false, error: '工具调用凭证无效。' })
        return
      }
      const text = await readBody(request)
      if (text === undefined) {
        sendJson(response, 413, { ok: false, error: '工具请求过大。' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        sendJson(response, 400, { ok: false, error: '工具请求格式无效。' })
        return
      }
      if (!isRecord(parsed) || typeof parsed.tool !== 'string' || !(parsed.args === undefined || isRecord(parsed.args))) {
        sendJson(response, 400, { ok: false, error: '工具请求格式无效。' })
        return
      }
      const callId = typeof parsed.callId === 'string' ? parsed.callId : undefined
      let result: ToolActionResult
      try {
        result = await this.handler(
          parsed.tool,
          (parsed.args as Record<string, unknown> | undefined) ?? {},
          binding,
          callId,
        )
      } catch (error) {
        this.logger?.warn(
          `工具调用失败：${parsed.tool} ${error instanceof Error ? error.name : 'Error'}`,
        )
        result = { ok: false, error: '工具执行失败，请稍后重试。' }
      }
      sendJson(response, 200, result)
    } catch {
      if (!response.headersSent) {
        sendJson(response, 500, { ok: false, error: '工具服务异常。' })
      } else {
        response.end()
      }
    }
  }
}
