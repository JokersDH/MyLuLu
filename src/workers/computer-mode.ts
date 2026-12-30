import type {
  ComputerExecutionMode,
  ComputerModeSelection,
  WorkerBackendName,
} from './types.js'

export interface ChooseComputerModeOptions {
  instruction: string
  hasOperations: boolean
  explicitMode?: ComputerModeSelection | undefined
  requestedBackend?: 'computer' | 'computer-dsh' | undefined
  available: { ops: boolean; dsh: boolean }
}

export interface ChosenComputerMode {
  mode: ComputerExecutionMode
  backend: 'computer' | 'computer-dsh'
}

export function isComputerBackendName(
  name: WorkerBackendName | string | undefined,
): name is 'computer' | 'computer-dsh' {
  return name === 'computer' || name === 'computer-dsh'
}

/**
 * Whether a Computer task needs an autonomous multi-step DSH session rather
 * than one deterministic structured operation plan. This is intentionally
 * conservative: simple list/read/write/single-command instructions stay on
 * the low-risk ComputerBackend fast path.
 */
export function isComplexComputerInstruction(instruction: string): boolean {
  const text = instruction.trim()
  if (!text) return false
  if (text.split(/\r?\n/).filter((line) => line.trim()).length > 1) return true
  if (Array.from(text).length > 160) return true
  return /(如果|若(?:是|有)?|假如|一旦|否则|根据.{0,12}(?:结果|输出|测试)|测试.{0,8}(?:通过|失败)|运行测试|跑测试|执行测试|检查.{0,8}(?:项目|代码|测试|日志)|查看.{0,8}日志|读取.{0,8}日志|分析.{0,8}日志|排查|修复|直到|确保|验证|回归测试|多个文件|项目结构|自行|自主|多步|继续.{0,16}(?:检查|测试|日志)|补充.{0,8}(?:检查|测试|日志)|检查日志|\b(?:then|if)\b.*\b(?:then|pass|fail|else)\b)/i.test(
    text,
  )
}

/**
 * Choose between computer-ops and computer-dsh. Explicit modes win; otherwise
 * structured operations imply the ops fast path and complex natural-language
 * work implies the autonomous DSH Computer backend.
 */
export function chooseComputerMode(
  options: ChooseComputerModeOptions,
): ChosenComputerMode | undefined {
  const { available } = options
  const explicit = options.explicitMode
  const requested = options.requestedBackend
  let mode: ComputerExecutionMode
  let forced = false

  if (explicit === 'ops') {
    mode = 'ops'
    forced = true
  } else if (explicit === 'dsh' || requested === 'computer-dsh') {
    mode = 'dsh'
    forced = true
  } else if (options.hasOperations) {
    mode = 'ops'
  } else if (isComplexComputerInstruction(options.instruction)) {
    mode = 'dsh'
  } else {
    mode = 'ops'
  }

  if (mode === 'ops' && !available.ops) {
    if (available.dsh && !forced) mode = 'dsh'
    else return undefined
  }
  if (mode === 'dsh' && !available.dsh) {
    if (available.ops && !forced) mode = 'ops'
    else return undefined
  }
  return mode === 'dsh'
    ? { mode: 'dsh', backend: 'computer-dsh' }
    : { mode: 'ops', backend: 'computer' }
}
