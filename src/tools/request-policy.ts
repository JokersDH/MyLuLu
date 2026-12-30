export type SideEffectAction =
  | 'worker_start'
  | 'worker_stop'
  | 'schedule_create'
  | 'schedule_delete'
  | 'memory_write'
  | 'memory_forget'
  | 'project_manage'
  | 'session_reset'

export interface ActionIntentOptions {
  taskId?: string
  taskLabel?: string
}

export interface ActionIntentDecision {
  allowed: boolean
  code?:
    | 'missing-intent'
    | 'teaching'
    | 'quoted'
    | 'negated'
    | 'target-not-allowed'
  reason?: string
}

const QUOTE_PATTERN = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/g
const HAS_QUOTE_PATTERN = /[“”「」『』‘’"'`]/

const NEGATION =
  "(?:不要|别(?!名|称)|先别|暂时别|不用|不需要|勿|禁止|不能|不准|不得|千万别|千万不要|do not|don't|never)"

const ACTION_VERBS: Record<SideEffectAction, string> = {
  worker_start:
    '启动|执行|开始|运行|开工|动手|派发|创建任务|做任务|修改|改|变更|编辑|提交|写|添加|补|实现|修复|检查|测试|分析|审查|重构|优化|生成|更新|开发|处理|删除|移动|合并|推送|列出|读取|打开|start|execute|launch|run',
  worker_stop: '停止|停掉|停下|停|终止|取消|杀掉|stop|cancel|kill',
  schedule_create: '设置|创建|安排|计划|提醒|定时|添加|设|schedule|create|remind|set up',
  schedule_delete: '删除|删掉|取消|清除|撤销|移除|remove|delete|cancel',
  memory_write: '记住|记下来|记一下|记下|记|保存|记录|存储|remember|save',
  memory_forget: '忘记|忘掉|忘了|删掉|删除|清除|forget|remove',
  project_manage:
    '登记|注册|添加项目|移除项目|删除项目|取消登记|别名|默认后端|项目列表|查看项目|显示项目|默认用|默认是|登记过',
  session_reset:
    '新对话|新会话|新的对话|重置会话|重新开始|从头开始|换个话题|换一个话题|reset|newchat',
}

const POSITIVE_PATTERNS: Record<SideEffectAction, RegExp> = {
  worker_start:
    /(启动|执行|开始|运行|开工|动手|派发|补|添加|增加|实现|修复|修改|写|创建|更新|重构|优化|整理|生成|开发|提交|合并|部署|排查|调查|处理|做|跑|检查|审查|分析|测试|评审|看看|看|列出|读取|打开|review|fix|implement|add|write|test|check|analyze|run|start|create|update|deploy|refactor|build)/i,
  worker_stop: /(停止|停掉|停下|停|终止|取消|杀掉|stop|cancel|kill)/i,
  schedule_create:
    /(提醒|计划|定时|每天|每日|每周|安排|预约|schedule|remind|daily|every day|set up)/i,
  schedule_delete: /(删除|删掉|取消|清除|撤销|移除|remove|delete|cancel)/i,
  memory_write: /(记住|不要忘记|记一下|记下来|记下|保存.{0,8}(记忆|偏好|事实)|remember)/i,
  memory_forget: /(忘记|忘掉|忘了|删掉|删除|清除|forget|remove)/i,
  project_manage:
    /(登记|注册|添加项目|移除项目|删除项目|取消登记|别名|默认后端|项目列表|查看项目|显示项目|默认用|默认是|登记过)/i,
  session_reset:
    /(新对话|新会话|新的对话|重置会话|重新开始|从头开始|换个话题|换一个话题|reset|newchat)/i,
}

const GLOBAL_START_VERBS =
  /(启动|执行|开始|运行|开工|动手|派发|创建任务|做任务|start|execute|launch|run)/i

const INFORMATION_REQUEST_PATTERN =
  /(区别|差异|是什么意思|什么意思|翻译成|翻译为|定义|解释|说明一下|有哪些|哪些|哪几个|哪了|到哪|是什么|为什么|为何|跑完了吗|跑完没有|完成了吗|完成没有|停止了吗|停止没有|结束了吗|结束没有|好了吗|好了没有|成功了吗|失败了吗|怎么用|如何使用|教程|示例)/i

const TEACHING_PATTERN =
  /(教我|教一下|怎么用|怎样用|如何使用|用法|教程|示例|举例|举个例子|show me how|how (?:do|to|can)|tutorial)/i

const HOW_TO_PATTERN =
  /(如何|怎么|怎样)\s*(?:用|使用|创建|设置|启动|停止|安排|记住|保存|做|执行|运行|停|删除|取消|写|添加|补|实现|修复|分析|检查|测试|审查|重构|优化|生成|更新|开发|处理|查看|打开|提交|合并|部署)/i

const EXPLAIN_PATTERN =
  /(解释|说明|翻译|讲讲|说说|介绍|理解).{0,24}(这句话|这句话的意思|什么意思|意思|用法|含义|引用|例子)|(这句话|引文|说法).{0,12}(什么意思|解释|说明)|(?:解释|说明|翻译)(?:一下)?\s*$|(?:explain|translate|what does).{0,80}(?:mean|meaning)/i


function stripQuoted(text: string): string {
  return text.replace(QUOTE_PATTERN, ' ')
}

function splitClauses(text: string): string[] {
  return text
    .split(/[，,。.;；!?！？\n]+/)
    .map((clause) => clause.trim())
    .filter(Boolean)
}

const NEGATION_MARKER =
  /(?:不要|别(?!名|称)|先别|暂时别|不用|不需要|勿|禁止|不能|不准|不得|千万别|千万不要|do not|don't|never)/i

function negationPattern(action: SideEffectAction): RegExp {
  return new RegExp(`${NEGATION}\\s*(?:再)?\\s*(?:${ACTION_VERBS[action]})`, 'i')
}

function clauseNegatesAction(clause: string, action: SideEffectAction): boolean {
  const text = action === 'memory_write' ? clause.replace(/不要忘记/g, '') : clause
  if (!NEGATION_MARKER.test(text)) return false
  if (negationPattern(action).test(text)) return true
  return new RegExp(ACTION_VERBS[action], 'i').test(text)
}

function stopClauseInfo(text: string): {
  negatedClauses: string[]
  positiveClauses: string[]
} {
  const clauses = splitClauses(text)
  const negatedClauses = clauses.filter((clause) =>
    clauseNegatesAction(clause, 'worker_stop'),
  )
  const positiveClauses = clauses.filter(
    (clause) =>
      POSITIVE_PATTERNS.worker_stop.test(clause) &&
      !clauseNegatesAction(clause, 'worker_stop'),
  )
  return { negatedClauses, positiveClauses }
}

function hasActionCue(text: string, action: SideEffectAction): boolean {
  return POSITIVE_PATTERNS[action].test(text)
}

function normalizedLabel(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，,。.;；!?！？:：、"“”'‘’()（）\[\]【】]/g, '')
}

function labelMentioned(clause: string, label: string | undefined): boolean {
  if (!label) return false
  const normalizedClause = normalizedLabel(clause)
  const normalized = normalizedLabel(label)
  if (normalized.length < 2) return false
  return normalizedClause.includes(normalized)
}

function targetMentioned(
  clause: string,
  taskId: string | undefined,
  taskLabel: string | undefined,
): boolean {
  return Boolean(
    (taskId && clause.includes(taskId)) ||
      labelMentioned(clause, taskLabel),
  )
}

export function positiveStopTargetIds(
  text: string,
  visibleTaskIds: string[],
  taskLabels: Record<string, string> = {},
): string[] {
  const stripped = stripQuoted(text)
  const clauses = stopClauseInfo(stripped)
  const targets: string[] = []
  for (const clause of clauses.positiveClauses) {
    for (const id of visibleTaskIds) {
      if (
        id &&
        targetMentioned(clause, id, taskLabels[id]) &&
        !targets.includes(id)
      ) {
        targets.push(id)
      }
    }
  }
  return targets
}

/**
 * Decide whether the original user message authorizes a side-effecting tool.
 * The model's tool call is only a proposal; the runtime checks the user's own
 * words so teaching, quotations, questions and negations never authorize an
 * action.
 */
export function evaluateActionIntent(
  action: SideEffectAction,
  userText: string,
  options: ActionIntentOptions = {},
): ActionIntentDecision {
  const original = userText.trim()
  if (!original) {
    return { allowed: false, code: 'missing-intent', reason: '缺少用户原始消息，无法确认执行意图。' }
  }
  const stripped = stripQuoted(original).trim()

  if (action === 'memory_forget' && /不要忘记/.test(stripped)) {
    return {
      allowed: false,
      code: 'negated',
      reason: '“不要忘记”是记住的表达，不是忘记/删除记忆请求。',
    }
  }
  if (HAS_QUOTE_PATTERN.test(original) && hasActionCue(original, action) && !hasActionCue(stripped, action)) {
    return { allowed: false, code: 'quoted', reason: '引用或示例中的命令不能作为执行授权。' }
  }
  if (TEACHING_PATTERN.test(stripped) || HOW_TO_PATTERN.test(stripped) || EXPLAIN_PATTERN.test(stripped)) {
    return { allowed: false, code: 'teaching', reason: '用户在询问、教学或引用说明，不应执行副作用。' }
  }
  if (INFORMATION_REQUEST_PATTERN.test(stripped)) {
    return {
      allowed: false,
      code: 'teaching',
      reason: '用户是在询问状态、解释、翻译或区别，不应执行副作用。',
    }
  }
  if (/(吗|么|？|\?)\s*$/i.test(stripped) && !/(帮我|帮忙|请|麻烦|能否|能不能|可以帮|可以请|给我|替我)/i.test(stripped)) {
    return {
      allowed: false,
      code: 'teaching',
      reason: '用户在提问，不应执行副作用。',
    }
  }

  if (action === 'worker_stop') {
    const { negatedClauses, positiveClauses } = stopClauseInfo(stripped)
    if (negatedClauses.length > 0 && positiveClauses.length === 0) {
      return { allowed: false, code: 'negated', reason: '用户明确要求不要停止任务。' }
    }
    if (positiveClauses.length === 0) {
      return { allowed: false, code: 'missing-intent', reason: '用户没有明确要求停止任务。' }
    }
    const taskId = options.taskId?.trim()
    const taskLabel = options.taskLabel?.trim()
    if (negatedClauses.length > 0) {
      if (!taskId) {
        return {
          allowed: false,
          code: 'target-not-allowed',
          reason: '用户同时否定了部分任务，请明确指定要停止的任务编号。',
        }
      }
      if (negatedClauses.some((clause) => targetMentioned(clause, taskId, taskLabel))) {
        return { allowed: false, code: 'negated', reason: `用户明确要求不要停止 ${taskId}。` }
      }
      if (!positiveClauses.some((clause) => targetMentioned(clause, taskId, taskLabel))) {
        return {
          allowed: false,
          code: 'target-not-allowed',
          reason: `用户只授权停止明确提到的目标任务，${taskId} 不在授权范围内。`,
        }
      }
    } else if (
      !taskId &&
      !positiveClauses.some((clause) => clause.includes(taskLabel ?? ''))
    ) {
      // Reaching here means a positive stop clause existed but no target was
      // resolved yet; the caller performs the actual candidate selection.
    }
    return { allowed: true }
  }

  const negatedClauses = splitClauses(stripped).filter((clause) =>
    clauseNegatesAction(clause, action),
  )
  if (negatedClauses.length > 0) {
    if (action === 'worker_start') {
      const globalNegation = negatedClauses.some((clause) =>
        GLOBAL_START_VERBS.test(clause),
      )
      const positiveTask = splitClauses(stripped).some(
        (clause) =>
          !clauseNegatesAction(clause, 'worker_start') &&
          POSITIVE_PATTERNS.worker_start.test(clause),
      )
      if (globalNegation || !positiveTask) {
        return { allowed: false, code: 'negated', reason: '用户明确否定了这个操作。' }
      }
    } else {
      return { allowed: false, code: 'negated', reason: '用户明确否定了这个操作。' }
    }
  }
  if (!POSITIVE_PATTERNS[action].test(stripped)) {
    return { allowed: false, code: 'missing-intent', reason: '用户没有明确要求执行这个操作。' }
  }
  return { allowed: true }
}

export function hasExplicitStartIntent(userText: string): boolean {
  return evaluateActionIntent('worker_start', userText).allowed
}

export function normalizeInstructionTarget(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，,。.;；!?！？:：、"“”'‘’()（）\[\]【】]/g, '')
    .replace(/(?:一条|一个|一下|这个|那个)/g, '')
    .replace(/(?:补充|补|增加|新增|添加|加|写|创建|做)/g, '添加')
    .replace(/(?:跑|运行|执行)/g, '运行')
}
