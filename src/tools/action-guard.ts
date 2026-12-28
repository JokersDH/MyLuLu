import type { ToolActionLedger, ToolActionResult } from './action-ledger.js'

/**
 * Shared act-once guard used by slash commands, card callbacks and DSH tools.
 * The key must identify runtime scope, source event and operation; target is a
 * separate material description used to reject conflicting retries.
 */
export class ActionGuard {
  private readonly inflight = new Map<
    string,
    { target: string; promise: Promise<ToolActionResult> }
  >()

  constructor(private readonly ledger?: ToolActionLedger) {}

  async run(
    key: string,
    target: string,
    run: () => Promise<ToolActionResult>,
  ): Promise<ToolActionResult> {
    const active = this.inflight.get(key)
    if (active) {
      if (active.target !== target) return this.conflict()
      return { ...(await active.promise), replayed: true }
    }
    const task = (async (): Promise<ToolActionResult> => {
      let entry: { result: ToolActionResult; target?: string } | undefined
      if (this.ledger) {
        try {
          const ledger = this.ledger as ToolActionLedger & {
            getEntry?: (actionKey: string) => Promise<{ result: ToolActionResult; target?: string } | undefined>
          }
          if (typeof ledger.getEntry === 'function') {
            entry = await ledger.getEntry(key)
          } else {
            const legacy = await ledger.get(key)
            entry = legacy ? { result: legacy } : undefined
          }
        } catch {
          return {
            ok: false,
            error:
              '工具操作记录损坏，为避免重复执行已暂停此操作。请检查 MyLuLu 日志与操作记录文件。',
          }
        }
      }
      if (entry) {
        if (entry.target !== undefined && entry.target !== target) return this.conflict()
        return { ...entry.result, replayed: true }
      }
      const result = await run()
      if (result.ok && this.ledger) {
        try {
          await this.ledger.set(key, result, { target })
        } catch {
          // Side effect already happened; business records are checked by the
          // caller's run implementation on a later retry/restart.
        }
      }
      return result
    })()
    this.inflight.set(key, { target, promise: task })
    try {
      return await task
    } finally {
      if (this.inflight.get(key)?.promise === task) this.inflight.delete(key)
    }
  }

  private conflict(): ToolActionResult {
    return {
      ok: false,
      clarify: true,
      error:
        '同一来源消息已经受理了另一个不同目标的动作；为避免重复或误派发，请另发一条明确指令。',
    }
  }
}
