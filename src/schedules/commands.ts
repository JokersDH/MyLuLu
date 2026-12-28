import type { ScheduleBackend, ScheduleCreateRequest, ScheduleTiming } from './types.js'
import { isValidTime } from './time.js'

export type ParsedScheduleRequest = Omit<ScheduleCreateRequest, 'chatId'>

export type ScheduleCommand =
  | { kind: 'create'; request: ParsedScheduleRequest }
  | { kind: 'list' }
  | { kind: 'remove'; id?: string }
  | { kind: 'error'; message: string }

export const SCHEDULE_USAGE =
  '用法：/schedule [backend=dsh|codex] <YYYY-MM-DD HH:mm | daily HH:mm> :: <任务描述>'
export const SCHEDULE_CODEX_USAGE =
  'backend=codex 需要项目路径，例如：/schedule backend=codex <项目路径> daily 09:00 :: <任务描述>；也可以使用 project=<项目路径> 或把 /task 命令作为任务描述。'

const OPTION_PATTERN = /^(?:--)?(backend|project|timezone)=(?:"([^"]*)"|(\S+))(?:\s+|$)/
const CATCH_UP_PATTERN = /^(?:--)?catch-?up(?:=(true|false))?(?:\s+|$)/i

function parseOptions(argument: string, defaultTimezone: string):
  | {
      rest: string
      backend: ScheduleBackend
      projectPath: string | undefined
      timezone: string
      catchUp: boolean
    }
  | { error: string } {
  let rest = argument.trim()
  let backend: ScheduleBackend = 'dsh'
  let projectPath: string | undefined
  let timezone = defaultTimezone
  let catchUp = false

  while (rest) {
    const option = OPTION_PATTERN.exec(rest)
    if (option) {
      const key = option[1]
      const value = (option[2] ?? option[3] ?? '').trim()
      if (key === 'backend') {
        if (value !== 'dsh' && value !== 'codex') {
          return { error: '不支持的定时任务后端。可用：dsh、codex。' }
        }
        backend = value
      } else if (key === 'project') {
        projectPath = value
      } else if (key === 'timezone') {
        timezone = value
      }
      rest = rest.slice(option[0].length).trim()
      continue
    }
    const catchOption = CATCH_UP_PATTERN.exec(rest)
    if (catchOption) {
      catchUp = catchOption[1] !== 'false'
      rest = rest.slice(catchOption[0].length).trim()
      continue
    }
    break
  }
  return { rest, backend, projectPath, timezone, catchUp }
}

function parseTaskPayload(instruction: string): { projectPath: string; instruction: string } | undefined {
  const match = /^\/task(?:\s+--backend=(?:codex|dsh))?\s+([\s\S]+?)\s*::\s*([\s\S]+)$/.exec(
    instruction.trim(),
  )
  if (!match) return undefined
  const projectPath = (match[1] ?? '').trim()
  const taskInstruction = (match[2] ?? '').trim()
  if (!projectPath || !taskInstruction) return undefined
  return { projectPath, instruction: taskInstruction }
}

export function parseScheduleCommand(
  text: string,
  defaultTimezone: string,
): ScheduleCommand | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/schedule') && !trimmed.startsWith('/unschedule')) return undefined

  if (/^\/unschedule(?:\s+([\s\S]*))?$/.test(trimmed)) {
    const match = /^\/unschedule(?:\s+([\s\S]*))?$/.exec(trimmed)
    const id = (match?.[1] ?? '').trim()
    return id ? { kind: 'remove', id } : { kind: 'remove' }
  }
  if (trimmed === '/schedules') return { kind: 'list' }

  const match = /^\/schedule(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) {
    if (trimmed.startsWith('/unschedule')) return { kind: 'error', message: '用法：/unschedule <任务 ID>' }
    return undefined
  }
  const argument = (match[1] ?? '').trim()
  if (!argument) return { kind: 'error', message: SCHEDULE_USAGE }

  const parsed = parseOptions(argument, defaultTimezone)
  if ('error' in parsed) return { kind: 'error', message: parsed.error }
  let { rest, backend, projectPath, timezone, catchUp } = parsed

  if (backend === 'codex' && !projectPath) {
    const startsWithTime = /^(?:daily\b|\d{4}-\d{2}-\d{2}\b)/i.test(rest)
    if (!startsWithTime) {
      const quoted = /^"([^"]+)"\s+([\s\S]+)$/.exec(rest)
      const token = quoted ?? /^(\S+)\s+([\s\S]+)$/.exec(rest)
      if (token) {
        projectPath = (token[1] ?? '').trim()
        rest = (token[2] ?? '').trim()
      }
    }
  }

  let timing: ScheduleTiming
  let instruction: string
  const daily = /^daily\s+(\d{1,2}):(\d{2})\s*::\s*([\s\S]+)$/i.exec(rest)
  const once = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s*::\s*([\s\S]+)$/.exec(rest)
  if (daily) {
    const localTime = `${(daily[1] ?? '0').padStart(2, '0')}:${daily[2] ?? '00'}`
    if (!isValidTime(localTime)) return { kind: 'error', message: '每日计划时间应为 HH:mm（00:00–23:59）。' }
    timing = { kind: 'daily', localTime }
    instruction = (daily[3] ?? '').trim()
  } else if (once) {
    const localTime = `${(once[2] ?? '0').padStart(2, '0')}:${once[3] ?? '00'}`
    if (!isValidTime(localTime)) return { kind: 'error', message: '一次性计划时间应为合法的 HH:mm。' }
    timing = { kind: 'once', localDate: once[1] ?? '', localTime }
    instruction = (once[4] ?? '').trim()
  } else {
    return { kind: 'error', message: SCHEDULE_USAGE }
  }
  if (!instruction) return { kind: 'error', message: SCHEDULE_USAGE }

  if (backend === 'codex' && !projectPath) {
    if (instruction.startsWith('/task')) {
      const payload = parseTaskPayload(instruction)
      if (!payload) return { kind: 'error', message: SCHEDULE_CODEX_USAGE }
      projectPath = payload.projectPath
      instruction = payload.instruction
    } else {
      return { kind: 'error', message: SCHEDULE_CODEX_USAGE }
    }
  }

  if (backend === 'dsh') projectPath = undefined

  const request: ParsedScheduleRequest = {
    backend,
    timezone,
    catchUp,
    timing,
    instruction,
    ...(projectPath ? { projectPath } : {}),
  }
  return { kind: 'create', request }
}
