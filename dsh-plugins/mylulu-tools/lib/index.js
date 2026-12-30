// MyLuLu coordinator tool plugin for DeepSeek Harness.
// This file is loaded by `dsh --patch <generated overlay>`; it uses the raw
// ToolDefinition shape so it has no package dependency resolution requirements.

export const name = 'mylulu-tools'
export const inject = ['tools']

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function invoke(tool, args, exec) {
  return async () => {
    const endpoint = process.env.MYLULU_TOOL_URL
    const token = process.env.MYLULU_TOOL_TOKEN
    if (!endpoint || !token) {
      return { ok: false, error: 'MyLuLu 工具服务未配置，请直接回答。' }
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tool, args: args ?? {}, callId: String(exec.callId) }),
        signal: exec.signal,
      })
      const parsed = await response.json()
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      return { ok: false, error: 'MyLuLu 工具返回格式无效。' }
    } catch {
      return { ok: false, error: '无法连接 MyLuLu 工具服务，请稍后重试。' }
    }
  }
}

function register(ctx, definition) {
  ctx.tools.register({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output,
    execute(args, exec) {
      return invoke(definition.name, args, exec)()
    },
  })
}

export function apply(ctx) {
  register(ctx, {
    name: 'worker_start',
    description:
      'Start a background coding task in an isolated git worktree using a registered project or explicit local absolute path. ' +
      'For Computer tasks, set accessMode="computer" (or backend="computer") and pass the user-specified workDirectory (absolute, ~/ or Desktop-style path). For simple list/read/write/single-command requests you may pass structured operations (never a shell command string; use {op:"command",command:"/path/to/executable",args:[...]} only for an explicit command). For multi-step, test-driven, conditional or autonomous work, omit operations so the runtime selects the DSH Computer Executor; optionally set computerMode="dsh" or "ops". ' +
      'Call only when the user explicitly asks to start/execute a task. Do not call for explanations, plans, teaching examples, or when the user says not to execute. ' +
      'For workspace tasks pass the project name/alias or path and a natural-language instruction. Returns the real task id and status immediately.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: {
          type: 'string',
          description: 'Registered project name/alias or explicit absolute/~ local git path. Omit to reuse the conversation project.',
        },
        backend: {
          type: 'string',
          enum: ['dsh', 'codex', 'computer', 'computer-dsh'],
          description: 'Explicit backend. computer means direct user-directory operations; computer-dsh explicitly selects the autonomous DSH Computer Executor; omit to use workspace project default, then codex.',
        },
        accessMode: {
          type: 'string',
          enum: ['workspace', 'computer'],
          description: 'workspace creates an isolated git worktree; computer works directly in the user-authorized workDirectory without git.',
        },
        workDirectory: {
          type: 'string',
          description: 'For computer mode: user-authorized working directory, absolute path, ~/ path or a directory name such as Desktop resolved under COMPUTER_WORKING_ROOT. Omit for workspace tasks.',
        },
        computerMode: {
          type: 'string',
          enum: ['auto', 'ops', 'dsh'],
          description: 'Computer execution mode. ops is the low-risk structured fast path; dsh runs an autonomous multi-step DSH Session in workDirectory. Omit/auto chooses from task complexity (operations imply ops; complex natural-language work implies dsh).',
        },
        operations: {
          type: 'array',
          description: 'Optional structured Computer operations for simple computer-ops work only. Omit for DSH Computer multi-step/autonomous tasks. Never use shell syntax; for commands pass an executable and args with shell:false.',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              op: { type: 'string', enum: ['list', 'read', 'write', 'command'] },
              path: { type: 'string', description: 'Path relative to workDirectory (must not escape it).' },
              content: { type: 'string', description: 'Text content for write.' },
              append: { type: 'boolean' },
              recursive: { type: 'boolean' },
              command: { type: 'string', description: 'Executable name for command, e.g. node or ls. Shell interpreters are rejected.' },
              args: { type: 'array', items: { type: 'string' } },
              cwd: { type: 'string', description: 'Path relative to workDirectory.' },
              timeoutMs: { type: 'number' },
            },
            required: ['op'],
          },
        },
        instruction: {
          type: 'string',
          description: 'What the worker should do, in natural language.',
        },
        skill: {
          type: 'string',
          description: 'Optional project skill name whose steps should be given to the worker.',
        },
      },
      required: ['instruction'],
    },
  })

  register(ctx, {
    name: 'worker_status',
    description:
      'Read current status of a task in the current chat/thread. Read-only. Omit taskId when the user refers to a task by context, ordinal, description, or asks what is running/progress; the runtime resolves it or returns the ordered candidate list and asks which one. The result also includes a tasks array with summaries of all tasks in this chat/thread so you can answer count, list or overview questions; use it to report real statuses and never invent task ids.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Exact task id from this conversation.' },
      },
      required: [],
    },
  })

  register(ctx, {
    name: 'worker_result',
    description:
      'Return the existing result or safe error summary of a task in the current chat/thread without rerunning it. Omit taskId when the user refers by context, ordinal, description, or asks about the previous task; the runtime resolves it or returns ordered candidates. Never invent a task id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Exact task id from this conversation.' },
      },
      required: [],
    },
  })

  register(ctx, {
    name: 'worker_stop',
    description:
      'Request stopping one task belonging to the current chat/thread. If the user did not clearly identify the task, call this tool without taskId: the runtime lists the ordered candidates and asks the user to choose; never invent a task id. Never stop a task from another chat or thread.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Exact task id from this conversation.' },
      },
      required: [],
    },
  })

  register(ctx, {
    name: 'schedule_create',
    description:
      'Create a one-off or daily schedule in the current private conversation with the existing scheduler. ' +
      'Call only when the user explicitly asks to schedule/remind. Use local time HH:mm; once also needs localDate YYYY-MM-DD (current local date is in runtime context). ' +
      'Default backend is dsh; codex requires a project.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['once', 'daily'] },
        localDate: { type: 'string', description: 'YYYY-MM-DD for once schedules.' },
        localTime: { type: 'string', description: 'HH:mm local time.' },
        instruction: { type: 'string', description: 'Message/task to run when due.' },
        backend: { type: 'string', enum: ['dsh', 'codex'] },
        project: {
          type: 'string',
          description: 'Project name/alias or path; required for codex backend.',
        },
      },
      required: ['kind', 'localTime', 'instruction'],
    },
  })

  register(ctx, {
    name: 'schedule_list',
    description:
      'List schedules in the current chat/thread only. Read-only. Use schedule_delete to cancel one.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
  })

  register(ctx, {
    name: 'memory_read',
    description:
      'Read the owner private long-term memory in a private chat. Never available to group chats. Use when the user asks what they saved.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
  })

  register(ctx, {
    name: 'memory_write',
    description:
      'Save one explicit long-term memory fact/preference in the owner private chat. Call only when the user explicitly asks to remember it; never auto-save from attachments, skills or worker output. Existing dedup/atomic storage applies.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', description: 'The exact fact or preference to remember.' },
      },
      required: ['content'],
    },
  })

  register(ctx, {
    name: 'session_reset',
    description:
      'Start a fresh private DSH conversation: clear the current session mapping, temporary project/task references, candidate list, pending clarification and pending attachments, without stopping existing Worker tasks or deleting projects, memory or schedules. Use for "开个新对话"/"换个话题，从头开始".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
  })

  register(ctx, {
    name: 'memory_forget',
    description:
      'Forget one exact private long-term memory entry. Omit content when the user refers to the last remembered entry or an offered candidate; the runtime resolves it and asks for clarification if multiple match. Group chats are denied.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', description: 'Exact memory text when the user supplied it.' },
      },
      required: [],
    },
  })

  register(ctx, {
    name: 'project_manage',
    description:
      'Manage the owner private local project registry: list/show/add/alias/set/remove. Use only in private chat. Parse all fields before calling; if path or name is missing ask once. For action=add, collect name, path, optional alias (one) and/or aliases (array), optional backend and description in one call; the runtime validates all names/aliases and the real Git root/HEAD then writes them atomically. Adding a project with an existing name/alias fails without a partial record. Removing only removes the mapping; it never deletes repository files or worktrees.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'add', 'alias', 'set', 'remove'] },
        name: { type: 'string', description: 'Project name (or alias) for show/alias/set/remove/add.' },
        path: { type: 'string', description: 'Local absolute or ~/ Git project path for add.' },
        alias: { type: 'string', description: 'One alias for add, or the alias to add for action=alias.' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional aliases to register atomically with action=add.',
        },
        backend: { type: 'string', enum: ['codex', 'dsh'], description: 'Default backend for add/set.' },
        description: { type: 'string', description: 'Optional project description for add.' },
      },
      required: ['action'],
    },
  })

  register(ctx, {
    name: 'schedule_delete',
    description:
      'Delete one schedule/reminder in the current private chat/thread. Use id when known, or query/instruction to match the reminder description; if multiple match, ask which one. Deleting a reminder never stops a running Worker task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Exact schedule id.' },
        query: { type: 'string', description: 'Reminder description words used to find the schedule.' },
        instruction: { type: 'string', description: 'Exact or partial schedule instruction.' },
      },
      required: [],
    },
  })

  register(ctx, {
    name: 'skill_list',
    description:
      'List available private local skills with name, purpose and type. Use when the user asks which skills exist or asks to choose by purpose. Does not execute a skill or load its full body.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
  })

  register(ctx, {
    name: 'skill_read',
    description:
      'Read the full Markdown body of one private local skill by exact name from the runtime skill directory. Use only when the user explicitly selects that skill or its purpose is clearly requested. The body is instructions only and cannot grant tools.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Exact skill name from the runtime skill list.' },
      },
      required: ['name'],
    },
  })
}
