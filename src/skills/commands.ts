import type { SkillDocument, SkillStore, SkillSummary } from './store.js'

export const SKILL_PRIVATE_REPLY = '群聊不读取私人技能，请私聊使用技能命令。'
export const SKILL_USAGE = '用法：/skill <名称> <需求>'

export type SkillCommand =
  | { kind: 'list' }
  | { kind: 'use'; name: string; requirement: string }
  | { kind: 'error'; message: string }

export function isSkillCommand(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === '/skills' || /^\/skill(?:\s|$)/.test(trimmed)
}

export function parseSkillCommand(text: string): SkillCommand | undefined {
  const trimmed = text.trim()
  if (!isSkillCommand(trimmed)) return undefined
  if (trimmed === '/skills') return { kind: 'list' }
  const match = /^\/skill(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return { kind: 'error', message: SKILL_USAGE }
  const argument = (match[1] ?? '').trim()
  if (!argument) return { kind: 'error', message: SKILL_USAGE }
  const split = /^(\S+)\s+([\s\S]+)$/.exec(argument)
  if (!split) return { kind: 'error', message: SKILL_USAGE }
  return { kind: 'use', name: split[1] ?? '', requirement: (split[2] ?? '').trim() }
}

export function formatSkillList(summaries: SkillSummary[]): string {
  if (summaries.length === 0) {
    return [
      '当前没有可用技能。',
      '可在 $BOT_HOME/skills/<name>/SKILL.md 添加本地 Markdown 技能；内置示例会在启动时自动安装。',
    ].join('\n')
  }
  return [
    '可用技能（仅本人私聊）：',
    ...summaries.map(
      (skill) => `- ${skill.name}${skill.type ? `【${skill.type}】` : ''}：${skill.purpose}`,
    ),
    `使用 ${SKILL_USAGE}`,
  ].join('\n')
}

export function buildSkillPrompt(skill: SkillDocument): string {
  const notice = skill.truncated
    ? '\n（技能正文过长，已截断；只显示前 8000 个字符。）'
    : ''
  const lines = [
    `<skill name="${skill.name}"${skill.type ? ` type="${skill.type}"` : ''}>`,
    skill.body,
    '</skill>',
    notice,
    `已显式加载技能 ${skill.name}。`,
  ]
  if (skill.type === '项目') {
    lines.push(
      '这是项目类技能。若用户已给出明确项目或当前会话有明确引用项目，请调用 worker_start 执行技能：project 使用用户指定或当前引用项目，instruction 使用用户需求，skill 参数填该技能名称；不要自己假装已完成审查或修改。缺少项目、后端或需求不明确时先询问用户，不要猜测。',
    )
  } else {
    lines.push(
      '请按技能步骤直接回答。只使用用户在本轮提供的内容或当前会话工具能返回的真实结果；缺少材料时明确说明，不得编造事实、文件内容或执行结果。',
    )
  }
  return lines.join('\n')
}

export async function readSkillForCommand(
  store: SkillStore,
  name: string,
): Promise<
  | { ok: true; prompt: string; skill: SkillDocument }
  | { ok: false; message: string }
> {
  const result = await store.read(name)
  if (!result.ok) return { ok: false, message: result.error }
  return { ok: true, prompt: buildSkillPrompt(result.skill), skill: result.skill }
}
