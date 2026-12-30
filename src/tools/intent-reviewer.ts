import type { Ask } from '../agents/dsh/index.js'
import type { ChannelLogger } from '../channels/feishu.js'
import type { SideEffectAction } from './request-policy.js'

export interface IntentReviewRequest {
  action: SideEffectAction
  userText: string
  args: Record<string, unknown>
  target?: Record<string, unknown>
  context?: Record<string, unknown>
}

export interface IntentReviewResult {
  allow: boolean
  clarify?: string
  reason?: string
}

export type IntentReviewer = (
  request: IntentReviewRequest,
) => Promise<IntentReviewResult>

function parseReview(text: string): IntentReviewResult {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  let candidate = fenced?.[1]?.trim() ?? trimmed
  if (!candidate.startsWith('{')) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) candidate = candidate.slice(start, end + 1)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    throw new Error('intent reviewer returned invalid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('intent reviewer returned an invalid object')
  }
  const value = parsed as Record<string, unknown>
  if (typeof value.allow !== 'boolean') {
    throw new Error('intent reviewer omitted allow')
  }
  const clarify =
    typeof value.clarify === 'string' && value.clarify.trim()
      ? value.clarify.trim()
      : undefined
  const reason =
    typeof value.reason === 'string' && value.reason.trim()
      ? value.reason.trim()
      : undefined
  return {
    allow: value.allow,
    ...(clarify ? { clarify } : {}),
    ...(reason ? { reason } : {}),
  }
}

/**
 * Build a read-only semantic reviewer from a plain (no-tool) DSH adapter.
 * Every review uses a fresh DSH session, so it cannot see or alter the main
 * conversation session. The reviewer is the semantic authorization layer for
 * natural wording; runtime scope, target matching, replay and fail-closed
 * behavior remain deterministic around it.
 */
export function createDshIntentReviewer(
  ask: Ask,
  logger?: ChannelLogger,
): IntentReviewer {
  return async (request) => {
    const prompt = [
      '你是 MyLuLu 的只读语义复核器。你没有任何工具，不能执行操作，也不能修改文件。',
      '只根据下面提供的用户原话、已解析目标和当前上下文，判断这个副作用工具提案是否得到用户明确授权。',
      '必须区分：实际委托、只读查询、询问、教学/解释、引用、否定、翻译、比较和方案讨论。',
      '否定某个限制（例如“这次只检查，不要改文件”）可能允许启动只读任务，但必须保留限制；如果用户说“先别修改/先别执行/不要启动”，则不允许启动。',
      '如果工具目标与用户明确点名的对象不一致，必须 allow=false；不要因为参数看起来完整就放行。项目名称、已登记别名和项目路径指向同一目标时视为一致；target.projectName 是规范项目名，target.projectAliases 是已登记别名，用户使用别名不构成目标冲突。',
      'context.pendingAction 是上一轮尚未完成的候选选择，context.selection 是运行时按用户实际看到的固定顺序解析出的本轮选择。若 pendingAction.action 与本次 action 不一致，只有用户本轮原话明确说出当前动作（例如明确说“停掉第二个”而不是只说“第二个”）时才可视为切换到该动作；否则必须 allow=false 并要求澄清，绝不能把查看列表的选择当成停止、删除或登记授权。',
      '如果存在多个可能目标，而用户原话没有明确选中某一项（序号、名称、描述或明确指代上一轮对象），不要依据 lastTaskId 或模型猜测的 taskId 放行，应 allow=false 并澄清。',
      '当 target.resolved === false（目标尚未确定）时，只判断用户本轮是否确实要求执行该动作；如果只是询问、否定、解释或讨论，必须 allow=false；如果确实要求执行，可 allow=true，由运行时继续列出候选并追问。',
      'Computer 模式（target.accessMode="computer"）只在用户明确要求查看或操作该目录时放行；target.workDirectory 必须与用户原话中的目录、~/ 路径或明确指代一致。相关线程或历史里提到的目录只作上下文，不构成执行授权。若 target.operations 包含 command，用户原话必须明确要求运行该本地命令；模型自行“检查”不能推导为运行任意 shell；列出目录/读取文件等只读操作也不得扩大为写入或删除。',
      '如果无法确定，请 allow=false 并在 clarify 中给出一句简短中文澄清；不要输出命令。',
      '只输出一个 JSON 对象，不要 markdown、不要额外文字：',
      '{"allow": boolean, "reason": "简短原因", "clarify": "需要时给用户的一句简短问题"}',
      '',
      JSON.stringify({
        action: request.action,
        userText: request.userText,
        args: request.args,
        target: request.target ?? null,
        context: request.context ?? null,
      }),
    ].join('\n')
    let result
    try {
      result = await ask(prompt)
    } catch (error) {
      logger?.warn(
        `语义复核模型调用失败：${error instanceof Error ? error.name : 'Error'}`,
      )
      throw error
    }
    return parseReview(result.text)
  }
}
