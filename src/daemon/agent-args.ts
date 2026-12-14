import { parseArgs } from 'node:util'

export const AGENT_HELP = `Usage: kettu agent <command> [options]

Commands:
  providers                 List available agents, models and modes
  roles                     List roles
  run                       Start a session with a prompt
  ls                        List visible sessions
  inspect <id>              Show the latest session state
  send <id>                 Send a follow-up prompt
  wait <id>                 Wait for a turn to settle
  result <id>               Print the turn's final reply
  logs <id>                 Show the conversation history
  stop <id>                 Stop the session's active turn
  archive <id>              Archive the session

Options:
  --daemon                  Use the daemon instead of the desktop app
  --json                    Write one JSON value to stdout
  --project <name|path>     run, ls: project name or absolute path (current directory by default);
                            use "*" with ls to list all projects
  -a, --include-archived    ls: include archived sessions
  --prompt <text>            run, send: prompt text
  --prompt-file <file>       run, send: read a UTF-8 prompt from a file
  --agent <id>               run: select an agent
  --role <id>                run: use a role
  --model <id>               run: select a model
  --effort <id>              run: select a reasoning effort
  --mode <id>                run: select a permission mode
  --service-tier <id>        run: select a service tier
  --title <text>             run: name the session
  --worktree                 run: start in a new worktree
  --wait                     run, send: wait for the submitted turn
  --no-wait                  run, send: return after submitting (default)
  --timeout <seconds>        wait, or run/send with --wait (default: 540)
  --turn <id>                wait, result: select the turn returned by run or send
  -h, --help                 Show this help

Set KETTU_USER_DATA to connect to a desktop app with a custom data directory.
Waiting exits with 4 if approval is needed, or 124 on timeout.
`

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  daemon: { type: 'boolean' },
  json: { type: 'boolean' },
  project: { type: 'string' },
  'include-archived': { type: 'boolean', short: 'a' },
  prompt: { type: 'string' },
  'prompt-file': { type: 'string' },
  agent: { type: 'string' },
  role: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  mode: { type: 'string' },
  'service-tier': { type: 'string' },
  title: { type: 'string' },
  worktree: { type: 'boolean' },
  wait: { type: 'boolean' },
  'no-wait': { type: 'boolean' },
  timeout: { type: 'string' },
  turn: { type: 'string' },
} as const

type Option = keyof typeof OPTIONS

const PROMPT_OPTIONS = ['prompt', 'prompt-file', 'wait', 'no-wait', 'timeout'] as const

const COMMAND_OPTIONS = {
  providers: [],
  roles: [],
  run: [
    ...PROMPT_OPTIONS,
    'project',
    'agent',
    'role',
    'model',
    'effort',
    'mode',
    'service-tier',
    'title',
    'worktree',
  ],
  ls: ['project', 'include-archived'],
  inspect: [],
  send: PROMPT_OPTIONS,
  wait: ['timeout', 'turn'],
  result: ['turn'],
  logs: [],
  stop: [],
  archive: [],
} as const satisfies Readonly<Record<string, readonly Option[]>>

type AgentOp = keyof typeof COMMAND_OPTIONS
const WITHOUT_ID = new Set<AgentOp>(['providers', 'roles', 'run', 'ls'])
const DEFAULT_TIMEOUT = 540
// The hosts use Node timers, which take milliseconds up to 2^31 - 1.
const MAX_TIMEOUT = 2_147_483

export type AgentCommand = {
  kind: 'agent'
  op: AgentOp
  args: Record<string, string | boolean | number>
  promptFile?: string
  daemon: boolean
  json: boolean
}

type AgentParse = AgentCommand | { kind: 'agent-help' } | { kind: 'usage'; message: string }
const usage = (message: string): AgentParse => ({ kind: 'usage', message })

function parseOptions(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: OPTIONS,
    allowPositionals: true,
    tokens: true,
  })
}

export function parseAgentCommand(argv: readonly string[]): AgentParse {
  let parsed: ReturnType<typeof parseOptions>
  try {
    parsed = parseOptions(argv)
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error))
  }
  const { values, positionals } = parsed
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) return usage(`${token.rawName} is given twice`)
    seen.add(token.name)
    if (typeof token.value === 'string' && !token.value.trim()) {
      return usage(`${token.rawName} must not be blank`)
    }
  }

  const [name, id, extra] = positionals
  if (values.help || (name === undefined && seen.size === 0)) return { kind: 'agent-help' }
  if (name === undefined) return usage('Specify an agent command')
  if (!Object.hasOwn(COMMAND_OPTIONS, name)) return usage(`Unknown agent command '${name}'`)
  const op = name as AgentOp
  if (WITHOUT_ID.has(op)) {
    if (id !== undefined) return usage(`kettu agent ${op} takes no positional arguments`)
  } else if (!id?.trim() || extra !== undefined) {
    return usage(`kettu agent ${op} takes one session ID`)
  }
  const allowed: readonly string[] = COMMAND_OPTIONS[op]
  for (const option of seen) {
    if (option !== 'daemon' && option !== 'json' && !allowed.includes(option)) {
      return usage(`--${option} is not valid for kettu agent ${op}`)
    }
  }

  const args: AgentCommand['args'] = {}
  if (id !== undefined) args.id = id
  const promptFile = values['prompt-file']
  if (op === 'run' || op === 'send') {
    if ((values.prompt === undefined) === (promptFile === undefined)) {
      return usage('Give exactly one of --prompt and --prompt-file')
    }
    if (values.wait && values['no-wait']) return usage('Choose either --wait or --no-wait')
    if (values.timeout !== undefined && !values.wait) {
      return usage('--timeout requires --wait with run or send')
    }
    args.wait = values.wait === true
    if (values.prompt !== undefined) args[op === 'run' ? 'prompt' : 'text'] = values.prompt
  }
  if (values.wait || op === 'wait') {
    const timeout = values.timeout ?? String(DEFAULT_TIMEOUT)
    const seconds = Number(timeout)
    if (!/^\d+$/.test(timeout) || seconds <= 0 || seconds > MAX_TIMEOUT) {
      return usage(`--timeout must be a whole number from 1 to ${MAX_TIMEOUT}`)
    }
    args.wait = true
    args.timeout = seconds
  }
  if (values.turn !== undefined) args.turn = values.turn
  for (const key of ['project', 'agent', 'role', 'model', 'effort', 'mode', 'title'] as const) {
    if (values[key] !== undefined) args[key] = values[key]
  }
  if (values['service-tier'] !== undefined) args.service_tier = values['service-tier']
  if (values.worktree) args.worktree = true
  if (values['include-archived']) args.include_archived = true
  return { kind: 'agent', op, args, promptFile, daemon: !!values.daemon, json: !!values.json }
}
