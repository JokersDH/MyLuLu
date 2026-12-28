import type { CandidateRef } from './conversation-context.js'
import type { WorkerTask } from '../workers/types.js'

export type CandidateSelection =
  | { status: 'none' }
  | { status: 'cancelled' }
  | { status: 'ambiguous'; ids: string[] }
  | { status: 'selected'; candidate: CandidateRef }

const CHINESE_NUMBERS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
}

function parseNumber(value: string): number | undefined {
  if (/^\d+$/.test(value)) return Number(value)
  const chars = Array.from(value)
  if (value in CHINESE_NUMBERS) return CHINESE_NUMBERS[value]
  if (chars.length === 2) {
    const first = chars[0] ?? ''
    const second = chars[1] ?? ''
    if (first === '十' && second in CHINESE_NUMBERS) {
      return 10 + (CHINESE_NUMBERS[second] ?? 0)
    }
    if (second === '十' && first in CHINESE_NUMBERS) {
      return (CHINESE_NUMBERS[first] ?? 0) * 10
    }
  }
  if (chars.length === 3 && chars[1] === '十') {
    const tens = CHINESE_NUMBERS[chars[0] ?? '']
    const ones = CHINESE_NUMBERS[chars[2] ?? '']
    if (tens !== undefined && ones !== undefined) return tens * 10 + ones
  }
  return undefined
}

function normalize(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，,。.;；!?！？:：、"“”'‘’()（）[\]【】]/g, '')
}

function labelMentioned(text: string, label: string): boolean {
  const normalizedText = normalize(text)
  const normalizedLabel = normalize(label)
  if (normalizedLabel.length < 2) return false
  if (normalizedText.includes(normalizedLabel)) return true
  // Allow a short, unambiguous suffix/prefix of a longer candidate label
  // (e.g. "补测试那个" for "补测试并检查边界").
  if (normalizedText.length >= 2 && normalizedLabel.includes(normalizedText)) return true
  return false
}

// Use the same window for displayed rows and ordinal references across entry points.
export function tasksForDisplay(tasks: readonly WorkerTask[]): WorkerTask[] {
  return [...tasks]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(-10)
}

export function shortTaskLabel(task: Pick<WorkerTask, 'instruction'>): string {
  const compact = task.instruction.replace(/\s+/g, ' ').trim()
  const chars = Array.from(compact)
  return chars.length <= 80 ? compact : `${chars.slice(0, 80).join('')}…`
}

export function candidateFromTask(task: WorkerTask): CandidateRef {
  return {
    kind: 'task',
    id: task.id,
    label: shortTaskLabel(task),
    detail: `${task.backend} · ${task.status}`,
    status: task.status,
  }
}

/**
 * True only when the whole message is a direct reference to an offered
 * candidate (e.g. "第二个", "最后一个", "补测试那个"). It keeps a selection
 * bound to the operation that displayed the candidates; messages with
 * explicit action wording are reviewed semantically instead.
 */
export function isBareCandidateSelection(
  text: string,
  candidates: CandidateRef[] | undefined,
): boolean {
  const clean = normalize(text)
  if (!clean) return false
  const ordinalPattern =
    /^(?:第(?:[一二两三四五六七八九十\d]+)(?:个|项|条)|[一二两三四五六七八九十\d]+|(?:最后|末尾)(?:那个|一个|一项|一条|的)|(?:前一个|前那个|上一个)(?:任务|项目|提醒|计划|记忆|那个|的)?)(?:任务|项目|提醒|计划|记忆)?$/
  if (ordinalPattern.test(clean)) return true
  const suffixes = ['', '那个', '的', '任务', '项目', '提醒', '计划', '记忆']
  for (const candidate of candidates ?? []) {
    const label = normalize(candidate.label)
    if (!label) continue
    if (suffixes.some((suffix) => clean === `${label}${suffix}`)) return true
  }
  return false
}

/**
 * Whether the wording refers back to the current conversational target. This
 * only controls whether lastTaskId may be considered while resolving a stop
 * target; it does not authorize any side effect by itself.
 */
export function referencesContextualTask(text: string): boolean {
  return /(刚才|刚刚|上一个|前一个|前面那个|当前任务|这个任务|那个任务|它)/.test(text)
}

export function isCancellationText(text: string): boolean {
  return /^(算了|不用了|不需要了|先不|取消(?:刚才|这个|它)?|没事了|换个话题|开个新对话|从头开始|重新开始)[。.!！,，\s]*$/.test(
    text.trim(),
  )
}

const ORDINAL = /第\s*([一二两三四五六七八九十\d]+)\s*(?:个|项|条)/
const LAST = /(?:最后|末尾)(?:那个|一个|一项|一条|的)/

export function hasListPosition(text: string): boolean {
  return ORDINAL.test(text) || LAST.test(text)
}

export function selectCandidateFromText(
  text: string,
  candidates: CandidateRef[] | undefined,
): CandidateSelection {
  const trimmed = text.trim()
  if (!candidates || candidates.length === 0) return { status: 'none' }
  if (isCancellationText(trimmed)) {
    return { status: 'cancelled' }
  }

  const explicitId = candidates.find((candidate) => trimmed.includes(candidate.id))
  if (explicitId) return { status: 'selected', candidate: explicitId }

  const ordinal = ORDINAL.exec(trimmed)
  let index: number | undefined
  if (ordinal) index = parseNumber(ordinal[1] ?? '')
  if (index === undefined) {
    const bare = trimmed.replace(/[。.!！?？,，\s]/g, '')
    if (/^(?:[一二两三四五六七八九十]|\d+)$/.test(bare)) index = parseNumber(bare)
  }
  if (LAST.test(trimmed)) {
    index = candidates.length
  } else if (/(?:前一个|前那个|上一个)(?:任务|那个|的)?/.test(trimmed)) {
    index = candidates.length >= 2 ? candidates.length - 1 : 1
  }
  if (index !== undefined) {
    const candidate = candidates[index - 1]
    if (!candidate) return { status: 'none' }
    return { status: 'selected', candidate }
  }

  const byLabel = candidates.filter((candidate) =>
    labelMentioned(trimmed, candidate.label),
  )
  if (byLabel.length === 1 && byLabel[0]) {
    return { status: 'selected', candidate: byLabel[0] }
  }
  if (byLabel.length > 1) {
    return { status: 'ambiguous', ids: byLabel.map((candidate) => candidate.id) }
  }
  return { status: 'none' }
}
