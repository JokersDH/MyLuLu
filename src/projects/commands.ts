import {
  ProjectError,
  ProjectFileError,
  type ProjectRecord,
  type ProjectStore,
} from './registry.js'

export const PROJECT_USAGE = [
  '项目命令（仅私聊）：',
  '/projects',
  '/project add <名称> <绝对路径> [--backend=codex|dsh] [--description="说明"]',
  '/project alias <名称> <别名>',
  '/project set <名称> --backend=codex|dsh',
  '/project show <名称>',
  '/project remove <名称>',
].join('\n')

function tokenize(input: string): string[] | undefined {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | undefined
  for (const character of input) {
    if (quote) {
      if (character === quote) {
        quote = undefined
      } else {
        current += character
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      hasToken = true
      continue
    }
    if (/\s/.test(character)) {
      if (hasToken || current) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += character
    hasToken = true
  }
  if (quote) return undefined
  if (hasToken || current) tokens.push(current)
  return tokens
}

interface AddArguments {
  name: string
  path: string
  backend?: 'codex' | 'dsh'
  description?: string
}

function parseAddArguments(tokens: string[]): AddArguments | string {
  const positional: string[] = []
  let backend: 'codex' | 'dsh' | undefined
  let description: string | undefined
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    if (token.startsWith('--backend=')) {
      const value = token.slice('--backend='.length)
      if (value !== 'codex' && value !== 'dsh') return '不支持的默认后端。可用：codex、dsh。'
      backend = value
      continue
    }
    if (token === '--backend') {
      const value = tokens[index + 1]
      if (value !== 'codex' && value !== 'dsh') return '不支持的默认后端。可用：codex、dsh。'
      backend = value
      index += 1
      continue
    }
    if (token.startsWith('--description=')) {
      description = token.slice('--description='.length)
      continue
    }
    if (token === '--description') {
      description = tokens[index + 1] ?? ''
      index += 1
      continue
    }
    positional.push(token)
  }
  if (positional.length < 2) return '用法：/project add <名称> <绝对路径> [--backend=codex|dsh]'
  if (positional.length > 2) {
    return '项目路径包含空格时请使用引号；说明请用 --description="..."。'
  }
  return {
    name: positional[0] ?? '',
    path: positional[1] ?? '',
    ...(backend ? { backend } : {}),
    ...(description ? { description } : {}),
  }
}

function formatProject(record: ProjectRecord): string {
  const lines = [
    `项目：${record.name}`,
    `别名：${record.aliases.length ? record.aliases.join('、') : '无'}`,
    `路径：${record.path}`,
    `默认后端：${record.defaultBackend}`,
  ]
  if (record.description) lines.push(`说明：${record.description}`)
  return lines.join('\n')
}

export function isProjectCommand(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === '/projects' || /^\/project(?:\s|$)/.test(trimmed)
}

export async function handleProjectCommand(
  text: string,
  store: ProjectStore,
): Promise<string | undefined> {
  const trimmed = text.trim()
  if (!isProjectCommand(trimmed)) return undefined
  try {
    if (trimmed === '/projects') {
      const records = await store.list()
      if (records.length === 0) {
        return '还没有注册项目。使用 /project add <名称> <绝对路径> 添加本机 Git 仓库。'
      }
      return [
        '已注册项目：',
        ...records.map((record) => {
          const aliases = record.aliases.length ? `（别名：${record.aliases.join('、')}）` : ''
          const description = record.description ? ` · ${record.description}` : ''
          return `- ${record.name}${aliases}：${record.path} · 默认后端 ${record.defaultBackend}${description}`
        }),
      ].join('\n')
    }

    const tokens = tokenize(trimmed)
    if (!tokens || tokens[0] !== '/project') return PROJECT_USAGE
    const subcommand = tokens[1]
    if (!subcommand) return PROJECT_USAGE
    if (subcommand === 'add') {
      const parsed = parseAddArguments(tokens.slice(2))
      if (typeof parsed === 'string') return parsed
      const record = await store.add({
        name: parsed.name,
        path: parsed.path,
        ...(parsed.backend ? { defaultBackend: parsed.backend } : {}),
        ...(parsed.description ? { description: parsed.description } : {}),
      })
      return [
        `已登记项目 ${record.name}：${record.path}（默认后端：${record.defaultBackend}）。`,
        'Worker 会从该仓库已提交的 HEAD 创建独立 worktree，看不到主工作区未提交的改动。',
      ].join('\n')
    }
    if (subcommand === 'alias') {
      const name = tokens[2]
      const alias = tokens[3]
      if (!name || !alias || tokens.length > 4) {
        return '用法：/project alias <名称> <别名>'
      }
      const record = await store.addAlias(name, alias)
      return `已为项目 ${record.name} 添加别名：${alias}。`
    }
    if (subcommand === 'set') {
      const name = tokens[2]
      const rest = tokens.slice(3)
      let backend: string | undefined
      if (rest.length === 1) {
        backend = rest[0]?.startsWith('--backend=')
          ? rest[0].slice('--backend='.length)
          : rest[0]
      } else if (rest.length === 2 && rest[0] === '--backend') {
        backend = rest[1]
      }
      if (!name || (backend !== 'codex' && backend !== 'dsh')) {
        return '用法：/project set <名称> --backend=codex|dsh'
      }
      const record = await store.setBackend(name, backend)
      return `项目 ${record.name} 的默认后端已设为 ${record.defaultBackend}。`
    }
    if (subcommand === 'show') {
      const name = tokens[2]
      if (!name || tokens.length > 3) return '用法：/project show <名称>'
      const record = await store.get(name)
      return record ? formatProject(record) : '没有找到这个项目。'
    }
    if (subcommand === 'remove') {
      const name = tokens[2]
      if (!name || tokens.length > 3) return '用法：/project remove <名称>'
      const record = await store.remove(name)
      return record
        ? `已移除项目映射 ${record.name}。仓库文件、历史任务和 worktree 均未删除。`
        : '没有找到这个项目。'
    }
    if (subcommand === 'list') {
      return await handleProjectCommand('/projects', store)
    }
    return PROJECT_USAGE
  } catch (error) {
    if (error instanceof ProjectError || error instanceof ProjectFileError) {
      return error.message
    }
    return '项目操作失败，请稍后重试。'
  }
}
